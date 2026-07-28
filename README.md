# Tribute Sunday Sign-Up

A one-page tool for caregivers to volunteer for Sunday visits throughout the
year, since Sunday coverage is chronically short. No caregiver accounts —
identity is confirmed by phone number against the live Viv caregiver
directory, then proven with a texted 6-digit code. Schedulers get a
password-gated roster view with CSV export.

## How it works

1. Caregiver enters their phone number → the API matches it against Viv's
   caregiver directory (same "Active Caregivers" report already used by
   [`tribute-uber-recon`](../tribute-uber-recon) and the availability checker)
   and confirms their name/market back to them.
2. They confirm "yes, that's me" and the API texts a 6-digit code to that
   phone (`api/src/lib/otp.js`, via the same Twilio account as
   [`twilio-teams-bridge`](../twilio-teams-bridge)). Entering it correctly
   proves they actually control the number — not just that they knew or
   guessed it — and issues a signed, 30-day session token the browser keeps
   in `localStorage` so returning caregivers don't re-verify every visit.
3. They see every upcoming Sunday in the year, grouped by month, and check the
   ones they can work. A running count of how many other caregivers already
   signed up per Sunday is shown for visibility, not competition.
4. Saving stores one row per caregiver+Sunday in Azure Table Storage.
5. Schedulers open the same page's "Scheduler view" link, enter the admin
   password, and see every Sunday with its full caregiver list, filterable by
   market, exportable to CSV for building the actual roster.

**Lock window:** a Sunday can't be *unchecked* once it's within 5 days out
(`LOCK_DAYS` in `api/src/functions/sundaySignup.js`) — caregivers can still
add themselves at the last minute, but can't back out once schedulers are
likely already relying on the roster. Change the constant if 5 days isn't
right.

## Layout

```
api/
  src/functions/sundaySignup.js   HTTP function — all actions (see below)
  src/lib/directory.js            Viv Public API caregiver lookup (cached in-memory)
  src/lib/otp.js                  SMS code send/verify + signed session tokens
  src/lib/tableStore.js           Azure Table Storage (one row per caregiver+Sunday)
index.html                        Single-file front end, no build step —
                                  must live at the repo root, because that's
                                  what GitHub Pages serves (Pages only allows
                                  `/` or `/docs` as its source path)
.nojekyll                         Stops Pages running the file through Jekyll
```

## API

```
GET  /api/sundaySignup?action=status
GET  /api/sundaySignup?action=sundays&year=YYYY
GET  /api/sundaySignup?action=lookup&phone=NNNNNNNNNN
POST /api/sundaySignup?action=requestCode   body: { phone }
POST /api/sundaySignup?action=verifyCode    body: { phone, code }  -> { token }
GET  /api/sundaySignup?action=mine          (Authorization: Bearer <token>)
POST /api/sundaySignup   body: { dates: ["YYYY-MM-DD", ...] }  (Authorization: Bearer <token>)
GET  /api/sundaySignup?action=admin&gate=<ADMIN_GATE_PASSWORD>
```

`lookup` stays phone-only (name confirmation only, no schedule data) since
it's what drives "Is this you?" before a code is even sent. `mine` and the
save endpoint require a session token minted by `verifyCode` — the caller's
identity comes from that token, never from a client-supplied phone.

## Environment / app settings

Copy `api/local.settings.json.example` → `api/local.settings.json` for local
dev (see `.env.example` at the repo root for the same list with notes):

- `AzureWebJobsStorage` — storage connection string. Local dev can use the
  Azurite emulator (`UseDevelopmentStorage=true`); production needs a real
  Storage Account connection string (Table Storage, same account this
  Function App already uses is fine).
- `VIV_API_KEY` — Viv Public API scoped read key (PHI — server-side only,
  never sent to the browser). Andrew already holds an all-read key from
  setting up `tribute-uber-recon`; reuse it or mint a new `caregivers:read`
  scoped key from Viv's Developer → API Keys page.
- `VIV_PUBLIC_API_BASE` — defaults to `https://tribute.mavencare.com/api/v2/public`.
- `VIV_CAREGIVERS_REPORT_ID` — defaults to `6a26ed2032ec28f1d1e5c831` (the
  same "Active Caregivers" report used elsewhere).
- `VIV_CAREGIVER_COL_MAP` — JSON column-id map, already set to the real
  values captured 2026-07-08 (see `.env.example`). Report Builder rows have
  no column names, and the value-shape heuristic fallback is unreliable — in
  testing it picked a caregiver's *last name* as their market. Report has
  **separate `firstName`/`lastName` columns**, not one combined name column
  — the map supports both. If the report is ever rebuilt in Viv, column ids
  change and this needs re-capturing from a live run.
- `SIGNUPS_TABLE` — Table Storage table name, default `SundaySignups`
  (auto-created on first use).
- `ADMIN_GATE_PASSWORD` — password for the scheduler roster view.
- `OTP_SECRET` — long random string signing OTP codes and session tokens
  (e.g. `openssl rand -hex 32`). Rotating it invalidates every outstanding
  code and session immediately.
- `OTP_TABLE` — Table Storage table for in-flight codes, default `SundayOtpCodes`.
- `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN` / `TWILIO_MESSAGING_SERVICE_SID` —
  same Twilio account already used by `~/twilio-teams-bridge`
  (`tribute-direct-line-sms`); reuse those values rather than provisioning a
  second Twilio account.

**Gotcha — pagination param is `skip`, not `offset`.** Viv's public API
silently ignores `offset` in the `reports/{id}/run` body and always returns
page one; the working param is `skip` (confirmed by the response echoing
`data.page.skip`). `directory.js` already does this correctly — don't
"fix" it back to `offset` if refactoring.

**Note on `market: "Tribute"`.** Some rows in this report are internal/QA
accounts (city/market `"Tribute"`, `+caregiver@vivtraining.com` emails) —
not real field caregivers. The tool doesn't currently filter these out.

## Run locally

```
cd api
npm install
cp local.settings.json.example local.settings.json   # fill in VIV_API_KEY, ADMIN_GATE_PASSWORD
npm start          # func start — needs Azure Functions Core Tools + Azurite for table storage
```

Then serve `index.html` from any static server. Note it pins the production
API in an inline `window.SUNDAY_API_BASE` script tag, so to test against a
local `func start` you have to comment that line out (it falls back to
`/api`) or point it at `http://localhost:7071/api`. The Function App's CORS
allowlist only contains the Pages origin, so a localhost front end can't
call production from a browser.

## Deploy

This is live in two pieces:

- **Front end** — GitHub Pages, `main` branch, `/` root:
  https://tribute-home-care.github.io/tribute-sunday-signup/
  Pushing `index.html` to `main` *is* the deploy. Nothing to build.
- **API** — Azure Function App `tribute-sunday-signup` (resource group
  `tribute-dashboard`, Consumption plan), deployed from `api/`. Its CORS
  allowed-origins list must contain `https://tribute-home-care.github.io`.

**Keep the two halves in sync.** They drifted once already: the Jul 8 commit
shipped a front end that trusted a phone number alone, then the OTP flow was
added to `api/` and deployed to Azure without redeploying the front end. The
result was a live page that could look a caregiver up but got a 401 on every
save, because the API had started taking identity only from a verified
session token. If you change the auth contract on either side, ship both.

No Entra/SharePoint wiring needed — this is intentionally simpler than the
staff-facing dashboards since caregivers aren't in the Tribute tenant.

No Entra/SharePoint wiring needed — this is intentionally simpler than the
staff-facing dashboards since caregivers aren't in the Tribute tenant.
