'use strict';

// SMS one-time-code verification, closing the "anyone who knows or guesses a
// caregiver's phone number can view/edit their Sunday sign-ups" gap the
// README used to document as an accepted risk. A caregiver must now prove
// they control the phone (a 6-digit SMS code) before `mine`/save will act on
// their behalf. `lookup` (name confirmation only, no schedule data) stays
// phone-only — it's what shows "Is this you?" before a code is even sent.
//
// Session token: JSON {cg: caregiverId, exp} HMAC-signed with OTP_SECRET,
// base64url-encoded. Stateless (no server-side session store) — same trust
// model as a signed cookie. Sending re-uses the tribute-direct-line-sms
// Twilio account (raw REST call, no SDK dependency needed for one endpoint).

const crypto = require('crypto');
const { TableClient } = require('@azure/data-tables');

const CONN = process.env.AzureWebJobsStorage || 'UseDevelopmentStorage=true';
const OTP_TABLE = process.env.OTP_TABLE || 'SundayOtpCodes';
const SECRET = process.env.OTP_SECRET || '';

const CODE_TTL_MS = 10 * 60 * 1000;         // code valid for 10 minutes
const RESEND_COOLDOWN_MS = 45 * 1000;        // min gap between sends to the same phone
const SEND_WINDOW_MS = 15 * 60 * 1000;       // rolling window for the send-count cap
const MAX_SENDS_PER_WINDOW = 5;              // codes per phone per window
const MAX_VERIFY_ATTEMPTS = 5;               // wrong codes before the code is invalidated
const MAX_CLAIM_RETRIES = 8;                // re-reads when a parallel guess wins the attempt slot
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

let _client = null;
let _ensured = false;
function client() {
  if (!_client) _client = TableClient.fromConnectionString(CONN, OTP_TABLE, { allowInsecureConnection: true });
  return _client;
}
async function ensureTable() {
  if (_ensured) return;
  await client().createTable();
  _ensured = true;
}

