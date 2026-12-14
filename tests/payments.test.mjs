// Run with: npm test (node --test). Adapted and extended from the base repo's test/payments.test.mjs.
// Razorpay and Google Sheets are replaced by in-memory fakes at the fetch boundary, so every backend check
// (signatures, amounts, idempotency, tokens) runs for real.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { beforeEach, test } from 'node:test';
import { handle } from '../src/app.mjs';
import { resetRateLimits } from '../src/middleware/security.mjs';
import { resetSettings } from '../src/config/settings.mjs';
import { resetStore } from '../src/store/index.mjs';

const SECRET = 'test_secret_value';
const WEBHOOK_SECRET = 'webhook_secret_value';
const SHEET_URL = 'https://sheet.test/exec';
const FEE = 149900;

const participant = {
  name: 'Asha Rao', email: 'Asha@Example.com', phone: '9812345678',
  occupation: 'student', experience: 'beginner', reason: 'reel-creation',
  acceptTerms: true, acknowledgePrivacy: true, marketingConsent: false,
};

let orders; let payments; let sheet; let attempts; let sheetDown; let razorpayDown;
const reply = (status, body) => Response.json(body, { status });

beforeEach(() => {
  resetRateLimits(); resetStore(); resetSettings();
  attempts = [];
  process.env.STORE = 'memory';
  orders = new Map(); payments = new Map(); sheet = new Map(); sheetDown = false; razorpayDown = false;
  for (const key of ['TEST_AMOUNT_PAISE', 'REGISTRATION_CLOSES_AT', 'REGISTRATION_STATUS', 'TAX_PERCENT', 'BUSINESS_GSTIN', 'NODE_ENV', 'ORIGINAL_PRICE_PAISE']) delete process.env[key];
  Object.assign(process.env, {
    RAZORPAY_KEY_ID: 'rzp_test_key', RAZORPAY_KEY_SECRET: SECRET, RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET,
    PROGRAM_FEE_PAISE: String(FEE), SHEET_WEBHOOK_URL: SHEET_URL, SHEET_WEBHOOK_SECRET: 'sheet_secret',
    WHATSAPP_GROUP_URL: 'https://chat.whatsapp.com/testinvite', FRONTEND_ORIGIN: 'https://reels.test',
    SUPPORT_PHONE: '+91 00000 00000',
  });
  globalThis.fetch = async (url, init = {}) => {
    if (url === SHEET_URL) {
      if (sheetDown) throw new Error('sheet offline');
      const { secret, paymentId, row, attempt } = JSON.parse(init.body);
      assert.equal(secret, 'sheet_secret');
      if (attempt) {
        attempts.push(attempt);
        return reply(200, { ok: true });
      }
      if (!sheet.has(paymentId)) sheet.set(paymentId, row);
      return reply(200, { ok: true });
    }
    if (razorpayDown) throw new Error('network down');
    const { pathname, searchParams } = new URL(url);
    const path = pathname.replace('/v1', '');
    const body = init.body ? JSON.parse(init.body) : null;
    assert.equal(init.headers.Authorization, `Basic ${Buffer.from(`rzp_test_key:${SECRET}`).toString('base64')}`);
    if (path === '/orders' && init.method === 'POST') {
      if ([...orders.values()].some((o) => o.receipt === body.receipt)) return reply(400, { error: { description: 'duplicate receipt' } });
      const order = { id: `order_fake${orders.size}abc`, status: 'created', created_at: 1793000000, ...body };
      orders.set(order.id, order);
      return reply(200, order);
    }
    if (path === '/orders') return reply(200, { items: [...orders.values()].filter((o) => o.receipt === searchParams.get('receipt')) });
    const orderPayments = path.match(/^\/orders\/(.+)\/payments$/);
    if (orderPayments) return reply(200, { items: [...payments.values()].filter((p) => p.order_id === orderPayments[1]) });
    const orderMatch = path.match(/^\/orders\/(.+)$/);
    if (orderMatch) {
      const order = orders.get(orderMatch[1]);
      if (!order) return reply(400, { error: { description: 'no order' } });
      if (init.method === 'PATCH') order.notes = body.notes;
      return reply(200, order);
    }
    const capture = path.match(/^\/payments\/(.+)\/capture$/);
    if (capture) {
      const payment = payments.get(capture[1]);
      payment.status = 'captured';
      orders.get(payment.order_id).status = 'paid';
      return reply(200, payment);
    }
    const paymentMatch = path.match(/^\/payments\/(.+)$/);
    if (paymentMatch) {
      const payment = payments.get(paymentMatch[1]);
      return payment ? reply(200, payment) : reply(400, { error: { description: 'no payment' } });
    }
    throw new Error(`unexpected Razorpay call ${path}`);
  };
});

