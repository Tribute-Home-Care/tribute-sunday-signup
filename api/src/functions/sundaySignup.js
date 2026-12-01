'use strict';

// Sunday sign-up sheet — caregivers volunteer for Sunday visits by phone
// number (no Entra account needed), schedulers see the roster via a
// password-gated admin view. See ../../../README.md for the full design.
//
//   GET  /api/sundaySignup?action=status
//   GET  /api/sundaySignup?action=sundays&year=YYYY
//   GET  /api/sundaySignup?action=lookup&phone=NNNNNNNNNN
//   POST /api/sundaySignup?action=requestCode   body: { phone }
//   POST /api/sundaySignup?action=verifyCode    body: { phone, code } -> { token }
//   GET  /api/sundaySignup?action=mine          (Authorization: Bearer <token>)
//   POST /api/sundaySignup   body: { dates: ["YYYY-MM-DD", ...] }  (Authorization: Bearer <token>)
//   GET  /api/sundaySignup?action=admin&gate=<ADMIN_GATE_PASSWORD>
//   POST /api/sundaySignup?action=markScheduled
//        body: { gate, caregiverId, date, scheduled: true|false }
//
// `mine`/save prove the caller controls the phone via a Twilio-delivered SMS
// code (see ../lib/otp.js) rather than trusting a client-supplied phone —
// closing the "anyone who knows/guesses a number can view/edit that
// caregiver's sign-ups" gap the README used to document as accepted risk.
// `lookup` stays phone-only (name confirmation only, no schedule data) since
// it's what drives "Is this you?" before a code is even sent.

const { app } = require('@azure/functions');
const directory = require('../lib/directory');
const store = require('../lib/tableStore');
const otp = require('../lib/otp');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json',
};

// A caregiver can always ADD a Sunday, but can't remove (uncheck) one inside
// this many days of it — keeps the roster reliable once schedulers start
// building around it.
const LOCK_DAYS = 5;

function json(status, body) {
  return { status, headers: CORS, body: JSON.stringify(body) };
}

function fmt(d) {
  return d.toISOString().slice(0, 10);
}

function sundaysInYear(year) {
  const out = [];
  const d = new Date(Date.UTC(year, 0, 1));
  while (d.getUTCDay() !== 0) d.setUTCDate(d.getUTCDate() + 1);
  while (d.getUTCFullYear() === year) {
    out.push(fmt(d));
    d.setUTCDate(d.getUTCDate() + 7);
  }
  return out;
}

function isLocked(dateStr) {
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const target = new Date(dateStr + 'T00:00:00Z');
  const daysOut = Math.round((target - today) / 86400000);
  return daysOut < LOCK_DAYS;
}

/** A real calendar date, written YYYY-MM-DD, that falls on a Sunday. */
function isValidSunday(dateStr) {
  if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const d = new Date(dateStr + 'T00:00:00Z');
  if (Number.isNaN(d.getTime()) || fmt(d) !== dateStr) return false;   // e.g. 2027-02-30
  return d.getUTCDay() === 0;
}

function isPast(dateStr) {
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  return new Date(dateStr + 'T00:00:00Z') < today;
}

async function handleSundays(url) {
  const year = parseInt(url.searchParams.get('year'), 10) || new Date().getUTCFullYear();
  const sundays = sundaysInYear(year);
  const all = await store.listAll();
  const counts = {};
  for (const row of all) counts[row.date] = (counts[row.date] || 0) + 1;
  return json(200, {
    year,
    lockDays: LOCK_DAYS,
    sundays: sundays.map((date) => ({
      date,
      isPast: isPast(date),
      locked: isLocked(date),
      count: counts[date] || 0,
    })),
  });
}

async function handleLookup(url) {
  const phone = url.searchParams.get('phone') || '';
  if (!directory.configured()) {
    return json(200, { found: false, configured: false, error: 'Viv directory not configured' });
  }
  const cg = await directory.lookupByPhone(phone);
  if (!cg) return json(200, { found: false, configured: true });
  return json(200, { found: true, configured: true, id: cg.id, name: cg.name, market: cg.market });
}

/** Session token from `Authorization: Bearer <token>`, falling back to ?token= for plain GETs. */
function requireSession(request) {
  const auth = request.headers.get('authorization') || '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  let token = m ? m[1] : '';
  if (!token) token = new URL(request.url).searchParams.get('token') || '';
  return otp.verifySession(token);
}

async function handleRequestCode(request) {
  const body = await request.json().catch(() => null);
  if (!body || !body.phone) return json(400, { error: 'phone is required' });
  if (!otp.configured()) return json(500, { error: 'Verification is not configured yet — contact your scheduler.' });
  const cg = await directory.lookupByPhone(body.phone);
  if (!cg) return json(404, { error: 'No caregiver matches that phone number' });
  const result = await otp.requestCode(cg);
  if (!result.ok) return json(result.reason === 'send_failed' ? 502 : 429, { error: result.error });
  return json(200, { ok: true });
}