function safeKey(s) {
  return String(s).replace(/[/\\#?]/g, '_');
}

function hmac(input) {
  return crypto.createHmac('sha256', SECRET).update(input).digest('hex');
}

function timingSafeEq(a, b) {
  return a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function genCode() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

function formatE164(last10Phone) {
  return '+1' + last10Phone;
}

function configured() {
  return Boolean(SECRET) && Boolean(process.env.TWILIO_ACCOUNT_SID) && Boolean(process.env.TWILIO_AUTH_TOKEN);
}

async function sendSms(to, body) {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const messagingServiceSid = process.env.TWILIO_MESSAGING_SERVICE_SID;
  const auth = Buffer.from(`${sid}:${token}`).toString('base64');
  const params = new URLSearchParams({ To: to, Body: body });
  if (messagingServiceSid) params.set('MessagingServiceSid', messagingServiceSid);
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: 'POST',
    headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Twilio send failed (${res.status}): ${text.slice(0, 200)}`);
  }
}

/** Request a code for a phone already confirmed to match `caregiver` ({id, phone}). */
async function requestCode(caregiver) {
  if (!configured()) throw new Error('OTP not configured');
  await ensureTable();
  const pk = safeKey(caregiver.phone);
  let row = null;
  try { row = await client().getEntity(pk, 'code'); } catch (e) { if (e.statusCode !== 404) throw e; }

  const now = Date.now();
  if (row && now - new Date(row.lastSentAt).getTime() < RESEND_COOLDOWN_MS) {
    return { ok: false, reason: 'cooldown', error: 'Please wait a moment before requesting another code.' };
  }
  const windowStart = row && row.windowStart ? new Date(row.windowStart).getTime() : now;
  const inWindow = now - windowStart < SEND_WINDOW_MS;
  const sendCount = inWindow && row ? row.sendCount || 0 : 0;
  if (inWindow && sendCount >= MAX_SENDS_PER_WINDOW) {
    return { ok: false, reason: 'rate_limited', error: 'Too many code requests. Try again in a few minutes.' };
  }

  // Rate-limit bookkeeping is written before the send attempt (so a failing
  // number can't be used to bypass the cooldown/window caps by hammering
  // requestCode), but the code itself is only usable once the SMS actually
  // sends — a delivery failure shouldn't silently issue a code nobody got.
  const code = genCode();
  const nowIso = new Date(now).toISOString();
  await client().upsertEntity({
    partitionKey: pk,
    rowKey: 'code',
    codeHash: hmac(pk + '.' + code),
    caregiverId: caregiver.id,
    createdAt: nowIso,
    expiresAt: new Date(now + CODE_TTL_MS).toISOString(),
    attempts: 0,
    lastSentAt: nowIso,
    windowStart: inWindow ? new Date(windowStart).toISOString() : nowIso,
    sendCount: (inWindow ? sendCount : 0) + 1,
  }, 'Replace');

  try {
    await sendSms(formatE164(caregiver.phone), `Your Tribute Sunday sign-up code is ${code}. It expires in 10 minutes.`);
  } catch (e) {
    return { ok: false, reason: 'send_failed', error: 'Could not send the code — contact your scheduler.' };
  }
  return { ok: true };
}

/**
 * Verify a code for a phone (last-10 digits), returning a session token on success.
 *
 * Every guess must first CLAIM one of the MAX_VERIFY_ATTEMPTS slots, and the
 * claim is a conditional write on the row's ETag. Two requests that read the
 * same row cannot both claim from it: one gets 412, re-reads, and tries again.
 * Only a request holding a claim compares its code, so the cap holds however
 * many guesses arrive at once. (It used to read the count, compare, then write
 * count + 1 unconditionally, so parallel guesses all saw 0.)
 */
async function verifyCode(phoneLast10, code) {
  await ensureTable();
  const pk = safeKey(phoneLast10);
  for (let tries = 0; tries < MAX_CLAIM_RETRIES; tries++) {
    let row = null;
    try { row = await client().getEntity(pk, 'code'); } catch (e) { if (e.statusCode !== 404) throw e; }
    if (!row) return { ok: false, error: 'No code was requested for that number. Request a new one.' };
    if (new Date(row.expiresAt).getTime() < Date.now()) {
      await client().deleteEntity(pk, 'code').catch(() => {});
      return { ok: false, error: 'That code expired. Request a new one.' };
    }
    if ((row.attempts || 0) >= MAX_VERIFY_ATTEMPTS) {
      await client().deleteEntity(pk, 'code').catch(() => {});
      return { ok: false, error: 'Too many incorrect attempts. Request a new code.' };
    }
    try {
      await client().updateEntity(
        { partitionKey: pk, rowKey: 'code', attempts: (row.attempts || 0) + 1 }, 'Merge', { etag: row.etag });
    } catch (e) {
      if (e.statusCode === 412) continue;   // someone else claimed from this read; look again
      if (e.statusCode === 404) return { ok: false, error: 'No code was requested for that number. Request a new one.' };
      throw e;
    }
    const actual = hmac(pk + '.' + String(code || '').trim());
    if (!timingSafeEq(row.codeHash, actual)) return { ok: false, error: 'Incorrect code.' };
    await client().deleteEntity(pk, 'code').catch(() => {}); // single use
    return { ok: true, caregiverId: row.caregiverId, token: issueSession(row.caregiverId) };
  }
  // Could not get a clean claim: fail closed rather than compare unclaimed.
  return { ok: false, error: 'Too many attempts at once. Wait a moment and try again.' };
}

function issueSession(caregiverId) {
  const payload = JSON.stringify({ cg: caregiverId, exp: Date.now() + SESSION_TTL_MS });
  const encoded = Buffer.from(payload).toString('base64url');
  return encoded + '.' + hmac(payload);
}

/** Validate a session token, returning the caregiverId it was issued for (or null). */
function verifySession(token) {
  if (!token || !SECRET) return null;
  const idx = token.lastIndexOf('.');
  if (idx < 0) return null;
  const encoded = token.slice(0, idx);
  const sig = token.slice(idx + 1);
  let payload;
  try { payload = Buffer.from(encoded, 'base64url').toString('utf8'); } catch { return null; }
  if (!timingSafeEq(hmac(payload), sig)) return null;
  let data;
  try { data = JSON.parse(payload); } catch { return null; }
  if (!data || typeof data.exp !== 'number' || Date.now() > data.exp || !data.cg) return null;
  return data.cg;
}

module.exports = { configured, requestCode, verifyCode, verifySession };
