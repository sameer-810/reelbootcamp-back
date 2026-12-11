// Payment flow, adapted from the base repo's lib/payments.mjs.
//
// Razorpay is the system of record: the participant's registration travels on the Razorpay order (notes),
// so nothing is lost if this server, the database or Google Sheets is down. Every confirmation, invoice and
// joining link is derived from a payment that Razorpay itself reports as captured, for the exact order
// amount, on an order created by THIS program. The database (services/ledger.mjs) is only a read model for
// the admin dashboard; it never replaces this gate, and its failures never block a payment.
import {
  CURRENCY, MIN_AMOUNT_PAISE, PROGRAM_SLUG, business, chargeablePaise, privateJoining, publicBootcamp, registrationState, supportContact,
} from '../config/bootcamp.mjs';
import { accessToken, hmac, sameText } from '../utils/crypto.mjs';
import { HttpError } from '../utils/http.mjs';
import { ORDER_ID, PAYMENT_ID, fetchPayment, razorpay } from './razorpay.mjs';
import { recordConfirmed, recordOrder, recordPaymentState, recordRefunds, recordWebhook, webhookSeen } from './ledger.mjs';
import { addToSheet } from './sheets.mjs';

const MAX_ORDERS_PER_PHONE = 20;
const TIME_ZONE = 'Asia/Kolkata';
const keySecret = () => process.env.RAZORPAY_KEY_SECRET;

export const registrationIdFor = (phone) => `NFR-${hmac(`registration:${PROGRAM_SLUG}:${phone}`, keySecret()).slice(0, 8).toUpperCase()}`;

function orderNotes(reg) {
  // Razorpay notes: at most 15 string values of 256 characters each.
  return {
    program: PROGRAM_SLUG,
    registrationId: registrationIdFor(reg.phone),
    name: reg.name,
    email: reg.email,
    phone: reg.phone,
    occupation: reg.occupation ?? '',
    experience: reg.experience ?? '',
    reason: reg.reason ?? '',
    marketing: reg.marketing ? 'yes' : 'no',
    termsAcceptedAt: new Date().toISOString(),
  };
}

// Razorpay needs a unique receipt per order and a new order after a failed attempt, so each phone walks
// reel-<hash>-0, -1, ... until it reaches a paid, reusable or unused slot. This is what prevents duplicate
// enrolments and duplicate charges without a database.
export async function createOrder(reg) {
  const order = await openOrder(reg);
  await recordOrder(order);
  return order;
}

async function openOrder(reg) {
  if (registrationState() !== 'open') throw new HttpError(409, 'Registration is not open right now.');
  const amount = chargeablePaise();
  if (amount === null) throw new HttpError(503, 'Registration is not open yet. The program fee has not been published.');
  const phoneKey = hmac(`phone:${reg.phone}`, keySecret()).slice(0, 16);
  const notes = orderNotes(reg);

  for (let attempt = 0; attempt < MAX_ORDERS_PER_PHONE; attempt += 1) {
    const receipt = `reel-${phoneKey}-${attempt}`;
    const { items } = await razorpay(`/orders?receipt=${receipt}`);
    const order = items.find((item) => item.receipt === receipt);
    if (!order) {
      try {
        return await razorpay('/orders', { method: 'POST', body: { amount, currency: CURRENCY, receipt, notes } });
      } catch (error) {
        if (error.razorpayStatus === 400) throw new HttpError(409, 'A payment for this number just started. Please wait a moment and try again.');
        throw error;
      }
    }
    if (order.status === 'paid') {
      throw new HttpError(409, 'This mobile number is already registered. Use "Find my registration" with your Razorpay payment ID.');
    }
    // A cancelled checkout: reuse the open order (same price) with the corrected details.
    if (order.status === 'created' && order.amount === amount) {
      return razorpay(`/orders/${order.id}`, { method: 'PATCH', body: { notes } });
    }
    const { items: payments } = await razorpay(`/orders/${order.id}/payments`);
    if (payments.some((payment) => ['authorized', 'captured'].includes(payment.status))) {
      throw new HttpError(409, 'A payment for this number is already being processed. Please wait a few minutes before trying again.');
    }
  }
  throw new HttpError(429, 'Too many payment attempts for this number. Please contact support.');
}

const formatDate = (date, options) => date.toLocaleString('en-IN', { timeZone: TIME_ZONE, ...options });