const api = async (method, path, body, headers = {}) => {
  const res = await handle(new Request(`http://api.test${path}`, { method, headers, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) }));
  const type = res.headers.get('content-type') ?? '';
  return { status: res.status, headers: res.headers, body: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
};
const order = (details = participant) => api('POST', '/api/payments/create-order', details);

test('valid checkout submissions reach the attempts tab even when order creation fails', async () => {
  const opened = await order();
  assert.equal(opened.status, 201);
  razorpayDown = true;
  assert.ok((await order()).status >= 500);
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0].slice(1, 4), ['Asha Rao', 'asha@example.com', participant.phone]);
  assert.deepEqual(attempts[0].slice(-2), [opened.body.data.orderId, 'CHECKOUT READY']);
  assert.deepEqual(attempts[1].slice(-2), ['', 'CHECKOUT UNAVAILABLE']);
  assert.equal(sheet.size, 0);
});

function pay(orderId, overrides = {}) {
  const id = `pay_fake${payments.size}abcdef`;
  const payment = { id, order_id: orderId, amount: orders.get(orderId)?.amount ?? FEE, currency: 'INR', status: 'captured', method: 'upi', created_at: 1793000000, ...overrides };
  payments.set(id, payment);
  const stored = orders.get(orderId);
  if (stored) stored.status = payment.status === 'captured' ? 'paid' : 'attempted';
  return payment;
}
const sign = (orderId, paymentId) => createHmac('sha256', SECRET).update(`${orderId}|${paymentId}`).digest('hex');
const verify = (orderId, paymentId, signature = sign(orderId, paymentId)) => api('POST', '/api/payments/verify', { orderId, paymentId, signature });
const status = (paymentId, token) => api('GET', `/api/registrations/status?payment_id=${paymentId}&token=${token}`);
const webhook = (event, paymentId, secret = WEBHOOK_SECRET) => {
  const raw = JSON.stringify({ event, payload: { payment: { entity: { id: paymentId } } } });
  return api('POST', '/api/payments/webhook', raw, { 'x-razorpay-signature': createHmac('sha256', secret).update(raw).digest('hex') });
};

test('health and public bootcamp details never expose secrets or the private group link', async () => {
  const health = await api('GET', '/api/health');
  assert.equal(health.status, 200);
  const info = await api('GET', '/api/bootcamp');
  const text = JSON.stringify(info.body);
  assert.equal(info.body.data.durationDays, 5);
  assert.equal(info.body.data.pricing.totalPaise, FEE);
  for (const secret of [SECRET, WEBHOOK_SECRET, 'chat.whatsapp.com', 'sheet_secret']) assert.equal(text.includes(secret), false);
});

test('unconfirmed facts stay null and payment is disabled until a fee is configured', async () => {
  delete process.env.PROGRAM_FEE_PAISE;
  const info = await api('GET', '/api/bootcamp');
  assert.equal(info.body.data.startDate, null);
  assert.equal(info.body.data.pricing, null);
  assert.equal(info.body.data.registration.paymentsEnabled, false);
  const res = await order();
  assert.equal(res.status, 409);
  assert.equal(orders.size, 0);
});

