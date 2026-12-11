// Admin dashboard, ledger and settings. Run with: npm test
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { upsertAdmin } from '../src/services/auth.mjs';
import { resetStore, store } from '../src/store/index.mjs';
import { FEE, ORIGIN, api, participant, pay, setup, verify, webhook } from './helpers.mjs';

const PASSWORD = 'correct horse battery';
let fake;

beforeEach(async () => {
  fake = setup();
  await upsertAdmin({ email: 'Owner@NFSkills.test', name: 'Owner', role: 'admin', password: PASSWORD });
  await upsertAdmin({ email: 'viewer@nfskills.test', name: 'Viewer', role: 'viewer', password: PASSWORD });
});

async function signIn(email = 'owner@nfskills.test', password = PASSWORD) {
  const res = await api('POST', '/api/admin/login', { email, password }, { Origin: ORIGIN });
  assert.equal(res.status, 200, res.body.message);
  const cookie = res.headers.get('set-cookie').split(';')[0];
  const as = (method, path, body, headers = {}) => api(method, path, body, { Cookie: cookie, Origin: ORIGIN, 'X-CSRF-Token': res.body.data.csrf, ...headers });
  return { cookie, csrf: res.body.data.csrf, as, setCookie: res.headers.get('set-cookie') };
}

const registerAndPay = async (details = participant, overrides = {}) => {
  const created = await api('POST', '/api/payments/create-order', details);
  const payment = pay(fake, created.body.data.orderId, overrides);
  return { orderId: created.body.data.orderId, payment };
};

test('no public sign-up, and every admin endpoint needs a session', async () => {
  assert.equal((await api('POST', '/api/admin/register', { email: 'x@y.z', password: 'whatever12345' }, { Origin: ORIGIN })).status, 404);
  for (const [m, p] of [['GET', '/api/admin/dashboard'], ['GET', '/api/admin/registrations'], ['GET', '/api/admin/payments'],
    ['GET', '/api/admin/registrations/export'], ['GET', '/api/admin/bootcamp'], ['GET', '/api/admin/audit-logs'],
    ['GET', '/api/admin/invoices/pay_fake0abcdef'], ['POST', '/api/admin/payments/pay_fake0abcdef/reconcile']]) {
    assert.equal((await api(m, p, undefined, { Origin: ORIGIN })).status, 401, `${m} ${p}`);
  }
});

test('passwords are scrypt-hashed and sessions use a hardened cookie', async () => {
  const s = await store();
  const admin = await s.get('admins', 'owner@nfskills.test');
  assert.match(admin.passwordHash, /^scrypt\$32768\$8\$1\$/);
  assert.equal(admin.passwordHash.includes(PASSWORD), false);
  const { setCookie, as } = await signIn('  OWNER@nfskills.test ');
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.match(setCookie, /Secure/, 'non-localhost hosts always get Secure');
  const session = await as('GET', '/api/admin/session');
  assert.equal(session.body.data.admin.role, 'admin');
  const [stored] = await s.find('admin_sessions');
  assert.equal(stored._id.length, 64, 'only a SHA-256 of the token is stored');
});

test('wrong passwords fail generically and five in a row lock the account', async () => {
  const unknown = await api('POST', '/api/admin/login', { email: 'nobody@nfskills.test', password: 'x' }, { Origin: ORIGIN });
  const wrong = await api('POST', '/api/admin/login', { email: 'owner@nfskills.test', password: 'wrong password!' }, { Origin: ORIGIN });
  assert.equal(unknown.status, 401);
  assert.equal(wrong.body.message, unknown.body.message, 'does not reveal which accounts exist');
  for (let i = 0; i < 4; i += 1) await api('POST', '/api/admin/login', { email: 'owner@nfskills.test', password: 'wrong password!' }, { Origin: ORIGIN });
  const locked = await api('POST', '/api/admin/login', { email: 'owner@nfskills.test', password: PASSWORD }, { Origin: ORIGIN });
  assert.equal(locked.status, 423);
});

test('cross-site requests and missing CSRF tokens are rejected', async () => {
  assert.equal((await api('POST', '/api/admin/login', { email: 'owner@nfskills.test', password: PASSWORD }, { Origin: 'https://evil.test' })).status, 403);
  const { cookie, as } = await signIn();
  const noToken = await api('PATCH', '/api/admin/bootcamp', { START_DATE: '2027-01-10' }, { Cookie: cookie, Origin: ORIGIN });
  assert.equal(noToken.status, 403);
  const foreign = await as('PATCH', '/api/admin/bootcamp', { START_DATE: '2027-01-10' }, { Origin: 'https://evil.test' });
  assert.equal(foreign.status, 403);
  assert.equal((await as('PATCH', '/api/admin/bootcamp', { START_DATE: '2027-01-10' })).status, 200);
});