/** The single gate for every confirmation, invoice and joining link. */
async function loadVerifiedPayment(payment) {
  if (!ORDER_ID.test(String(payment.order_id))) throw new HttpError(402, 'This payment has not been completed.');
  const order = await razorpay(`/orders/${payment.order_id}`);
  const genuine = payment.status === 'captured' && payment.amount === order.amount && payment.currency === CURRENCY
    && order.currency === CURRENCY && order.amount >= MIN_AMOUNT_PAISE && order.notes?.program === PROGRAM_SLUG && order.notes?.phone;
  if (!genuine) throw new HttpError(402, 'This payment has not been completed.');
  const paidAt = new Date(payment.created_at * 1000);
  const n = order.notes;
  return {
    paymentId: payment.id,
    orderId: order.id,
    amountPaise: payment.amount,
    method: payment.method ?? null,
    // Razorpay IDs start with a time prefix, so the random tail is the unique part.
    invoiceNo: `NF/REEL/${formatDate(paidAt, { year: 'numeric' })}/${payment.id.slice(-6).toUpperCase()}`,
    invoiceDate: paidAt.toLocaleDateString('en-GB', { timeZone: TIME_ZONE, day: 'numeric', month: 'short', year: 'numeric' }),
    paymentDate: formatDate(paidAt, { dateStyle: 'long', timeStyle: 'short' }),
    orderCreatedAt: order.created_at ? formatDate(new Date(order.created_at * 1000), { dateStyle: 'medium', timeStyle: 'short' }) : '',
    programName: publicBootcamp().name,
    participant: {
      registrationId: n.registrationId || registrationIdFor(n.phone),
      name: n.name, email: n.email, phone: n.phone,
      occupation: n.occupation || null, experience: n.experience || null, reason: n.reason || null, marketing: n.marketing === 'yes',
    },
  };
}

async function syncSheet(record) {
  // A sheet failure must never cost a participant their confirmation; the Razorpay webhook retries it.
  await addToSheet(record).catch((error) => console.error('Sheet update failed for', record.paymentId, error.message));
}

/** Try to capture an authorised payment for the exact order amount, then re-read it. Safe to repeat. */
async function captureIfAuthorized(payment) {
  if (payment.status !== 'authorized' || !ORDER_ID.test(String(payment.order_id))) return payment;
  const order = await razorpay(`/orders/${payment.order_id}`);
  if (payment.amount !== order.amount || order.notes?.program !== PROGRAM_SLUG) return payment;
  await razorpay(`/payments/${payment.id}/capture`, { method: 'POST', body: { amount: payment.amount, currency: CURRENCY } })
    .catch((error) => console.warn('Capture skipped, re-reading payment:', error.message));
  return fetchPayment(payment.id);
}

export async function verifyPayment({ orderId, paymentId, signature }) {
  if (!ORDER_ID.test(String(orderId)) || !PAYMENT_ID.test(String(paymentId))
    || !sameText(hmac(`${orderId}|${paymentId}`, keySecret()), signature)) {
    throw new HttpError(400, 'Payment verification failed.');
  }
  let payment = await fetchPayment(paymentId);
  if (payment.order_id !== orderId) throw new HttpError(400, 'Payment verification failed.');
  payment = await captureIfAuthorized(payment);
  if (['created', 'authorized'].includes(payment.status)) {
    // The bank has not finished yet. This is NOT a failure: the confirmation page keeps checking, and the
    // webhook completes the registration if the participant closes the page.
    await recordPaymentState(payment, await razorpay(`/orders/${orderId}`).catch(() => null));
    return { state: 'processing', paymentId, token: accessToken(paymentId) };
  }
  const record = await loadVerifiedPayment(payment);
  await Promise.all([syncSheet(record), recordConfirmed(record, payment)]);
  return { state: 'confirmed', paymentId, token: accessToken(paymentId), registrationId: record.participant.registrationId };
}

function checkToken(paymentId, token) {
  if (!PAYMENT_ID.test(String(paymentId)) || !sameText(accessToken(paymentId), token)) throw new HttpError(403, 'This link is not valid.');
}

/** Confirmation details for the success page. Requires the access token issued after verification. */
export async function registrationStatus({ paymentId, token }) {
  checkToken(paymentId, token);
  const payment = await fetchPayment(paymentId);
  if (['created', 'authorized'].includes(payment.status)) return { state: 'processing' };
  if (payment.status === 'failed') return { state: 'failed' };
  if (payment.status === 'refunded') return { state: 'refunded' };
  const record = await loadVerifiedPayment(payment);
  const facts = publicBootcamp();
  return {
    state: 'confirmed',
    participantName: record.participant.name,
    registrationId: record.participant.registrationId,
    programName: record.programName,
    amountPaise: record.amountPaise,
    paymentId: record.paymentId,
    orderId: record.orderId,
    paymentDate: record.paymentDate,
    invoiceNo: record.invoiceNo,
    startDate: facts.startDate,
    sessionTimings: facts.sessionTimings,
    learningMode: facts.learningMode,
    joining: privateJoining(),
    support: supportContact(),
  };
}

export async function invoiceRecord({ paymentId, token }) {
  checkToken(paymentId, token);
  return loadVerifiedPayment(await fetchPayment(paymentId));
}

/** "Find my registration": the payment ID plus the phone number it was paid with. */
export async function findRegistration({ paymentId, phone }) {
  const notFound = new HttpError(404, 'No completed registration matches those details.');
  const payment = await fetchPayment(paymentId).catch(() => { throw notFound; });
  const record = await loadVerifiedPayment(payment).catch(() => { throw notFound; });
  const digits = String(phone ?? '').replace(/\D/g, '').slice(-10);
  if (!sameText(digits, record.participant.phone)) throw notFound;
  return { paymentId: record.paymentId, token: accessToken(record.paymentId) };
}

