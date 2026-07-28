'use strict';

// Caregiver directory (name + phone + market), pulled from Viv's public API
// by running the same saved "Active Caregivers" Report Builder report used by
// tribute-uber-recon (~/tribute-uber-recon/api/src/viv/directory.ts) and by
// tribute-availability-checker's ROSTER_REPORT_ID. Login-free (x-api-key),
// server-side only — the key is PHI-scoped and must never reach the browser.
//
// Report Builder rows come back as columnId->value arrays with no column
// names, so callers can set VIV_CAREGIVER_COL_MAP (JSON: role -> columnId,
// captured once from a live run) for exact mapping; otherwise a value-shape
// heuristic (phone regex, short-string name) picks columns.
//
// Cached in-memory per warm instance (TTL below) — Consumption-plan cold
// starts just refetch; ~400 caregivers paginates in a couple of report runs
// so this is cheap enough to not need a durable cache for an MVP.

const BASE = process.env.VIV_PUBLIC_API_BASE || 'https://tribute.mavencare.com/api/v2/public';
const REPORT_ID = process.env.VIV_CAREGIVERS_REPORT_ID || '6a26ed2032ec28f1d1e5c831';
const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

const PHONE_RE = /\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}/;

function configured() {
  return Boolean(process.env.VIV_API_KEY) || process.env.DEMO_MODE === 'true';
}

/** Last 10 digits of a phone string, for tolerant matching (matches vivProxy's _last10). */
function last10(s) {
  const d = String(s == null ? '' : s).replace(/[^0-9]/g, '');
  return d.length > 10 ? d.slice(-10) : d;
}

function parseMap(envVar) {
  if (!envVar) return null;
  try { return JSON.parse(envVar); } catch (e) { return null; }
}

function pick(row, map, key) {
  if (map && map[key] && row[map[key]] !== undefined) return row[map[key]];
  return '';
}

// Viv's caregiver report has separate first/last name columns, not one
// combined "name" column — support both a single `name` key and split
// `firstName`/`lastName` keys in VIV_CAREGIVER_COL_MAP.
function nameOf(row, map) {
  if (map.name) return pick(row, map, 'name');
  return [pick(row, map, 'firstName'), pick(row, map, 'lastName')].filter(Boolean).join(' ');
}

function heuristic(row) {
  const values = Object.values(row);
  const phone = values.find((v) => PHONE_RE.test(v)) || '';
  const name = values.find((v) => v && v !== phone && !/\d{3}/.test(v) && v.length <= 60) || '';
  const market = values.find((v) => v && v !== phone && v !== name && v.length <= 30 && !PHONE_RE.test(v)) || '';
  return { name, phone, market };
}

// Viv's public API caps `limit` at 100 per page. The request body param is
// `skip` (NOT `offset` — verified against a live response, which echoes back
// `data.page.skip`; sending `offset` is silently ignored and always returns
// page one). Page through using `data.totalCount` from the first response.
const PAGE_SIZE = 100;
const MAX_SKIP = 10000;

async function runReportPage(reportId, limit, skip) {
  const res = await fetch(`${BASE}/reports/${encodeURIComponent(reportId)}/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.VIV_API_KEY },
    body: JSON.stringify({ limit, skip }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Viv report ${reportId} failed (${res.status}): ${text.slice(0, 200)}`);
  const data = JSON.parse(text);
  const results = (data && data.data && data.data.results) || (data && data.results) || [];
  const totalCount = data && data.data && data.data.totalCount;
  const rows = results.map((cells) => {
    const row = {};
    for (const c of cells) row[c.columnId] = c.value == null ? '' : String(c.value);
    return row;
  });
  return { rows, totalCount };
}

async function runReport(reportId) {
  const all = [];
  let totalCount = Infinity;
  for (let skip = 0; skip < Math.min(totalCount, MAX_SKIP); skip += PAGE_SIZE) {
    const page = await runReportPage(reportId, PAGE_SIZE, skip);
    if (typeof page.totalCount === 'number') totalCount = page.totalCount;
    all.push(...page.rows);
    if (page.rows.length < PAGE_SIZE) break;
  }
  return all;
}

let _cache = { at: 0, byPhone: new Map(), byId: new Map(), all: [] };

async function refresh() {
  const map = parseMap(process.env.VIV_CAREGIVER_COL_MAP);
  const rows = await runReport(REPORT_ID);
  const all = [];
  const byPhone = new Map();
  const byId = new Map();
  rows.forEach((row, i) => {
    const h = map ? null : heuristic(row);
    const rec = {
      id: pick(row, map, 'id') || `caregiver-${i}`,
      name: map ? nameOf(row, map) : h.name,
      phone: last10(map ? pick(row, map, 'phone') : h.phone),
      market: map ? pick(row, map, 'market') : h.market,
    };
    if (!rec.name || !rec.phone) return;
    all.push(rec);
    byPhone.set(rec.phone, rec);
    byId.set(rec.id, rec);
  });
  _cache = { at: Date.now(), byPhone, byId, all };
}

async function ensureFresh() {
  if (!configured()) return;
  if (Date.now() - _cache.at > CACHE_TTL_MS) await refresh();
}

// Temporary demo mode — set DEMO_MODE=true to let ANY phone number "match" a
// fake caregiver, for showing the flow before a real VIV_API_KEY is wired in.
// Turn this off (unset DEMO_MODE, or set to anything but 'true') once real
// caregivers start using the tool.
function demoMode() {
  return process.env.DEMO_MODE === 'true';
}

/** Look up a caregiver by any phone-ish string. Returns null if not found or not configured. */
async function lookupByPhone(phone) {
  const key = last10(phone);
  if (key.length < 10) return null;
  if (demoMode()) {
    return { id: 'demo-' + key, name: 'Demo Caregiver', phone: key, market: 'Demo Market' };
  }
  if (!configured()) return null;
  await ensureFresh();
  return _cache.byPhone.get(key) || null;
}

/** Look up a caregiver by their directory id — used to re-resolve a verified OTP session. */
async function lookupById(id) {
  if (demoMode()) return { id, name: 'Demo Caregiver', phone: '0000000000', market: 'Demo Market' };
  if (!configured()) return null;
  await ensureFresh();
  return _cache.byId.get(id) || null;
}

module.exports = { configured, lookupByPhone, lookupById, last10 };