test('invalid details are rejected before any order exists', async () => {
  const res = await order({ name: ' ', email: 'nope', phone: '12345', occupation: 'astronaut', acceptTerms: false });
  assert.equal(res.status, 422);
  assert.deepEqual(Object.keys(res.body.errors).sort(), ['acceptTerms', 'acknowledgePrivacy', 'email', 'name', 'occupation', 'phone']);
  assert.equal(orders.size, 0);
  const valid = await api('POST', '/api/registrations', participant);
  assert.equal(valid.status, 200);
});

test('the amount is fixed by the server, tax is added, and the registration travels on the order', async () => {
  process.env.TAX_PERCENT = '18';
  const res = await order({ ...participant, phone: '+91 98123-45678', amount: 1, currency: 'USD' });
  assert.equal(res.status, 201);
  assert.equal(res.body.data.amount, Math.round(FEE * 1.18));
  const notes = orders.get(res.body.data.orderId).notes;
  assert.equal(notes.program, 'reel-5day');
  assert.equal(notes.email, 'asha@example.com');
  assert.match(notes.registrationId, /^NFR-[0-9A-F]{8}$/);
  assert.equal(JSON.stringify(res.body).includes(SECRET), false);
});

test('successful payment: confirmation, invoice and sheet row all come from the verified payment', async () => {
  const created = await order();
  const payment = pay(created.body.data.orderId);
  const verified = await verify(created.body.data.orderId, payment.id);
  assert.equal(verified.status, 200);
  assert.equal(verified.body.data.state, 'confirmed');
  assert.equal(JSON.stringify(verified.body).includes('chat.whatsapp.com'), false, 'the WhatsApp group link feature was removed');

  const s = await status(payment.id, verified.body.data.token);
  assert.equal(s.body.data.state, 'confirmed');
  assert.equal(s.body.data.participantName, 'Asha Rao');
  // The WhatsApp group link was removed: even if WHATSAPP_GROUP_URL is still set on a host, it is never sent.
  assert.equal(JSON.stringify(s.body).includes('chat.whatsapp.com'), false);
  assert.deepEqual(Object.keys(s.body.data.joining), ['instructions']);

  const pdf = await api('GET', `/api/invoices/${payment.id}?token=${verified.body.data.token}`);
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  const raw = pdf.body.toString('latin1');
  assert.ok(raw.startsWith('%PDF-1.4') && raw.trimEnd().endsWith('%%EOF'));
  for (const expected of ['Asha Rao', 'asha@example.com', '+91 98123 45678', '1,499.00', '5-Day Viral Reel Creation Bootcamp', payment.id, s.body.data.invoiceNo]) {
    assert.ok(raw.includes(expected), `PDF is missing ${expected}`);
  }
  for (const removed of ['Production Deployment', 'GST']) assert.equal(raw.includes(removed), false, `PDF still shows ${removed}`);

  const row = sheet.get(payment.id);
  assert.equal(row.length, 17);
  assert.equal(row[2], 'Asha Rao');
  assert.equal(row[12], payment.id);
  assert.equal(row[15], 'CONFIRMED');
});

test('GST is printed only when a GSTIN is configured', async () => {
  process.env.TAX_PERCENT = '18';
  process.env.BUSINESS_GSTIN = '27ABCDE1234F1Z5';
  const created = await order();
  const payment = pay(created.body.data.orderId);
  const { body } = await verify(created.body.data.orderId, payment.id);
  const pdf = (await api('GET', `/api/invoices/${payment.id}?token=${body.data.token}`)).body.toString('latin1');
  assert.ok(pdf.includes('GSTIN: 27ABCDE1234F1Z5'));
  assert.ok(pdf.includes('GST \\(18%, included\\)'), 'PDF escapes the parentheses');
});

test('authorised payments are captured by the backend before they count', async () => {
  const created = await order();
  const payment = pay(created.body.data.orderId, { status: 'authorized' });
  assert.equal((await verify(created.body.data.orderId, payment.id)).status, 200);
  assert.equal(payments.get(payment.id).status, 'captured');
});