/** Our own order for a payment, or null for orders that belong to another program or account. */
async function ownOrder(payment) {
  if (!ORDER_ID.test(String(payment.order_id))) return null;
  const order = await razorpay(`/orders/${payment.order_id}`);
  return order.notes?.program === PROGRAM_SLUG ? order : null;
}

const refundsFor = (paymentId) => razorpay(`/payments/${paymentId}/refunds`).then((r) => r.items ?? []).catch(() => []);

/**
 * Brings the database in line with what Razorpay reports for one payment. Used by the webhook and by the
 * admin "reconcile" action. It can capture an authorised payment for the exact order amount (as checkout
 * would) but it can never turn an unpaid payment into a confirmed one.
 */
export async function reconcilePayment(paymentId, { syncToSheet = true } = {}) {
  let payment = await fetchPayment(paymentId);
  const order = await ownOrder(payment);
  if (!order) throw new HttpError(404, 'This payment does not belong to the reel bootcamp.');
  payment = await captureIfAuthorized(payment);
  let record = null;
  if (payment.status === 'captured' || payment.status === 'refunded') {
    // A refunded payment was once captured; keep its participant details and invoice in the ledger.
    record = await loadVerifiedPayment({ ...payment, status: 'captured' }).catch((error) => {
      if (error instanceof HttpError) return null;
      throw error;
    });
  }
  if (record) {
    await recordConfirmed(record, payment);
    if (payment.status === 'captured' && syncToSheet) await addToSheet(record); // throws, so a webhook is retried
  } else {
    await recordPaymentState(payment, order);
  }
  if (payment.amount_refunded > 0 || payment.status === 'refunded') await recordRefunds(payment, await refundsFor(payment.id));
  const state = payment.status === 'captured' && record ? 'confirmed'
    : payment.status === 'refunded' ? 'refunded'
      : payment.status === 'failed' ? 'failed'
        : ['created', 'authorized'].includes(payment.status) ? 'processing' : 'unverified';
  return {
    state, paymentId: payment.id, orderId: payment.order_id, razorpayStatus: payment.status,
    amountPaise: payment.amount, refundedPaise: payment.amount_refunded ?? 0, registrationId: order.notes?.registrationId ?? null,
  };
}

/** Admin: re-checks every order still waiting for payment. Bounded so one call stays fast. */
export async function reconcileOpenOrders(openOrderIds, limit = 25) {
  const results = [];
  for (const orderId of openOrderIds.slice(0, limit)) {
    const { items = [] } = await razorpay(`/orders/${orderId}/payments`).catch(() => ({ items: [] }));
    for (const p of items) results.push(await reconcilePayment(p.id).catch((error) => ({ paymentId: p.id, state: 'error', error: error.message })));
    if (!items.length) results.push({ orderId, state: 'no_payment' });
  }
  return results;
}

/** Admin invoice access: the same verification gate, without a participant token. */
export const verifiedRecord = async (paymentId) => loadVerifiedPayment(await fetchPayment(paymentId));

const PAYMENT_EVENTS = ['payment.captured', 'payment.authorized', 'order.paid', 'payment.failed'];
const REFUND_EVENTS = ['refund.created', 'refund.processed', 'refund.failed'];

// Razorpay retries a failed webhook for 24 hours. That covers sheet outages, delayed bank confirmations and
// participants who close the page after paying. Every step is idempotent, so duplicate events are harmless;
// events already processed (by Razorpay event ID) are skipped.
export async function handleWebhook(rawBody, signature, eventId = null) {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret || !sameText(hmac(rawBody, secret), signature ?? '')) throw new HttpError(400, 'Invalid webhook signature.');
  let event;
  try {
    event = JSON.parse(rawBody);
  } catch {
    throw new HttpError(400, 'Invalid webhook body.');
  }
  if (![...PAYMENT_EVENTS, ...REFUND_EVENTS].includes(event.event)) return 'ignored';
  if (await webhookSeen(eventId)) return 'duplicate';
  // Never trust the event body beyond the ID: everything is re-read from Razorpay.
  const paymentId = event.payload?.payment?.entity?.id ?? event.payload?.refund?.entity?.payment_id;
  let outcome;
  try {
    const result = await reconcilePayment(paymentId, { syncToSheet: PAYMENT_EVENTS.includes(event.event) });
    outcome = result.state === 'unverified' ? 'ignored' : 'processed';
  } catch (error) {
    if (error instanceof HttpError) outcome = 'ignored'; // not ours, or not a real payment
    else throw error; // e.g. sheet down: Razorpay retries
  }
  await recordWebhook(eventId, event.event, outcome);
  return outcome;
}

export const invoiceBusiness = business;
