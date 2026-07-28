'use strict';

// Azure Table Storage layer for Sunday sign-ups — one entity per
// caregiver+Sunday. Table entities can't hold arrays, so "which Sundays did
// this caregiver pick" is modeled as one row per date rather than a single
// row with a date-array column; that also makes the admin matrix (every
// caregiver signed up for a given Sunday) a plain per-date filter instead of
// an in-memory unpack.
//
// PartitionKey = caregiverId (from the Viv directory lookup), RowKey = the
// Sunday date (YYYY-MM-DD). Matches the TableClient.fromConnectionString +
// allowInsecureConnection pattern already used in tribute-uber-recon's
// api/src/store/tableStore.ts, just in plain JS here.

const { TableClient } = require('@azure/data-tables');

const CONN = process.env.AzureWebJobsStorage || 'UseDevelopmentStorage=true';
const TABLE_NAME = process.env.SIGNUPS_TABLE || 'SundaySignups';

let _client = null;
let _ensured = false;

function client() {
  if (!_client) {
    _client = TableClient.fromConnectionString(CONN, TABLE_NAME, { allowInsecureConnection: true });
  }
  return _client;
}

async function ensureTable() {
  if (_ensured) return;
  await client().createTable();
  _ensured = true;
}

/** Table keys may not contain / \ # ?  — sanitize for safety. */
function safeKey(s) {
  return String(s).replace(/[/\\#?]/g, '_');
}

/**
 * Replace a caregiver's full set of Sunday sign-ups with `dates`. Diffs
 * against what's already stored so untouched dates aren't rewritten and
 * unchecked dates are deleted (not left as stale rows).
 */
async function setSignups(caregiver, dates) {
  await ensureTable();
  const pk = safeKey(caregiver.id);
  const existing = await listByCaregiver(caregiver.id);
  const existingDates = new Set(existing.map((e) => e.date));
  const wantDates = new Set(dates);

  const toAdd = dates.filter((d) => !existingDates.has(d));
  const toRemove = [...existingDates].filter((d) => !wantDates.has(d));

  const now = new Date().toISOString();
  for (const date of toAdd) {
    await client().upsertEntity({
      partitionKey: pk,
      rowKey: safeKey(date),
      date,
      caregiverId: caregiver.id,
      name: caregiver.name,
      phone: caregiver.phone,
      market: caregiver.market || '',
      signedUpAt: now,
    }, 'Replace');
  }
  for (const date of toRemove) {
    try {
      await client().deleteEntity(pk, safeKey(date));
    } catch (e) {
      if (e.statusCode !== 404) throw e;
    }
  }
  return listByCaregiver(caregiver.id);
}

/** Toggle the "scheduled" mark a scheduling partner sets once a sign-up turned into an actual booked visit. */
async function setScheduled(caregiverId, date, scheduled) {
  await ensureTable();
  await client().updateEntity({
    partitionKey: safeKey(caregiverId),
    rowKey: safeKey(date),
    scheduled: !!scheduled,
    scheduledAt: new Date().toISOString(),
  }, 'Merge');
}

async function listByCaregiver(caregiverId) {
  await ensureTable();
  const pk = safeKey(caregiverId);
  const rows = [];
  for await (const entity of client().listEntities({ queryOptions: { filter: `PartitionKey eq '${pk}'` } })) {
    rows.push(entity);
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date));
}

/** Every sign-up row, for the scheduler admin matrix. Small dataset (caregivers x Sundays) — a full scan is fine. */
async function listAll() {
  await ensureTable();
  const rows = [];
  for await (const entity of client().listEntities()) {
    rows.push(entity);
  }
  return rows;
}

module.exports = { ensureTable, setSignups, setScheduled, listByCaregiver, listAll, safeKey };