test('admin paths never get CORS headers, even for the public site origin', async () => {
  const { cookie } = await signIn();
  const res = await api('GET', '/api/admin/dashboard', undefined, { Cookie: cookie, Origin: 'https://reels.test' });
  assert.equal(res.headers.get('access-control-allow-origin'), null);
  const pub = await api('GET', '/api/bootcamp', undefined, { Origin: 'https://reels.test' });
  assert.equal(pub.headers.get('access-control-allow-origin'), 'https://reels.test');
});

test('logout ends the session', async () => {
  const { cookie, as } = await signIn();
  assert.equal((await as('POST', '/api/admin/logout')).status, 200);
  assert.equal((await api('GET', '/api/admin/dashboard', undefined, { Cookie: cookie })).status, 401);
});

test('the dashboard counts registrations, payments, failures and refunds from verified Razorpay data', async () => {
  const a = await registerAndPay();
  await verify(a.orderId, a.payment.id);
  const b = await registerAndPay({ ...participant, phone: '9812345679', email: 'b@example.com' }, { status: 'failed', error_description: 'Bank declined' });
  await webhook('payment.failed', { id: b.payment.id });
  const c = await registerAndPay({ ...participant, phone: '9812345670', email: 'c@example.com' });
  await verify(c.orderId, c.payment.id);
  fake.payments.get(c.payment.id).status = 'refunded';
  fake.payments.get(c.payment.id).amount_refunded = FEE;
  fake.refunds.set('rfnd_1', { id: 'rfnd_1', payment_id: c.payment.id, amount: FEE, status: 'processed', created_at: 1793000500 });
  await webhook('refund.processed', { id: 'rfnd_1', payment_id: c.payment.id });
  await api('POST', '/api/payments/create-order', { ...participant, phone: '9812345671', email: 'd@example.com' }); // never paid

  const { as } = await signIn();
  const { metrics } = (await as('GET', '/api/admin/dashboard')).body.data;
  assert.deepEqual(
    { ...metrics },
    {
      totalRegistrations: 4, confirmed: 1, pendingPayments: 1, failedAttempts: 1, successfulPayments: 1, refundedPayments: 1,
      grossPaise: FEE * 2, refundedPaise: FEE, netPaise: FEE,
    },
  );
  const failed = (await as('GET', '/api/admin/registrations?status=payment_failed')).body.data;
  assert.equal(failed.total, 1);
  const search = (await as('GET', '/api/admin/registrations?q=c%40example')).body.data;
  assert.equal(search.items[0].status, 'refunded');
  const detail = (await as('GET', `/api/admin/payments/${b.payment.id}`)).body.data;
  assert.equal(detail.payment.errorReason, 'Bank declined');
});

test('reconcile records what Razorpay reports and can never confirm an unpaid payment', async () => {
  const { as } = await signIn();
  // Browser closed after paying and the webhook was missed: reconcile recovers the registration.
  const paid = await registerAndPay();
  const r1 = await as('POST', `/api/admin/payments/${paid.payment.id}/reconcile`);
  assert.equal(r1.body.data.state, 'confirmed');
  assert.equal(fake.sheet.size, 1);
  // A failed payment stays failed.
  const failed = await registerAndPay({ ...participant, phone: '9812345679' }, { status: 'failed' });
  const r2 = await as('POST', `/api/admin/payments/${failed.payment.id}/reconcile`);
  assert.equal(r2.body.data.state, 'failed');
  // A captured payment for the wrong amount is never confirmed.
  const short = await registerAndPay({ ...participant, phone: '9812345670' }, { amount: 100 });
  const r3 = await as('POST', `/api/admin/payments/${short.payment.id}/reconcile`);
  assert.equal(r3.body.data.state, 'unverified');
  // A payment from another program is refused outright.
  fake.orders.set('order_otherprog1', { id: 'order_otherprog1', amount: FEE, currency: 'INR', status: 'paid', notes: { program: 'other' } });
  const foreign = pay(fake, 'order_otherprog1');
  assert.equal((await as('POST', `/api/admin/payments/${foreign.id}/reconcile`)).status, 404);
  const { metrics } = (await as('GET', '/api/admin/dashboard')).body.data;
  assert.equal(metrics.confirmed, 1);
  // There is no endpoint that sets a status by hand.
  assert.equal((await as('PATCH', `/api/admin/payments/${failed.payment.id}`, { status: 'captured' })).status, 404);
  // Bulk re-check of open orders.
  const open = await api('POST', '/api/payments/create-order', { ...participant, phone: '9812345672' });
  pay(fake, open.body.data.orderId);
  const bulk = await as('POST', '/api/admin/payments/reconcile-open');
  assert.ok(bulk.body.data.results.some((x) => x.state === 'confirmed'));
});

