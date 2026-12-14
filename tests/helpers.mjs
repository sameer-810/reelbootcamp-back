// Shared test fakes: Razorpay and the Google Sheet replaced at the fetch boundary, plus request helpers.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { handle } from '../src/app.mjs';
import { resetSettings } from '../src/config/settings.mjs';
import { resetRateLimits } from '../src/middleware/security.mjs';
import { resetStore } from '../src/store/index.mjs';

export const SECRET = 'test_secret_value';
export const WEBHOOK_SECRET = 'webhook_secret_value';
export const SHEET_URL = 'https://sheet.test/exec';
export const FEE = 149900;
export const ORIGIN = 'http://api.test';

export const participant = {
  name: 'Asha Rao', email: 'Asha@Example.com', phone: '9812345678',
  occupation: 'student', experience: 'beginner', reason: 'reel-creation',
  acceptTerms: true, acknowledgePrivacy: true, marketingConsent: false,
};

const reply = (status, body) => Response.json(body, { status });

/** Resets env, store and fakes. Returns the mutable fake state. */
export function setup(extraEnv = {}) {
  resetRateLimits(); resetStore(); resetSettings();
  for (const key of ['TEST_AMOUNT_PAISE', 'REGISTRATION_CLOSES_AT', 'REGISTRATION_STATUS', 'TAX_PERCENT', 'BUSINESS_GSTIN', 'NODE_ENV', 'ORIGINAL_PRICE_PAISE', 'START_DATE', 'MONGODB_URI']) delete process.env[key];
  Object.assign(process.env, {
    STORE: 'memory',
    RAZORPAY_KEY_ID: 'rzp_test_key', RAZORPAY_KEY_SECRET: SECRET, RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET,
    PROGRAM_FEE_PAISE: String(FEE), SHEET_WEBHOOK_URL: SHEET_URL, SHEET_WEBHOOK_SECRET: 'sheet_secret',
    WHATSAPP_GROUP_URL: 'https://chat.whatsapp.com/testinvite', FRONTEND_ORIGIN: 'https://reels.test',
    ...extraEnv,
  });
  const state = { orders: new Map(), payments: new Map(), refunds: new Map(), sheet: new Map(), sheetDown: false };
  globalThis.fetch = async (url, init = {}) => {
    if (url === SHEET_URL) {
      if (state.sheetDown) throw new Error('sheet offline');
      const { paymentId, row, attempt } = JSON.parse(init.body);
      if (attempt) return reply(200, { ok: true });
      if (!state.sheet.has(paymentId)) state.sheet.set(paymentId, row);
      return reply(200, { ok: true });
    }
    const { pathname, searchParams } = new URL(url);
    const path = pathname.replace('/v1', '');
    const body = init.body ? JSON.parse(init.body) : null;
    assert.equal(init.headers.Authorization, `Basic ${Buffer.from(`rzp_test_key:${SECRET}`).toString('base64')}`);
    if (path === '/orders' && init.method === 'POST') {
      if ([...state.orders.values()].some((o) => o.receipt === body.receipt)) return reply(400, { error: { description: 'duplicate receipt' } });
      const order = { id: `order_fake${state.orders.size}abc`, status: 'created', created_at: 1793000000, ...body };
      state.orders.set(order.id, order);
      return reply(200, order);
    }
    if (path === '/orders') return reply(200, { items: [...state.orders.values()].filter((o) => o.receipt === searchParams.get('receipt')) });
    const orderPayments = path.match(/^\/orders\/(.+)\/payments$/);
    if (orderPayments) return reply(200, { items: [...state.payments.values()].filter((p) => p.order_id === orderPayments[1]) });
    const orderMatch = path.match(/^\/orders\/(.+)$/);
    if (orderMatch) {
      const order = state.orders.get(orderMatch[1]);
      if (!order) return reply(400, { error: { description: 'no order' } });
      if (init.method === 'PATCH') order.notes = body.notes;
      return reply(200, order);
    }
    const refunds = path.match(/^\/payments\/(.+)\/refunds$/);
    if (refunds) return reply(200, { items: [...state.refunds.values()].filter((r) => r.payment_id === refunds[1]) });
    const capture = path.match(/^\/payments\/(.+)\/capture$/);
    if (capture) {
      const payment = state.payments.get(capture[1]);
      payment.status = 'captured';
      state.orders.get(payment.order_id).status = 'paid';
      return reply(200, payment);
    }
    const paymentMatch = path.match(/^\/payments\/(.+)$/);
    if (paymentMatch) {
      const payment = state.payments.get(paymentMatch[1]);
      return payment ? reply(200, payment) : reply(400, { error: { description: 'no payment' } });
    }
    throw new Error(`unexpected Razorpay call ${path}`);
  };
  return state;
}

export async function api(method, path, body, headers = {}) {
  const res = await handle(new Request(`${ORIGIN}${path}`, {
    method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  }), { ip: headers['x-test-ip'] ?? '10.0.0.1' });
  const type = res.headers.get('content-type') ?? '';
  return { status: res.status, headers: res.headers, body: type.includes('json') ? await res.json() : await res.text() };
}

export function pay(state, orderId, overrides = {}) {
  const id = `pay_fake${state.payments.size}abcdef`;
  const payment = { id, order_id: orderId, amount: state.orders.get(orderId)?.amount ?? FEE, currency: 'INR', status: 'captured', method: 'upi', created_at: 1793000000, amount_refunded: 0, ...overrides };
  state.payments.set(id, payment);
  const stored = state.orders.get(orderId);
  if (stored) stored.status = payment.status === 'captured' ? 'paid' : 'attempted';
  return payment;
}

export const sign = (orderId, paymentId) => createHmac('sha256', SECRET).update(`${orderId}|${paymentId}`).digest('hex');
export const verify = (orderId, paymentId) => api('POST', '/api/payments/verify', { orderId, paymentId, signature: sign(orderId, paymentId) });

export function webhook(event, entity, { eventId, secret = WEBHOOK_SECRET } = {}) {
  const payload = event.startsWith('refund.') ? { refund: { entity } } : { payment: { entity } };
  const raw = JSON.stringify({ event, payload });
  const headers = { 'x-razorpay-signature': createHmac('sha256', secret).update(raw).digest('hex') };
  if (eventId) headers['x-razorpay-event-id'] = eventId;
  return api('POST', '/api/payments/webhook', raw, headers);
}
