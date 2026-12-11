// Google Apps Script receiver for the REEL CREATION BOOTCAMP sheet (a new sheet, never the Production
// Deployment one). Paste into the sheet: Extensions > Apps Script. Setup steps: backend/README.md.
// Replace the value below with SHEET_WEBHOOK_SECRET from backend/.env.
const SECRET = 'PASTE_SHEET_WEBHOOK_SECRET_HERE';
const HEADERS = [
  'Registration ID', 'Registration Date', 'Full Name', 'Email', 'Mobile Number', 'Occupation',
  'Content Creation Experience', 'Reason for Joining', 'Bootcamp Name', 'Payment Amount', 'Payment Status',
  'Razorpay Order ID', 'Razorpay Payment ID', 'Payment Date', 'Invoice Number', 'Registration Status', 'Marketing Consent',
];
const PAYMENT_ID_COLUMN = 13; // "Razorpay Payment ID": one row per payment, ever.

function reply(result) {
  return ContentService.createTextOutput(JSON.stringify(result)).setMimeType(ContentService.MimeType.JSON);
}

function doPost(event) {
  const lock = LockService.getScriptLock();
  try {
    const { secret, paymentId, row } = JSON.parse(event.postData.contents);
    if (secret !== SECRET) return reply({ ok: false, error: 'unauthorized' });
    if (!Array.isArray(row) || row.length !== HEADERS.length) return reply({ ok: false, error: 'bad row' });
    lock.waitLock(3000);
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
    if (sheet.getLastRow() === 0) sheet.appendRow(HEADERS);
    const ids = sheet.getRange(1, PAYMENT_ID_COLUMN, sheet.getLastRow()).getDisplayValues().flat();
    if (ids.includes(paymentId)) return reply({ ok: true, duplicate: true });
    // The leading apostrophe stores each value as text, so a name can never run as a formula.
    sheet.appendRow(row.map((value) => `'${value}`));
    return reply({ ok: true });
  } catch (error) {
    return reply({ ok: false, error: String(error) });
  } finally {
    lock.releaseLock();
  }
}
