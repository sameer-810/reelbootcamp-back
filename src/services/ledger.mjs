// Records the payment flow in the database for the admin dashboard.
//
// Rules:
//  - Writes are best-effort. A database failure is logged and never blocks or reverses a payment:
//    Razorpay is the system of record and "reconcile" rebuilds anything that was missed.
//  - Only data that came from Razorpay (re-fetched by the server) is written as a payment state.
//    Nothing here, and no admin action, can mark a payment as successful.
//  - Every key is a Razorpay ID or the registration ID, so repeating a write is harmless (idempotent).
import { store } from '../store/index.mjs';

const now = () => new Date().toISOString();

async function safely(label, fn) {
  try {
    const s = await store();
    if (s) await fn(s);
  } catch (error) {
    console.error(`Ledger ${label} failed:`, error.message);
  }
}

const participantFromNotes = (n = {}) => ({
  name: n.name ?? null, email: n.email ?? null, phone: n.phone ?? null,
  occupation: n.occupation || null, experience: n.experience || null, reason: n.reason || null,
  marketing: n.marketing === 'yes',
});

/** A checkout was opened: the registration exists but is not paid. */
export function recordOrder(order) {
  return safely('order', async (s) => {
    const at = now();
    const n = order.notes ?? {};
    await s.upsert('payment_orders', order.id, {
      registrationId: n.registrationId, receipt: order.receipt, amountPaise: order.amount, currency: order.currency,
      status: order.status ?? 'created', ...participantFromNotes(n), updatedAt: at,
    }, { createdAt: at });
    const existing = await s.get('registrations', n.registrationId);
    // A confirmed registration is never downgraded by a later checkout attempt.
    const status = existing?.status === 'confirmed' ? 'confirmed' : 'pending';
    await s.upsert('registrations', n.registrationId, {
      ...participantFromNotes(n), status, lastOrderId: order.id, updatedAt: at,
    }, { createdAt: at, attempts: 0 });
  });
}

/** A payment Razorpay reports as captured for the exact order amount (record from loadVerifiedPayment). */
export function recordConfirmed(record, payment) {
  return safely('confirmed', async (s) => {
    const at = now();
    const p = record.participant;
    await s.upsert('transactions', record.paymentId, {
      orderId: record.orderId, registrationId: p.registrationId, status: payment.status,
      amountPaise: record.amountPaise, refundedPaise: payment.amount_refunded ?? 0, method: record.method,
      name: p.name, email: p.email, phone: p.phone, invoiceNo: record.invoiceNo,
      paidAt: new Date(payment.created_at * 1000).toISOString(), feePaise: payment.fee ?? null, updatedAt: at,
    }, { createdAt: at });
    await s.upsert('payment_orders', record.orderId, { status: 'paid', paymentId: record.paymentId, updatedAt: at }, { createdAt: at, registrationId: p.registrationId, amountPaise: record.amountPaise });
    await s.upsert('registrations', p.registrationId, {
      name: p.name, email: p.email, phone: p.phone, occupation: p.occupation, experience: p.experience, reason: p.reason,
      marketing: p.marketing, status: payment.status === 'refunded' ? 'refunded' : 'confirmed',
      paymentId: record.paymentId, orderId: record.orderId, amountPaise: record.amountPaise,
      invoiceNo: record.invoiceNo, confirmedAt: new Date(payment.created_at * 1000).toISOString(), updatedAt: at,
    }, { createdAt: at, attempts: 0 });
    await s.insert('invoices', {
      _id: record.invoiceNo, paymentId: record.paymentId, registrationId: p.registrationId,
      amountPaise: record.amountPaise, issuedAt: at,
    });
  });
}

/** Any other payment state seen at Razorpay (failed, authorized, created, refunded without verification). */
export function recordPaymentState(payment, order) {
  return safely('payment state', async (s) => {
    const at = now();
    const n = order?.notes ?? {};
    await s.upsert('transactions', payment.id, {
      orderId: payment.order_id, registrationId: n.registrationId ?? null, status: payment.status,
      amountPaise: payment.amount, refundedPaise: payment.amount_refunded ?? 0, method: payment.method ?? null,
      name: n.name ?? null, email: payment.email ?? n.email ?? null, phone: n.phone ?? null,
      errorCode: payment.error_code ?? null, errorReason: payment.error_description ?? null, updatedAt: at,
    }, { createdAt: new Date((payment.created_at ?? Date.now() / 1000) * 1000).toISOString() });
    if (payment.order_id) {
      // After a failed payment the order is dead (a retry opens a new one); anything else is still in progress.
      const orderStatus = payment.status === 'failed' ? 'failed' : 'attempted';
      await s.upsert('payment_orders', payment.order_id, { status: orderStatus, updatedAt: at }, { createdAt: at, registrationId: n.registrationId ?? null, amountPaise: payment.amount });
    }
    if (payment.status === 'failed' && n.registrationId) {
      const reg = await s.get('registrations', n.registrationId);
      if (reg && reg.status !== 'confirmed') {
        await s.upsert('registrations', n.registrationId, { status: 'payment_failed', attempts: (reg.attempts ?? 0) + 1, updatedAt: at });
      }
    }
  });
}

/** Refunds as Razorpay lists them for a payment. A full refund marks the registration refunded. */
export function recordRefunds(payment, refunds = []) {
  return safely('refunds', async (s) => {
    const at = now();
    for (const r of refunds) {
      await s.upsert('refunds', r.id, {
        paymentId: payment.id, amountPaise: r.amount, status: r.status, speed: r.speed_processed ?? null,
        createdAt: new Date(r.created_at * 1000).toISOString(), updatedAt: at,
      });
    }
    const tx = await s.get('transactions', payment.id);
    if (tx) await s.upsert('transactions', payment.id, { status: payment.status, refundedPaise: payment.amount_refunded ?? 0, updatedAt: at });
    if (payment.status === 'refunded' && tx?.registrationId) {
      await s.upsert('registrations', tx.registrationId, { status: 'refunded', updatedAt: at });
    }
  });
}

/**
 * Webhook de-duplication. Returns true if this event was already fully processed (skip it).
 * Events are only marked processed after success, so a failed attempt is retried by Razorpay.
 */
export async function webhookSeen(eventId) {
  if (!eventId) return false;
  try {
    const s = await store();
    const doc = s && await s.get('webhook_events', eventId);
    return doc?.outcome === 'processed';
  } catch {
    return false;
  }
}

export function recordWebhook(eventId, event, outcome) {
  if (!eventId) return Promise.resolve();
  return safely('webhook', (s) => s.upsert('webhook_events', eventId, { event, outcome, updatedAt: now() }, { receivedAt: now() }));
}
