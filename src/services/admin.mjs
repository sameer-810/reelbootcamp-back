// Admin read model and actions. Everything that changes data is audit-logged with who, what and when.
import { randomUUID } from 'node:crypto';
import { PROGRAM_SLUG, publicBootcamp } from '../config/bootcamp.mjs';
import { EDITABLE, applyPatch, currentOverrides, refreshSettings, setOverrides } from '../config/settings.mjs';
import { requireStore } from '../store/index.mjs';
import { HttpError } from '../utils/http.mjs';

export const REGISTRATION_STATUSES = ['pending', 'payment_failed', 'confirmed', 'refunded'];
export const PAYMENT_STATUSES = ['created', 'authorized', 'captured', 'failed', 'refunded'];
const PENDING_ORDER = ['created', 'attempted'];

export async function audit({ actor, action, target = null, ip = null, details = null }) {
  try {
    const s = await requireStore();
    await s.insert('audit_logs', { _id: randomUUID(), at: new Date().toISOString(), actor, action, target, ip, details });
  } catch (error) {
    console.error('Audit log write failed:', action, error.message);
  }
}

export async function dashboard() {
  const s = await requireStore();
  const collected = { status: { $in: ['captured', 'refunded'] } };
  const [
    totalRegistrations, confirmed, pendingPayments, failedAttempts, successfulPayments, refundedPayments,
    grossPaise, refundedPaise, recent,
  ] = await Promise.all([
    s.count('registrations'),
    s.count('registrations', { status: 'confirmed' }),
    s.count('payment_orders', { status: { $in: PENDING_ORDER } }),
    s.count('transactions', { status: 'failed' }),
    s.count('transactions', { status: 'captured' }),
    s.count('transactions', { status: 'refunded' }),
    s.sum('transactions', collected, 'amountPaise'),
    s.sum('transactions', collected, 'refundedPaise'),
    s.find('registrations', { sort: { updatedAt: -1 }, limit: 8 }),
  ]);
  return {
    metrics: {
      totalRegistrations, confirmed, pendingPayments, failedAttempts, successfulPayments, refundedPayments,
      grossPaise, refundedPaise,
      // Net of refunds, before Razorpay's fees and taxes (those are shown per payment).
      netPaise: grossPaise - refundedPaise,
    },
    recent: recent.map(publicRegistration),
    storage: s.kind,
    program: publicBootcamp(),
  };
}

const page = (q) => {
  const p = Math.max(1, Math.min(10_000, Number.parseInt(q.get('page'), 10) || 1));
  const size = Math.max(1, Math.min(100, Number.parseInt(q.get('pageSize'), 10) || 25));
  return { skip: (p - 1) * size, limit: size, page: p, pageSize: size };
};
const query = (q) => String(q.get('q') ?? '').trim().slice(0, 80);

function publicRegistration(r) {
  return {
    registrationId: r._id, name: r.name, email: r.email, phone: r.phone, status: r.status,
    occupation: r.occupation, experience: r.experience, reason: r.reason, marketing: r.marketing,
    paymentId: r.paymentId ?? null, orderId: r.orderId ?? r.lastOrderId ?? null, amountPaise: r.amountPaise ?? null,
    invoiceNo: r.invoiceNo ?? null, confirmedAt: r.confirmedAt ?? null, createdAt: r.createdAt, updatedAt: r.updatedAt,
  };
}

const REG_SEARCH = ['_id', 'name', 'email', 'phone', 'paymentId', 'invoiceNo'];
const regWhere = (q) => {
  const status = q.get('status');
  if (status && !REGISTRATION_STATUSES.includes(status)) throw new HttpError(422, 'Unknown status filter.');
  return status ? { status } : {};
};

export async function listRegistrations(q) {
  const s = await requireStore();
  const where = regWhere(q);
  const search = { q: query(q), fields: REG_SEARCH };
  const { skip, limit, page: p, pageSize } = page(q);
  const [items, total] = await Promise.all([
    s.find('registrations', { where, search, sort: { updatedAt: -1 }, skip, limit }),
    s.count('registrations', where, search),
  ]);
  return { items: items.map(publicRegistration), total, page: p, pageSize };
}

