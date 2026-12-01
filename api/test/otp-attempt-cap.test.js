'use strict';
// The 5-wrong-guess cap must hold when guesses arrive at the same moment.
// Before the fix every parallel request read attempts=0, compared its code,
// and wrote attempts=1, so 50 guesses got 50 comparisons.
//
// Runs against an in-memory table that honours ETags the way Azure Tables
// does (If-Match mismatch -> 412). No network, no SMS.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');

process.env.OTP_SECRET = 'test-secret';
const tables = require('@azure/data-tables');

function fakeTable() {
  const rows = new Map();
  let seq = 0;
  const tick = () => new Promise((r) => setImmediate(r));
  const err = (statusCode) => Object.assign(new Error('table ' + statusCode), { statusCode });
  const key = (pk, rk) => pk + '|' + rk;
  return {
    rows,
    async createTable() {},
    async getEntity(pk, rk) {
      await tick();
      const row = rows.get(key(pk, rk));
      if (!row) throw err(404);
      return { ...row };
    },
    async upsertEntity(e) {
      await tick();
      rows.set(key(e.partitionKey, e.rowKey), { ...e, etag: 'v' + ++seq });
    },
    async updateEntity(e, mode, options) {
      await tick();
      const k = key(e.partitionKey, e.rowKey);
      const row = rows.get(k);
      if (!row) throw err(404);
      const etag = (options && options.etag) || '*';
      if (etag !== '*' && etag !== row.etag) throw err(412);
      rows.set(k, { ...row, ...e, etag: 'v' + ++seq });
    },
    async deleteEntity(pk, rk) {
      await tick();
      rows.delete(key(pk, rk));
    },
  };
}

const table = fakeTable();
tables.TableClient.fromConnectionString = () => table;
const otp = require('../src/lib/otp');

const PHONE = '5550100000';
const hash = (code) => crypto.createHmac('sha256', 'test-secret').update(PHONE + '.' + code).digest('hex');
function seed(code) {
  table.rows.clear();
  table.rows.set(PHONE + '|code', {
    partitionKey: PHONE, rowKey: 'code', codeHash: hash(code), caregiverId: 'cg1',
    expiresAt: new Date(Date.now() + 600000).toISOString(), attempts: 0, etag: 'v0',
  });
}

test('50 concurrent wrong codes: no more than 5 are checked', async () => {
  seed('123456');
  const guesses = Array.from({ length: 50 }, (_, i) => String(900000 + i));
  const results = await Promise.all(guesses.map((g) => otp.verifyCode(PHONE, g)));
  const checked = results.filter((r) => r.error === 'Incorrect code.').length;
  assert.ok(results.every((r) => r.ok === false));
  assert.ok(checked <= 5, `${checked} guesses were compared against the code`);
  assert.strictEqual(checked, 5);
  // The code is spent: even the right one is refused now.
  const after = await otp.verifyCode(PHONE, '123456');
  assert.strictEqual(after.ok, false);
});

test('a correct code among a concurrent flood only wins inside the first 5 checks', async () => {
  seed('123456');
  const guesses = Array.from({ length: 49 }, (_, i) => String(900000 + i)).concat('123456');
  const results = await Promise.all(guesses.map((g) => otp.verifyCode(PHONE, g)));
  const compared = results.filter((r) => r.ok || r.error === 'Incorrect code.').length;
  assert.ok(compared <= 5, `${compared} guesses were compared`);
});

test('sequential behaviour is unchanged', async () => {
  seed('123456');
  for (let i = 0; i < 4; i++) {
    assert.strictEqual((await otp.verifyCode(PHONE, '000000')).error, 'Incorrect code.');
  }
  const good = await otp.verifyCode(PHONE, '123456');   // 5th attempt, correct
  assert.strictEqual(good.ok, true);
  assert.strictEqual(good.caregiverId, 'cg1');
  assert.strictEqual(otp.verifySession(good.token), 'cg1');
  assert.strictEqual((await otp.verifyCode(PHONE, '123456')).ok, false);   // single use

  seed('123456');
  for (let i = 0; i < 5; i++) await otp.verifyCode(PHONE, '000000');
  const locked = await otp.verifyCode(PHONE, '123456');
  assert.strictEqual(locked.ok, false);
  assert.match(locked.error, /Too many incorrect attempts/);
});