test('a pending payment is reported as processing, not failed, and confirms later', async () => {
  const created = await order();
  const payment = pay(created.body.data.orderId, { status: 'created' });
  const res = await verify(created.body.data.orderId, payment.id);
  assert.equal(res.status, 202);
  assert.equal(res.body.data.state, 'processing');
  assert.equal((await status(payment.id, res.body.data.token)).body.data.state, 'processing');
  payment.status = 'captured';
  assert.equal((await status(payment.id, res.body.data.token)).body.data.state, 'confirmed');
});

test('forged signatures and cross-order replays are refused', async () => {
  const a = await order();
  const payment = pay(a.body.data.orderId);
  assert.equal((await verify(a.body.data.orderId, payment.id, 'f'.repeat(64))).status, 400);
  const b = await order({ ...participant, phone: '9898989898' });
  assert.equal((await verify(b.body.data.orderId, payment.id, sign(b.body.data.orderId, payment.id))).status, 400);
});

test('an incorrect amount or another program\'s order never confirms', async () => {
  const created = await order();
  const under = pay(created.body.data.orderId, { amount: 100 });
  assert.equal((await verify(created.body.data.orderId, under.id)).status, 402);
  // An order from another bootcamp on the same Razorpay account (e.g. Production Deployment).
  orders.set('order_otherprog1', { id: 'order_otherprog1', amount: 99900, currency: 'INR', status: 'paid', notes: { phone: '9812345678', name: 'X' } });
  const foreign = pay('order_otherprog1', { amount: 99900 });
  assert.equal((await verify('order_otherprog1', foreign.id)).status, 402);
  assert.equal(sheet.size, 0);
});

test('failed payment: no confirmation, and a retry reuses the registration ID with a new order', async () => {
  const first = await order();
  const failed = pay(first.body.data.orderId, { status: 'failed' });
  assert.equal((await verify(first.body.data.orderId, failed.id)).status, 402);
  const retry = await order();
  assert.equal(retry.status, 201);
  assert.notEqual(retry.body.data.orderId, first.body.data.orderId);
  assert.equal(retry.body.data.registrationId, first.body.data.registrationId);
});

test('a cancelled checkout reuses the open order with corrected details', async () => {
  const first = await order();
  const again = await order({ ...participant, name: 'Asha R Rao' });
  assert.equal(again.body.data.orderId, first.body.data.orderId);
  assert.equal(orders.get(first.body.data.orderId).notes.name, 'Asha R Rao');
});

test('duplicate protection: repeat verify is stable and a paid number cannot pay again', async () => {
  const created = await order();
  const payment = pay(created.body.data.orderId);
  const one = await verify(created.body.data.orderId, payment.id);
  const two = await verify(created.body.data.orderId, payment.id);
  assert.equal(one.body.data.token, two.body.data.token);
  assert.equal(sheet.size, 1);
  assert.equal((await order()).status, 409);
});

test('an in-flight payment blocks a second order for the same number', async () => {
  const created = await order();
  pay(created.body.data.orderId, { status: 'authorized' });
  orders.get(created.body.data.orderId).status = 'attempted';
  assert.equal((await order()).status, 409);
});

test('confirmation and invoice links need a valid token, and a refund revokes them', async () => {
  const created = await order();
  const payment = pay(created.body.data.orderId);
  const { body } = await verify(created.body.data.orderId, payment.id);
  assert.equal((await status(payment.id, 'a'.repeat(64))).status, 403);
  assert.equal((await api('GET', `/api/invoices/${payment.id}?token=bad`)).status, 403);
  payment.status = 'refunded';
  assert.equal((await status(payment.id, body.data.token)).body.data.state, 'refunded');
  assert.equal((await api('GET', `/api/invoices/${payment.id}?token=${body.data.token}`)).status, 402);
});

