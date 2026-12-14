// HTTP routing on web-standard Request/Response, so the same handler runs on Node (src/server.mjs),
// Vercel (api/index.mjs) and in tests without any framework.
import { business, pricing, publicBootcamp, supportContact } from './config/bootcamp.mjs';
import { refreshSettings } from './config/settings.mjs';
import { adminRoute, isAdminPath } from './routes/admin.mjs';
import { SECURITY_HEADERS, corsHeaders, rateLimited } from './middleware/security.mjs';
import { invoicePdf } from './services/invoice-pdf.mjs';
import {
  createOrder, findRegistration, handleWebhook, invoiceRecord, registrationStatus, verifyPayment,
} from './services/payments.mjs';
import { parseRegistration } from './services/registration.mjs';
import { recordSheetAttempt } from './services/sheets.mjs';
import { HttpError, json, readJson } from './utils/http.mjs';

const paymentsConfigured = () => Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);
function requirePayments() {
  if (!paymentsConfigured()) throw new HttpError(503, 'Online payment is not available right now. Please contact support.');
}

async function route(req, url, ip) {
  const { pathname } = url;
  await refreshSettings(); // admin-edited program settings (cached, at most one read per 30 s)
  if (isAdminPath(pathname)) return adminRoute(req, url, ip);
  const key = `${req.method} ${pathname}`;
  const write = req.method === 'POST' && pathname !== '/api/payments/webhook';
  if (rateLimited(ip, write ? 'write' : 'read')) throw new HttpError(429, 'Too many requests. Please wait a few minutes and try again.');

  if (key === 'GET /api/health') return json(200, 'OK', { status: 'ok', payments: paymentsConfigured(), time: new Date().toISOString() });
  if (key === 'GET /api/bootcamp') return json(200, 'Bootcamp details.', publicBootcamp(), null, { 'Cache-Control': 'public, max-age=60' });

  // Validation only: lets the form show server-side errors before checkout opens. Nothing is stored.
  if (key === 'POST /api/registrations') {
    const reg = parseRegistration(await readJson(req));
    return json(200, 'Details look good.', { name: reg.name, email: reg.email, phone: reg.phone });
  }

  if (key === 'POST /api/payments/create-order') {
    const reg = parseRegistration(await readJson(req));
    const submittedAt = new Date().toISOString();
    let order;
    try {
      requirePayments();
      order = await createOrder(reg);
    } finally {
      await recordSheetAttempt(reg, submittedAt, order?.id);
    }
    return json(201, 'Order created.', {
      keyId: process.env.RAZORPAY_KEY_ID,
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      registrationId: order.notes?.registrationId,
      prefill: { name: reg.name, email: reg.email, contact: `+91${reg.phone}` },
    });
  }
  if (key === 'POST /api/payments/verify') {
    requirePayments();
    const result = await verifyPayment(await readJson(req));
    return json(result.state === 'confirmed' ? 200 : 202, result.state === 'confirmed' ? 'Payment verified.' : 'Payment is processing.', result);
  }
  if (key === 'POST /api/payments/webhook') {
    requirePayments();
    const outcome = await handleWebhook(await req.text(), req.headers.get('x-razorpay-signature'), req.headers.get('x-razorpay-event-id'));
    return json(200, { processed: 'Processed.', duplicate: 'Already processed.' }[outcome] ?? 'Ignored.');
  }
  if (key === 'GET /api/registrations/status') {
    requirePayments();
    const data = await registrationStatus({ paymentId: url.searchParams.get('payment_id'), token: url.searchParams.get('token') });
    return json(200, 'Registration status.', data);
  }
  if (key === 'POST /api/registrations/find') {
    requirePayments();
    return json(200, 'Registration found.', await findRegistration(await readJson(req)));
  }
  const invoice = req.method === 'GET' && pathname.match(/^\/api\/invoices\/(pay_[A-Za-z0-9]{6,32})$/);
  if (invoice) {
    requirePayments();
    const record = await invoiceRecord({ paymentId: invoice[1], token: url.searchParams.get('token') });
    const pdf = invoicePdf(record, { business: business(), gstPercent: pricing()?.taxPercent ?? 0, support: supportContact() });
    return new Response(pdf, {
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="NF-Skills-Invoice-${record.invoiceNo.replaceAll('/', '-')}.pdf"`,
        'Cache-Control': 'private, no-store',
      },
    });
  }
  throw new HttpError(404, 'Not found.');
}

export async function handle(req, { ip = 'unknown' } = {}) {
  const { pathname } = new URL(req.url);
  // The admin area is same-origin only: never send CORS headers for it, even to the public site.
  const cors = isAdminPath(pathname) ? {} : corsHeaders(req);
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...cors, ...SECURITY_HEADERS } });
  let res;
  try {
    res = await route(req, new URL(req.url), ip);
  } catch (error) {
    if (error instanceof HttpError) res = json(error.status, error.message, null, error.errors);
    else {
      console.error('API error:', error.message);
      res = json(502, 'The service is temporarily unavailable. Please try again shortly.');
    }
  }
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries({ ...SECURITY_HEADERS, ...cors })) {
    // A page may bring its own, stricter-but-usable CSP (the admin dashboard); APIs keep "default-src none".
    if (k === 'Content-Security-Policy' && headers.has(k)) continue;
    headers.set(k, v);
  }
  return new Response(res.body, { status: res.status, headers });
}
