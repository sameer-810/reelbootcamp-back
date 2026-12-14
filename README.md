# NF Skills Reel Bootcamp — API

Node 20+ and no required dependencies. It handles registration validation, Razorpay orders and verification, the webhook, the success-page status, PDF invoices, the Google Sheet sync and the admin dashboard (`/admin`). The only optional dependency is the `mongodb` driver, used once `MONGODB_URI` is set.

Razorpay is the system of record. The participant's details are stored in the notes of the Razorpay order. A registration only exists once Razorpay reports the payment as **captured**, for the exact order amount, in INR, on an order created for this program (`notes.program = reel-5day`). Every confirmation, invoice and set of joining instructions goes through that one check.

## Run locally

```bash
cp .env.example .env      # fill in what you have; blanks are fine
npm start                 # http://localhost:8787
npm test                  # 40 node:test cases, no network
npm run admin:create -- --email you@example.com --name "Your Name"   # first admin, then open http://localhost:8787/admin
```

If `RAZORPAY_KEY_ID` or `RAZORPAY_KEY_SECRET` is missing, the payment routes return `503`. The public site then shows "Registration opens soon". Payments also stay disabled until `PROGRAM_FEE_PAISE` is set.

## API

Every response has the shape `{ success, message, data, errors }`.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/health` | Liveness check; also reports whether payments are configured |
| GET | `/api/bootcamp` | Public facts: only confirmed values; unset ones come back as `null` |
| POST | `/api/registrations` | Validate the form only (no side effects) |
| POST | `/api/payments/create-order` | Create a Razorpay order. **The server sets the amount**; any amount sent by the browser is ignored |
| POST | `/api/payments/verify` | Check the checkout signature, then confirm with Razorpay. Returns `200` when confirmed, `202` while processing |
| POST | `/api/payments/webhook` | Razorpay webhook (`payment.captured`, `payment.authorized`, `order.paid`, `payment.failed`, `refund.created`, `refund.processed`, `refund.failed`). Each `x-razorpay-event-id` is processed once |
| GET | `/api/registrations/status?payment_id=&token=` | Data for the success page (requires a token) |
| POST | `/api/registrations/find` | `{ paymentId, phone }` returns a fresh access token |
| GET | `/api/invoices/:paymentId?token=` | Invoice PDF |

How it is protected:
- CORS only allows the origins listed in `FRONTEND_ORIGIN`.
- Writes are limited to 20 per 10 minutes per IP, and reads to 120 per minute.
- Request bodies are capped at 16 KB.
- Security headers are sent on every response.
- Unknown errors return a generic `502` with no internal details.

## Razorpay setup (test mode first)

1. In the Razorpay dashboard, switch to **Test mode** and generate keys. Put them in `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET`.
2. Under **Webhooks**, add `https://<api-host>/api/payments/webhook`.
   - Events: `payment.captured`, `payment.authorized`, `order.paid`, `payment.failed`, `refund.created`, `refund.processed`, `refund.failed`.
   - Choose a secret and put the same value in `RAZORPAY_WEBHOOK_SECRET`.
3. Set `PROGRAM_FEE_PAISE` (for example, `499900` = ₹4,999).
   - `TEST_AMOUNT_PAISE` can make test charges smaller.
   - It only applies with `rzp_test_` keys and when `NODE_ENV` is not `production`.
4. Live keys need explicit approval from NF Skills. Swap the keys and the webhook secret together.

The webhook makes registration reliable. If the participant closes the browser after paying, the webhook still captures the payment and writes the sheet row. If the sheet write fails, the webhook returns an error so Razorpay retries it.

## Google Sheet setup

1. Create a **new** Google Sheet for this bootcamp. Do not reuse any existing participant sheet.
2. Open **Extensions → Apps Script** and paste in `integrations/google-sheet.gs`.
3. Set `SECRET` in the script to a long random value, and use the same value for `SHEET_WEBHOOK_SECRET`.
4. Choose **Deploy → New deployment → Web app**. Set "Execute as: Me" and "Who has access: Anyone". Put the `/exec` URL in `SHEET_WEBHOOK_URL`.

Each valid checkout submission adds a row to **Registration Attempts**, including the student’s contact details, submission time, order ID when available, and whether checkout could open. Students who leave checkout before paying appear here. Verified payments appear in the original participant tab and are deduplicated by payment ID. Match the tabs by Razorpay order ID.