test('find my registration needs the matching phone number', async () => {
  const created = await order();
  const payment = pay(created.body.data.orderId);
  assert.equal((await api('POST', '/api/registrations/find', { paymentId: payment.id, phone: '9000000000' })).status, 404);
  const found = await api('POST', '/api/registrations/find', { paymentId: payment.id, phone: '+91 98123 45678' });
  assert.equal(found.status, 200);
  assert.equal((await status(payment.id, found.body.data.token)).body.data.state, 'confirmed');
});

test('a Razorpay network failure reports 502 without leaking details', async () => {
  razorpayDown = true;
  const res = await order();
  assert.equal(res.status, 502);
  assert.equal(JSON.stringify(res.body).includes('network down'), false);
});

test('test amounts only apply to test keys outside production', async () => {
  process.env.TEST_AMOUNT_PAISE = '100';
  assert.equal((await order()).body.data.amount, 100);
  orders.clear();
  process.env.NODE_ENV = 'production';
  assert.equal((await order()).body.data.amount, FEE);
  orders.clear();
  delete process.env.NODE_ENV;
  process.env.RAZORPAY_KEY_ID = 'rzp_live_key';
  globalThis.fetch = ((inner) => (url, init) => inner(url, { ...init, headers: { ...init.headers, Authorization: `Basic ${Buffer.from(`rzp_test_key:${SECRET}`).toString('base64')}` } }))(globalThis.fetch);
  assert.equal((await order()).body.data.amount, FEE);
});

test('an open order at an old price is not reused after the price changes', async () => {
  const first = await order();
  process.env.PROGRAM_FEE_PAISE = '199900';
  const second = await order();
  assert.notEqual(second.body.data.orderId, first.body.data.orderId);
  assert.equal(second.body.data.amount, 199900);
});

test('a sheet outage never fails the participant and the webhook retry fills the row', async () => {
  const created = await order();
  const payment = pay(created.body.data.orderId);
  sheetDown = true;
  assert.equal((await verify(created.body.data.orderId, payment.id)).status, 200);
  assert.equal((await webhook('payment.captured', payment.id)).status, 502, 'webhook fails so Razorpay retries');
  sheetDown = false;
  assert.equal((await webhook('payment.captured', payment.id)).status, 200);
  assert.equal(sheet.size, 1);
});

test('browser closed after paying: the webhook captures, confirms and records once', async () => {
  const created = await order();
  const payment = pay(created.body.data.orderId, { status: 'authorized' });
  await webhook('payment.authorized', payment.id);
  assert.equal(payments.get(payment.id).status, 'captured');
  await webhook('payment.captured', payment.id);
  await webhook('order.paid', payment.id);
  assert.equal(sheet.size, 1);
});

test('webhooks with a bad signature or an unrelated event change nothing', async () => {
  const created = await order();
  const payment = pay(created.body.data.orderId);
  assert.equal((await webhook('payment.captured', payment.id, 'wrong')).status, 400);
  assert.equal((await webhook('subscription.charged', payment.id)).body.message, 'Ignored.');
  assert.equal(sheet.size, 0);
});

test('registration closes on schedule', async () => {
  process.env.REGISTRATION_CLOSES_AT = new Date(Date.now() - 1000).toISOString();
  assert.equal((await order()).status, 409);
  process.env.REGISTRATION_CLOSES_AT = new Date(Date.now() + 60_000).toISOString();
  assert.equal((await order()).status, 201);
});

test('CORS answers only the configured frontend origin', async () => {
  const ok = await api('OPTIONS', '/api/payments/create-order', undefined, { origin: 'https://reels.test' });
  assert.equal(ok.headers.get('access-control-allow-origin'), 'https://reels.test');
  const bad = await api('GET', '/api/bootcamp', undefined, { origin: 'https://evil.test' });
  assert.equal(bad.headers.get('access-control-allow-origin'), null);
  assert.equal(bad.headers.get('x-content-type-options'), 'nosniff');
});

test('order creation is rate limited per client', async () => {
  let last;
  for (let i = 0; i < 21; i += 1) last = await api('POST', '/api/registrations', participant);
  assert.equal(last.status, 429);
});