export async function listPayments(q) {
  const s = await requireStore();
  const status = q.get('status');
  if (status && !PAYMENT_STATUSES.includes(status)) throw new HttpError(422, 'Unknown status filter.');
  const where = status ? { status } : {};
  const search = { q: query(q), fields: ['_id', 'orderId', 'registrationId', 'name', 'email', 'phone', 'invoiceNo'] };
  const { skip, limit, page: p, pageSize } = page(q);
  const [items, total] = await Promise.all([
    s.find('transactions', { where, search, sort: { createdAt: -1 }, skip, limit }),
    s.count('transactions', where, search),
  ]);
  return {
    items: items.map(({ _id, ...t }) => ({ paymentId: _id, ...t })),
    total, page: p, pageSize,
  };
}

export async function paymentDetail(paymentId) {
  const s = await requireStore();
  const tx = await s.get('transactions', paymentId);
  if (!tx) return null;
  const [refunds, order] = await Promise.all([
    s.find('refunds', { where: { paymentId }, sort: { createdAt: -1 }, limit: 50 }),
    tx.orderId ? s.get('payment_orders', tx.orderId) : null,
  ]);
  return { payment: { paymentId: tx._id, ...tx, _id: undefined }, order, refunds };
}

export async function openOrderIds() {
  const s = await requireStore();
  const rows = await s.find('payment_orders', { where: { status: { $in: PENDING_ORDER } }, sort: { createdAt: -1 }, limit: 200 });
  return rows.map((r) => r._id);
}

// CSV with protection against formula injection when the file is opened in Excel or Sheets.
const cell = (v) => {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
};

export async function exportRegistrations(q) {
  const s = await requireStore();
  const where = regWhere(q);
  const search = { q: query(q), fields: REG_SEARCH };
  const rows = await s.find('registrations', { where, search, sort: { createdAt: 1 }, limit: 20_000 });
  const head = ['Registration ID', 'Status', 'Full Name', 'Email', 'Mobile Number', 'Occupation', 'Experience', 'Reason for Joining',
    'Marketing Consent', 'Amount (INR)', 'Razorpay Payment ID', 'Razorpay Order ID', 'Invoice Number', 'Confirmed At', 'First Seen', 'Last Updated'];
  const lines = rows.map((r) => [
    r._id, r.status, r.name, r.email, r.phone, r.occupation, r.experience, r.reason, r.marketing ? 'yes' : 'no',
    r.amountPaise ? (r.amountPaise / 100).toFixed(2) : '', r.paymentId, r.orderId ?? r.lastOrderId, r.invoiceNo,
    r.confirmedAt, r.createdAt, r.updatedAt,
  ].map(cell).join(','));
  return { csv: `﻿${[head.map(cell).join(','), ...lines].join('\r\n')}\r\n`, count: rows.length };
}

export async function bootcampSettings() {
  await refreshSettings({ force: true });
  const overrides = currentOverrides();
  return {
    fields: Object.entries(EDITABLE).map(([name, f]) => ({
      name, label: f.label,
      value: overrides[name] ?? process.env[name] ?? '',
      source: name in overrides ? 'admin' : (process.env[name] ? 'environment' : 'unset'),
    })),
    effective: publicBootcamp(),
  };
}

export async function updateBootcamp(patch, actor, ip) {
  const s = await requireStore();
  await refreshSettings({ force: true });
  const { next, changes, errors } = applyPatch(patch, currentOverrides());
  if (Object.keys(errors).length) throw new HttpError(422, 'Please fix the highlighted settings.', errors);
  if (!changes.length) return { changes };
  await s.upsert('bootcamps', PROGRAM_SLUG, { overrides: next, updatedAt: new Date().toISOString(), updatedBy: actor }, { createdAt: new Date().toISOString() });
  setOverrides(next);
  await audit({ actor, action: 'bootcamp.update', target: PROGRAM_SLUG, ip, details: { changes } });
  return { changes };
}

export async function auditLogs(q) {
  const s = await requireStore();
  const { skip, limit, page: p, pageSize } = page(q);
  const [items, total] = await Promise.all([
    s.find('audit_logs', { sort: { at: -1 }, skip, limit }),
    s.count('audit_logs'),
  ]);
  return { items: items.map(({ _id, ...a }) => ({ id: _id, ...a })), total, page: p, pageSize };
}