test('viewers can read but cannot export, change settings or reconcile', async () => {
  const { as } = await signIn('viewer@nfskills.test');
  assert.equal((await as('GET', '/api/admin/dashboard')).status, 200);
  assert.equal((await as('GET', '/api/admin/registrations/export')).status, 403);
  assert.equal((await as('PATCH', '/api/admin/bootcamp', { START_DATE: '2027-01-10' })).status, 403);
  assert.equal((await as('POST', '/api/admin/payments/pay_fake0abcdef/reconcile')).status, 403);
  assert.equal((await as('GET', '/api/admin/audit-logs')).status, 403);
});

test('settings are validated as a whole, reach the public API, and are audit-logged', async () => {
  const { as } = await signIn();
  const bad = await as('PATCH', '/api/admin/bootcamp', { START_DATE: '10/01/2027', PROGRAM_FEE_PAISE: '12.5', SUPPORT_EMAIL: 'nope', RAZORPAY_KEY_SECRET: 'x' });
  assert.equal(bad.status, 422);
  assert.deepEqual(Object.keys(bad.body.errors).sort(), ['PROGRAM_FEE_PAISE', 'RAZORPAY_KEY_SECRET', 'START_DATE', 'SUPPORT_EMAIL']);
  assert.equal((await api('GET', '/api/bootcamp')).body.data.startDate, null, 'nothing half-applied');

  const ok = await as('PATCH', '/api/admin/bootcamp', {
    START_DATE: '2027-01-10', PROGRAM_FEE_PAISE: '199900', ORIGINAL_PRICE_PAISE: '299900',
    CONFIRMED_BENEFITS: ['Certificate of participation', 'Session recordings'], REGISTRATION_STATUS: 'open', SUPPORT_PHONE: '+91 90000 00000',
  });
  assert.equal(ok.status, 200);
  const pub = (await api('GET', '/api/bootcamp')).body.data;
  assert.equal(pub.startDate, '2027-01-10');
  assert.equal(pub.pricing.totalPaise, 199900);
  assert.equal(pub.pricing.originalPaise, 299900);
  assert.deepEqual(pub.benefits, ['Certificate of participation', 'Session recordings']);
  assert.equal(pub.support.phone, '+91 90000 00000');
  // The new price is what checkout charges.
  const created = await api('POST', '/api/payments/create-order', participant);
  assert.equal(created.body.data.amount, 199900);

  const discount = await as('PATCH', '/api/admin/bootcamp', { ORIGINAL_PRICE_PAISE: '100000' });
  assert.equal(discount.status, 422, 'a "discount" price must be higher than the fee');

  await as('PATCH', '/api/admin/bootcamp', { PROGRAM_FEE_PAISE: null });
  assert.equal((await api('GET', '/api/bootcamp')).body.data.pricing.totalPaise, FEE, 'reset falls back to the environment');

  const log = (await as('GET', '/api/admin/audit-logs')).body.data.items;
  const updates = log.filter((x) => x.action === 'bootcamp.update');
  assert.equal(updates.length, 2);
  assert.ok(updates.some((u) => u.details.changes.some((c) => c.field === 'START_DATE' && c.to === '2027-01-10' && c.from === null)));
  assert.ok(updates.every((u) => u.actor === 'owner@nfskills.test'));
  assert.ok(log.some((x) => x.action === 'admin.login'));
});

test('CSV export neutralises spreadsheet formulas and is audit-logged', async () => {
  const evil = { ...participant, name: 'Asha Rao', occupation: 'other' };
  const { orderId, payment } = await registerAndPay(evil);
  await verify(orderId, payment.id);
  const s = await store();
  await s.upsert('registrations', 'NFR-EVIL0001', { name: '=HYPERLINK("http://x")', email: 'e@x.test', status: 'pending', updatedAt: new Date().toISOString() }, { createdAt: new Date().toISOString() });
  const { as } = await signIn();
  const res = await as('GET', '/api/admin/registrations/export');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition'), /attachment; filename="nf-reel-registrations-/);
  assert.match(res.body, /"'=HYPERLINK\(""http:\/\/x""\)"/);
  assert.match(res.body, /Asha Rao/);
  const log = (await as('GET', '/api/admin/audit-logs')).body.data.items;
  assert.ok(log.some((x) => x.action === 'registrations.export' && x.details.count === 2));
});