async function handleVerifyCode(request) {
  const body = await request.json().catch(() => null);
  if (!body || !body.phone || !body.code) return json(400, { error: 'phone and code are required' });
  const result = await otp.verifyCode(directory.last10(body.phone), body.code);
  if (!result.ok) return json(401, { error: result.error });
  return json(200, { ok: true, token: result.token });
}

async function handleMine(request) {
  const caregiverId = requireSession(request);
  if (!caregiverId) return json(401, { error: 'Verification required — request a code.' });
  const cg = await directory.lookupById(caregiverId);
  if (!cg) return json(404, { found: false, error: 'Caregiver record not found' });
  const rows = await store.listByCaregiver(cg.id);
  return json(200, { found: true, id: cg.id, name: cg.name, market: cg.market, dates: rows.map((r) => r.date) });
}

async function handleSave(request) {
  const caregiverId = requireSession(request);
  if (!caregiverId) return json(401, { error: 'Verification required — request a code.' });
  const body = await request.json().catch(() => null);
  if (!body || !Array.isArray(body.dates)) {
    return json(400, { error: 'dates[] are required' });
  }
  const cg = await directory.lookupById(caregiverId);
  if (!cg) return json(404, { error: 'Caregiver record not found' });

  const existing = await store.listByCaregiver(cg.id);
  const existingDates = new Set(existing.map((r) => r.date));
  // Every entry must be a real Sunday. isPast() alone let junk through
  // (an unparseable date is never "past"), and it was stored as a sign-up.
  const invalid = body.dates.filter((d) => !isValidSunday(d));
  if (invalid.length) {
    return json(400, { error: 'Every date must be a Sunday in YYYY-MM-DD format. Nothing was saved.' });
  }
  const submitted = new Set(body.dates.filter((d) => !isPast(d)));

  // Can't remove a locked (imminent) Sunday just by omitting it from the submission.
  for (const d of existingDates) {
    if (isLocked(d)) submitted.add(d);
  }

  const finalDates = [...submitted].sort();
  const rows = await store.setSignups(cg, finalDates);
  return json(200, { found: true, id: cg.id, name: cg.name, market: cg.market, dates: rows.map((r) => r.date) });
}

function adminGateOK(gate) {
  const expected = process.env.ADMIN_GATE_PASSWORD || '';
  return Boolean(expected) && gate === expected;
}

async function handleAdmin(url) {
  if (!adminGateOK(url.searchParams.get('gate') || '')) return json(401, { error: 'unauthorized' });

  const all = await store.listAll();
  const byDate = {};
  for (const row of all) {
    if (!byDate[row.date]) byDate[row.date] = [];
    byDate[row.date].push({
      caregiverId: row.caregiverId,
      name: row.name,
      phone: row.phone,
      market: row.market,
      scheduled: !!row.scheduled,
    });
  }
  const dates = Object.keys(byDate).sort();
  return json(200, {
    generatedAt: new Date().toISOString(),
    dates: dates.map((date) => ({
      date,
      locked: isLocked(date),
      caregivers: byDate[date].sort((a, b) => a.name.localeCompare(b.name)),
    })),
  });
}

// Scheduling partners flip this once a sign-up turned into an actual booked
// visit in Viv — lets the roster distinguish "volunteered" from "confirmed".
async function handleMarkScheduled(request) {
  const body = await request.json().catch(() => null);
  if (!body || !adminGateOK(body.gate || '')) return json(401, { error: 'unauthorized' });
  if (!body.caregiverId || !body.date) return json(400, { error: 'caregiverId and date are required' });
  try {
    await store.setScheduled(body.caregiverId, body.date, !!body.scheduled);
  } catch (e) {
    if (e.statusCode === 404) return json(404, { error: 'No sign-up found for that caregiver/date' });
    throw e;
  }
  return json(200, { ok: true, caregiverId: body.caregiverId, date: body.date, scheduled: !!body.scheduled });
}

app.http('sundaySignup', {
  route: 'sundaySignup',
  methods: ['GET', 'POST', 'OPTIONS'],
  authLevel: 'anonymous',
  handler: async (request, context) => {
    if (request.method === 'OPTIONS') return { status: 204, headers: CORS };
    const url = new URL(request.url);
    const action = url.searchParams.get('action') || '';

    try {
      if (request.method === 'POST') {
        if (action === 'markScheduled') return await handleMarkScheduled(request);
        if (action === 'requestCode') return await handleRequestCode(request);
        if (action === 'verifyCode') return await handleVerifyCode(request);
        return await handleSave(request);
      }
      if (action === 'status') {
        return json(200, {
          ok: true,
          directoryConfigured: directory.configured(),
          otpConfigured: otp.configured(),
          lockDays: LOCK_DAYS,
          serverTime: new Date().toISOString(),
        });
      }
      if (action === 'sundays') return await handleSundays(url);
      if (action === 'lookup') return await handleLookup(url);
      if (action === 'mine') return await handleMine(request);
      if (action === 'admin') return await handleAdmin(url);
      return json(400, { error: 'unknown or missing action' });
    } catch (e) {
      context.error('sundaySignup error:', e);
      return json(500, { error: e.message || 'internal error' });
    }
  },
});
