'use strict';
// Saving sign-ups must only accept real Sundays written as YYYY-MM-DD.
// Before the fix isPast("xyz") was false, so junk and weekday dates were
// stored as sign-ups.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const stub = (rel, exports) => {
  const id = require.resolve(rel);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};
let handler = null;
const saved = [];
let existing = [];
stub('@azure/functions', { app: { http: (name, def) => { handler = def.handler; } } });
stub(path.join(__dirname, '../src/lib/directory'), {
  configured: () => true,
  lookupById: async (id) => ({ id, name: 'Test Caregiver', market: 'Test' }),
});
stub(path.join(__dirname, '../src/lib/tableStore'), {
  listByCaregiver: async () => existing,
  setSignups: async (cg, dates) => { saved.push(dates); return dates.map((date) => ({ date })); },
});
stub(path.join(__dirname, '../src/lib/otp'), { verifySession: (t) => (t === 'good' ? 'cg1' : null), configured: () => true });
require('../src/functions/sundaySignup');

const post = async (dates) => {
  const res = await handler({
    method: 'POST', url: 'https://example.invalid/api/sundaySignup',
    headers: { get: (h) => (h === 'authorization' ? 'Bearer good' : null) },
    json: async () => ({ dates }),
  }, { error() {} });
  return { status: res.status, body: JSON.parse(res.body) };
};
function futureSunday(weeksOut) {
  const d = new Date(); d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + ((7 - d.getUTCDay()) % 7) + 7 * weeksOut);
  return d.toISOString().slice(0, 10);
}

test('a weekday and a junk string are rejected and nothing is saved', async () => {
  saved.length = 0; existing = [];
  const r = await post(['2026-12-02', 'xyz']);          // a Wednesday, and garbage
  assert.strictEqual(r.status, 400);
  assert.strictEqual(saved.length, 0);
});

test('other malformed entries are rejected', async () => {
  for (const bad of ['xyz', '', '2027-02-30', '2027-13-07', '2027-1-3', '01/03/2027',
    '2027-01-03T00:00:00Z', ' 2027-01-03', '2027-01-04', 20270103, null, {}]) {
    saved.length = 0;
    const r = await post([futureSunday(2), bad]);
    assert.strictEqual(r.status, 400, JSON.stringify(bad));
    assert.strictEqual(saved.length, 0, JSON.stringify(bad));
  }
});

test('real Sundays are still saved', async () => {
  saved.length = 0; existing = [];
  const a = futureSunday(2), b = futureSunday(5);
  const r = await post([b, a]);
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body.dates, [a, b]);
});

test('a past Sunday is dropped quietly, as before', async () => {
  saved.length = 0; existing = [];
  const a = futureSunday(3);
  const r = await post(['2026-01-04', a]);               // a real Sunday, long gone
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body.dates, [a]);
});

test('an empty list still clears sign-ups', async () => {
  saved.length = 0; existing = [];
  const r = await post([]);
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(saved, [[]]);
});
