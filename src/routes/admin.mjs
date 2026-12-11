// /api/admin/* and the /admin dashboard page. Same origin only: CORS is never granted on these paths.
import { readFile } from 'node:fs/promises';
import { business, pricing, supportContact } from '../config/bootcamp.mjs';
import { rateLimited } from '../middleware/security.mjs';
import { invoicePdf } from '../services/invoice-pdf.mjs';
import { fetchPayment, PAYMENT_ID } from '../services/razorpay.mjs';
import {
  audit, auditLogs, bootcampSettings, dashboard, exportRegistrations, listPayments, listRegistrations, openOrderIds,
  paymentDetail, updateBootcamp,
} from '../services/admin.mjs';
import { assertSameOrigin, authenticate, login, logout, sessionCookie } from '../services/auth.mjs';
import { reconcileOpenOrders, reconcilePayment, verifiedRecord } from '../services/payments.mjs';
import { HttpError, json, readJson } from '../utils/http.mjs';

const ADMIN_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; "
  + "font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const STATIC = {
  '/admin': ['index.html', 'text/html; charset=utf-8'],
  '/admin/': ['index.html', 'text/html; charset=utf-8'],
  '/admin/admin.css': ['admin.css', 'text/css; charset=utf-8'],
  '/admin/admin.js': ['admin.js', 'text/javascript; charset=utf-8'],
};
const paymentsConfigured = () => Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);
const needRazorpay = () => {
  if (!paymentsConfigured()) throw new HttpError(503, 'Razorpay keys are not configured on the server.');
};

export const isAdminPath = (pathname) => pathname === '/admin' || pathname.startsWith('/admin/') || pathname.startsWith('/api/admin/');

async function staticFile(pathname) {
  const entry = STATIC[pathname];
  if (!entry) return null;
  const body = await readFile(new URL(`../../admin/${entry[0]}`, import.meta.url));
  return new Response(body, {
    headers: { 'Content-Type': entry[1], 'Cache-Control': 'no-cache', 'Content-Security-Policy': ADMIN_CSP, 'X-Robots-Tag': 'noindex, nofollow' },
  });
}