For an existing deployment, update the Apps Script web app to a new version with the revised receiver. Set both webhook variables on the backend host and restart or redeploy the backend. Attempt logging is best effort during a Sheets outage. Verified payments can be delivered again by the Razorpay webhook.

## Deploy

**Render:** use `render.yaml`, or create a Node web service with:
- root directory: the repository root
- start command `node src/server.mjs`
- health check `/api/health`
- `TRUST_PROXY=1`

**Vercel:** import the repository (root directory: the repository root). `vercel.json` sends `/api/*` and `/admin/*` to `api/index.mjs` and bundles the `admin/` folder.

On either host:
- Set `NODE_ENV=production`.
- Set `FRONTEND_ORIGIN` to the live site origin.
- Enter all secrets in the host dashboard, never in git.
- Set `MONGODB_URI` if you want the admin dashboard. A serverless host has no disk for the file store.

## Admin dashboard

The backend serves the dashboard at `/admin` on its own origin, with a strict Content-Security-Policy and no CORS. It has five pages: Overview (metrics), Registrations (search, filter, CSV export), Payments (detail with live Razorpay data, refunds, invoice), Bootcamp settings and the Audit log.

### Storage

| Setting | Store used |
|---|---|
| `MONGODB_URI` set | MongoDB (database `MONGODB_DB`, default `nfskills_reels`). Run `npm install mongodb` first |
| No URI, not production | JSON file at `.data/store.json` (git-ignored; `STORE_FILE` moves it) |
| No URI, production | None. `/api/admin/*` returns `503`; payments, invoices and the sheet keep working |

Use a **new, empty** database. Never point it at the original bootcamp's data.

The database is a read model of what Razorpay reports. It is written on a best-effort basis, so a database outage never blocks or fails a payment. Unique keys (payment ID, order ID, invoice number, webhook event ID) stop retries and duplicate webhooks from creating duplicates.

Collections: `bootcamps`, `registrations`, `payment_orders`, `transactions`, `webhook_events`, `invoices`, `refunds`, `admins`, `admin_sessions`, `audit_logs`.

### Accounts

There is no sign-up page. Admins are created from the command line on the server:

```bash
npm run admin:create -- --email you@example.com --name "Your Name" --role admin
```

- The password is asked for without echo (minimum 12 characters). Running the command again for the same email resets the password and signs out that admin's sessions.
- Roles:
  - `admin`: everything.
  - `viewer`: read-only. Cannot export, change settings, reconcile or read the audit log.
- Passwords are hashed with scrypt.
- Sessions:
  - An HttpOnly, SameSite=Strict cookie that lasts 8 hours.
  - Every change also needs a CSRF token and a same-origin request.
- Lockouts:
  - Five wrong passwords lock the account for 15 minutes.
  - Logins are limited to 10 per 15 minutes per IP.
- Logins, failed logins, exports, settings changes, reconciles and invoice downloads are written to the audit log.

### Endpoints

All require a signed-in admin. ✱ = `admin` role only.

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/admin/login` · `/api/admin/logout` | Start or end a session |
| GET | `/api/admin/session` | Current admin and CSRF token |
| GET | `/api/admin/dashboard` | Registrations, confirmed, pending, failed, refunded, gross / refunded / net |
| GET | `/api/admin/registrations?q=&status=&page=` | Search and filter |
| GET | `/api/admin/registrations/export` ✱ | CSV (cells that start with a formula character are neutralised) |
| GET | `/api/admin/payments?q=&status=&page=` | Payments |
| GET | `/api/admin/payments/:id` | Stored record plus live Razorpay details and refunds |
| POST | `/api/admin/payments/:id/reconcile` ✱ | Re-check one payment with Razorpay |
| POST | `/api/admin/payments/reconcile-open` ✱ | Re-check up to 25 open orders |
| GET | `/api/admin/invoices/:id` | Invoice PDF |
| GET · PATCH | `/api/admin/bootcamp` (PATCH ✱) | Read or change the program facts |
| GET | `/api/admin/audit-logs` ✱ | Audit log |

**Reconcile never marks a payment as paid by hand.** It asks Razorpay again and records what Razorpay reports: confirmed, processing, failed or refunded. A payment stays unconfirmed unless Razorpay reports it as captured, for the exact amount and for this program.

**Settings** override the matching `.env` values: name, start date, timings, hours, mode, fee, original price, benefits, deliverables, registration status and close time, support contacts and joining instructions. Every server instance picks up a change within 30 seconds. "Reset" goes back to the `.env` value. Secrets and keys can only be set in the environment.