test('admin invoice access goes through the same verification gate', async () => {
  const { orderId, payment } = await registerAndPay();
  const { as } = await signIn('viewer@nfskills.test');
  const pdf = await as('GET', `/api/admin/invoices/${payment.id}`);
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  const unpaid = await registerAndPay({ ...participant, phone: '9812345679' }, { status: 'failed' });
  assert.equal((await as('GET', `/api/admin/invoices/${unpaid.payment.id}`)).status, 402);
  void orderId;
});

test('webhook events are processed once per Razorpay event ID', async () => {
  const { payment } = await registerAndPay();
  const first = await webhook('payment.captured', { id: payment.id }, { eventId: 'evt_1' });
  const again = await webhook('payment.captured', { id: payment.id }, { eventId: 'evt_1' });
  assert.equal(first.body.message, 'Processed.');
  assert.equal(again.body.message, 'Already processed.');
  assert.equal(fake.sheet.size, 1);
  // A failed delivery is not marked processed, so Razorpay's retry still works.
  const other = await registerAndPay({ ...participant, phone: '9812345679' });
  fake.sheetDown = true;
  assert.equal((await webhook('payment.captured', { id: other.payment.id }, { eventId: 'evt_2' })).status, 502);
  fake.sheetDown = false;
  assert.equal((await webhook('payment.captured', { id: other.payment.id }, { eventId: 'evt_2' })).body.message, 'Processed.');
});

test('a database outage never blocks a payment, and production without a database disables admin only', async () => {
  // Production, no MONGODB_URI: payments work, the admin area answers 503.
  resetStore();
  delete process.env.STORE;
  process.env.NODE_ENV = 'production';
  const { orderId, payment } = await registerAndPay();
  const verified = await verify(orderId, payment.id);
  assert.equal(verified.body.data.state, 'confirmed');
  const login = await api('POST', '/api/admin/login', { email: 'owner@nfskills.test', password: PASSWORD }, { Origin: ORIGIN });
  assert.equal(login.status, 503);
  // A configured database that is unreachable is reported, but checkout still succeeds.
  resetStore();
  process.env.MONGODB_URI = 'mongodb://127.0.0.1:1/never';
  const second = await registerAndPay({ ...participant, phone: '9812345679' });
  const res = await verify(second.orderId, second.payment.id);
  assert.equal(res.body.data.state, 'confirmed');
});

test('the dashboard page is served same-origin with a strict CSP', async () => {
  const page = await api('GET', '/admin');
  assert.equal(page.status, 200);
  const csp = page.headers.get('content-security-policy');
  assert.match(csp, /script-src 'self'/);
  assert.doesNotMatch(csp, /unsafe-inline/);
  assert.match(page.body, /<script type="module" src="\/admin\/admin.js">/);
  assert.equal((await api('GET', '/admin/admin.js')).status, 200);
  assert.equal((await api('GET', '/admin/../src/app.mjs')).status, 404);
});

test('login works behind a TLS proxy (https Origin, http server URL) and still blocks cross-site requests', async () => {
  const creds = { email: 'owner@nfskills.test', password: PASSWORD };
  // Render: the browser is on https://api.test, the server only sees http://api.test.
  const proxied = await api('POST', '/api/admin/login', creds, { Origin: 'https://api.test', 'Sec-Fetch-Site': 'same-origin' });
  assert.equal(proxied.status, 200, proxied.body.message);
  const noFetchMeta = await api('POST', '/api/admin/login', creds, { Origin: 'https://api.test' });
  assert.equal(noFetchMeta.status, 200, noFetchMeta.body.message);

  const crossSite = await api('POST', '/api/admin/login', creds, { Origin: 'https://evil.test', 'Sec-Fetch-Site': 'cross-site' });
  assert.equal(crossSite.status, 403);
  const sameSite = await api('POST', '/api/admin/login', creds, { Origin: 'https://reels.test', 'Sec-Fetch-Site': 'same-site' });
  assert.equal(sameSite.status, 403);
  const oldBrowser = await api('POST', '/api/admin/login', creds, { Origin: 'https://evil.test' });
  assert.equal(oldBrowser.status, 403);
});