export async function adminRoute(req, url, ip) {
  const { pathname } = url;
  if (req.method === 'GET' && STATIC[pathname]) return staticFile(pathname);
  if (!pathname.startsWith('/api/admin/')) throw new HttpError(404, 'Not found.');
  const key = `${req.method} ${pathname}`;

  if (key === 'POST /api/admin/login') {
    assertSameOrigin(req);
    if (rateLimited(ip, 'login')) throw new HttpError(429, 'Too many sign-in attempts. Please wait 15 minutes.');
    const body = await readJson(req);
    try {
      const { token, csrf, admin } = await login(body);
      await audit({ actor: admin.email, action: 'admin.login', ip });
      return json(200, 'Signed in.', { admin, csrf }, null, { 'Set-Cookie': sessionCookie(req, token) });
    } catch (error) {
      if (error instanceof HttpError && [401, 423].includes(error.status)) {
        await audit({ actor: String(body?.email ?? '').slice(0, 120).toLowerCase() || null, action: 'admin.login_failed', ip, details: { status: error.status } });
      }
      throw error;
    }
  }
  if (key === 'POST /api/admin/logout') {
    const { admin } = await authenticate(req).catch(() => ({ admin: null }));
    assertSameOrigin(req);
    await logout(req);
    if (admin) await audit({ actor: admin.email, action: 'admin.logout', ip });
    return json(200, 'Signed out.', null, null, { 'Set-Cookie': sessionCookie(req, '', 0) });
  }

  if (rateLimited(ip, 'admin')) throw new HttpError(429, 'Too many requests. Please slow down.');

  if (key === 'GET /api/admin/session') {
    const { admin, session } = await authenticate(req);
    return json(200, 'Session.', { admin, csrf: session.csrf, expiresAt: session.expiresAt });
  }
  if (key === 'GET /api/admin/dashboard') {
    await authenticate(req);
    return json(200, 'Dashboard.', await dashboard());
  }
  if (key === 'GET /api/admin/registrations') {
    await authenticate(req);
    return json(200, 'Registrations.', await listRegistrations(url.searchParams));
  }
  if (key === 'GET /api/admin/registrations/export') {
    const { admin } = await authenticate(req, { role: 'admin' });
    const { csv, count } = await exportRegistrations(url.searchParams);
    await audit({ actor: admin.email, action: 'registrations.export', ip, details: { count, status: url.searchParams.get('status') || 'all', q: url.searchParams.get('q') || '' } });
    const stamp = new Date().toISOString().slice(0, 10);
    return new Response(csv, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="nf-reel-registrations-${stamp}.csv"`,
        'Cache-Control': 'private, no-store',
      },
    });
  }
  if (key === 'GET /api/admin/payments') {
    await authenticate(req);
    return json(200, 'Payments.', await listPayments(url.searchParams));
  }
  if (key === 'POST /api/admin/payments/reconcile-open') {
    const { admin } = await authenticate(req, { role: 'admin' });
    needRazorpay();
    const results = await reconcileOpenOrders(await openOrderIds());
    await audit({ actor: admin.email, action: 'payments.reconcile_open', ip, details: { checked: results.length } });
    return json(200, 'Open orders re-checked with Razorpay.', { results });
  }

  const detail = pathname.match(/^\/api\/admin\/payments\/(pay_[A-Za-z0-9]{6,32})$/);
  if (detail && req.method === 'GET') {
    await authenticate(req);
    const stored = await paymentDetail(detail[1]);
    let live = null;
    if (paymentsConfigured()) {
      const p = await fetchPayment(detail[1]).catch(() => null);
      if (p) {
        live = {
          status: p.status, amountPaise: p.amount, refundedPaise: p.amount_refunded ?? 0, method: p.method ?? null,
          bank: p.bank ?? null, wallet: p.wallet ?? null, feePaise: p.fee ?? null, taxPaise: p.tax ?? null,
          captured: Boolean(p.captured), errorReason: p.error_description ?? null, createdAt: p.created_at ? new Date(p.created_at * 1000).toISOString() : null,
        };
      }
    }
    if (!stored && !live) throw new HttpError(404, 'Payment not found.');
    return json(200, 'Payment.', { ...stored, live });
  }
  const reconcile = pathname.match(/^\/api\/admin\/payments\/([^/]+)\/reconcile$/);
  if (reconcile && req.method === 'POST') {
    const { admin } = await authenticate(req, { role: 'admin' });
    needRazorpay();
    if (!PAYMENT_ID.test(reconcile[1])) throw new HttpError(422, 'Enter a Razorpay payment ID (pay_...).');
    const result = await reconcilePayment(reconcile[1]);
    await audit({ actor: admin.email, action: 'payment.reconcile', target: reconcile[1], ip, details: { state: result.state, razorpayStatus: result.razorpayStatus } });
    return json(200, 'Reconciled with Razorpay.', result);
  }
  const invoice = pathname.match(/^\/api\/admin\/invoices\/(pay_[A-Za-z0-9]{6,32})$/);
  if (invoice && req.method === 'GET') {
    const { admin } = await authenticate(req);
    needRazorpay();
    const record = await verifiedRecord(invoice[1]);
    await audit({ actor: admin.email, action: 'invoice.download', target: invoice[1], ip });
    const pdf = invoicePdf(record, { business: business(), gstPercent: pricing()?.taxPercent ?? 0, support: supportContact() });
    return new Response(pdf, {
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `inline; filename="NF-Skills-Invoice-${record.invoiceNo.replaceAll('/', '-')}.pdf"`,
        'Cache-Control': 'private, no-store',
      },
    });
  }

  if (key === 'GET /api/admin/bootcamp') {
    await authenticate(req);
    return json(200, 'Bootcamp settings.', await bootcampSettings());
  }
  if (key === 'PATCH /api/admin/bootcamp') {
    const { admin } = await authenticate(req, { role: 'admin' });
    const result = await updateBootcamp(await readJson(req), admin.email, ip);
    return json(200, result.changes.length ? 'Settings saved.' : 'Nothing changed.', { ...result, settings: await bootcampSettings() });
  }
  if (key === 'GET /api/admin/audit-logs') {
    await authenticate(req, { role: 'admin' });
    return json(200, 'Audit log.', await auditLogs(url.searchParams));
  }
  throw new HttpError(404, 'Not found.');
}
