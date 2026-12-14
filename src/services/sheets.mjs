// Google Sheets copy of verified payments (adapted from the base repo). The Apps Script receiver in
// integrations/google-sheet.gs skips a payment ID it already has, so sending twice is safe. Razorpay stays
// the system of record: a sheet outage never blocks a participant, and the webhook retries the row.
const SHEET_TIMEOUT_MS = 4000;

export const SHEET_COLUMNS = [
  'Registration ID', 'Registration Date', 'Full Name', 'Email', 'Mobile Number', 'Occupation',
  'Content Creation Experience', 'Reason for Joining', 'Bootcamp Name', 'Payment Amount', 'Payment Status',
  'Razorpay Order ID', 'Razorpay Payment ID', 'Payment Date', 'Invoice Number', 'Registration Status', 'Marketing Consent',
];

export function addToSheet(record) {
  const p = record.participant;
  const row = [
    p.registrationId, record.orderCreatedAt, p.name, p.email, p.phone, p.occupation ?? '', p.experience ?? '',
    p.reason ?? '', record.programName, (record.amountPaise / 100).toFixed(2), 'CAPTURED', record.orderId,
    record.paymentId, record.paymentDate, record.invoiceNo, 'CONFIRMED', p.marketing ? 'yes' : 'no',
  ];
  return sendToSheet({ paymentId: record.paymentId, row });
}

export async function recordSheetAttempt(reg, submittedAt, orderId) {
  const attempt = [submittedAt, reg.name, reg.email, reg.phone, reg.occupation, reg.experience,
    reg.reason, reg.marketing ? 'yes' : 'no', orderId ?? '', orderId ? 'CHECKOUT READY' : 'CHECKOUT UNAVAILABLE'];
  try {
    await sendToSheet({ attempt });
  } catch (error) {
    console.error('Registration attempt sheet update failed:', error.message);
  }
}

async function sendToSheet(payload) {
  const { SHEET_WEBHOOK_URL: url, SHEET_WEBHOOK_SECRET: secret } = process.env;
  if (!url) return { skipped: true };
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    signal: AbortSignal.timeout(SHEET_TIMEOUT_MS),
    body: JSON.stringify({ secret, ...payload }),
  });
  const result = await res.json();
  if (!result.ok) throw new Error(`Sheet rejected the row: ${result.error}`);
  return result;
}
