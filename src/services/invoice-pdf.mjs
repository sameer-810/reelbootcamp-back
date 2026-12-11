// Invoice PDF for the Reel Creation Bootcamp. Reuses the base repo's dependency-free PDF writer, but the
// design is drawn as vectors instead of a baked JPEG background, so it carries no Production Deployment text
// and needs no image tooling to update. Helvetica (standard 14 font, nothing embedded) covers Latin-1 only,
// which is why registration fields are validated to Latin text.
//
// Business details (address, GSTIN) print only when configured. No tax line is printed without a GSTIN.

const W = 595.28;
const H = 841.89;
const M = 48;
const C = {
  ink: '0.078 0.078 0.078',
  slate: '0.341 0.325 0.306',
  line: '0.847 0.824 0.784',
  porcelain: '0.957 0.941 0.910',
  obsidian: '0.035 0.035 0.043',
  white: '1 1 1',
  vermilion: '0.957 0.365 0.208',
  champagne: '0.780 0.671 0.514',
};

// Approximate Helvetica advance widths (per 1000 em) for right alignment.
const WIDTH = { digit: 556, space: 278, narrow: 278, upper: 667, lower: 540 };
function textWidth(value, size, bold = false) {
  let units = 0;
  for (const ch of String(value)) {
    if (/\d/.test(ch)) units += WIDTH.digit;
    else if (ch === ' ') units += WIDTH.space;
    else if (/[.,:;'|!il1/()-]/.test(ch)) units += WIDTH.narrow;
    else if (/[A-Z]/.test(ch)) units += WIDTH.upper;
    else units += WIDTH.lower;
  }
  return (units / 1000) * size * (bold ? 1.06 : 1);
}

const esc = (value) => String(value).replace(/[\\()]/g, '\\$&').replace(/[^\x20-\x7E\xA0-\xFF]/g, '?');
const money = (paise) => `INR ${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function text(x, y, value, { size = 10, font = 'F1', color = C.ink, align = 'left' } = {}) {
  const width = align === 'right' ? textWidth(value, size, font === 'F2') : 0;
  return `${color} rg BT /${font} ${size} Tf ${(x - width).toFixed(2)} ${(H - y).toFixed(2)} Td (${esc(value)}) Tj ET`;
}
const rect = (x, y, w, h, color) => `${color} rg ${x.toFixed(2)} ${(H - y - h).toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re f`;
const hline = (x1, x2, y, color = C.line, width = 0.8) => `${color} RG ${width} w ${x1} ${(H - y).toFixed(2)} m ${x2} ${(H - y).toFixed(2)} l S`;

export function invoicePdf(record, { business, gstPercent = 0, support = {} }) {
  const ops = [];
  const p = record.participant;

  // Header band
  ops.push(rect(0, 0, W, 132, C.obsidian));
  ops.push(rect(M, 46, 28, 3, C.vermilion));
  ops.push(text(M, 76, business.name || 'NF Skills', { size: 22, font: 'F2', color: C.white }));
  ops.push(text(M, 98, '5-Day Viral Reel Creation Bootcamp', { size: 10, font: 'F3', color: C.champagne }));
  ops.push(text(W - M, 76, 'INVOICE', { size: 24, font: 'F2', color: C.white, align: 'right' }));
  ops.push(text(W - M, 98, 'Course enrolment', { size: 10, color: C.champagne, align: 'right' }));

  // Meta grid
  const meta = [
    ['Invoice No.', record.invoiceNo],
    ['Invoice Date', record.invoiceDate],
    ['Registration ID', p.registrationId],
    ['Payment ID', record.paymentId],
    ['Order ID', record.orderId],
    ['Status', 'PAID'],
  ];
  meta.forEach(([label, value], i) => {
    const col = i % 3;
    const row = Math.floor(i / 3);
    const x = M + col * ((W - 2 * M) / 3);
    const y = 170 + row * 44;
    ops.push(text(x, y, label.toUpperCase(), { size: 7.5, font: 'F2', color: C.slate }));
    ops.push(text(x, y + 16, value, { size: value.length > 22 ? 8.5 : 10.5, font: 'F2', color: label === 'Status' ? C.vermilion : C.ink }));
  });
  ops.push(hline(M, W - M, 258));

  // Parties
  ops.push(text(M, 286, 'BILLED TO', { size: 7.5, font: 'F2', color: C.slate }));
  ops.push(text(M, 304, p.name, { size: 12, font: 'F2' }));
  ops.push(text(M, 320, p.email, { size: 9.5, color: C.slate }));
  ops.push(text(M, 334, `+91 ${p.phone.slice(0, 5)} ${p.phone.slice(5)}`, { size: 9.5, color: C.slate }));
  const bx = W / 2 + 10;
  ops.push(text(bx, 286, 'BILLED BY', { size: 7.5, font: 'F2', color: C.slate }));
  ops.push(text(bx, 304, business.name || 'NF Skills', { size: 12, font: 'F2' }));
  let by = 320;
  for (const line of String(business.address ?? '').split('|').map((l) => l.trim()).filter(Boolean).slice(0, 3)) {
    ops.push(text(bx, by, line, { size: 9.5, color: C.slate }));
    by += 14;
  }
  if (business.gstin) ops.push(text(bx, by, `GSTIN: ${business.gstin}`, { size: 9.5, color: C.slate }));

  // Line items
  const top = 380;
  ops.push(rect(M, top, W - 2 * M, 26, C.porcelain));
  ops.push(text(M + 12, top + 17, 'DESCRIPTION', { size: 7.5, font: 'F2', color: C.slate }));
  ops.push(text(W - M - 12, top + 17, 'AMOUNT', { size: 7.5, font: 'F2', color: C.slate, align: 'right' }));
  const taxed = Boolean(business.gstin) && gstPercent > 0;
  const base = taxed ? Math.round(record.amountPaise / (1 + gstPercent / 100)) : record.amountPaise;
  const tax = record.amountPaise - base;
  ops.push(text(M + 12, top + 50, record.programName, { size: 11, font: 'F2' }));
  ops.push(text(M + 12, top + 66, 'Live bootcamp enrolment  |  5 days', { size: 9, color: C.slate }));
  ops.push(text(W - M - 12, top + 50, money(base), { size: 11, font: 'F2', align: 'right' }));
  ops.push(hline(M, W - M, top + 86));

  let ty = top + 112;
  const totalRow = (label, value, opts = {}) => {
    ops.push(text(W / 2 + 40, ty, label, { size: 9.5, color: C.slate, ...opts }));
    ops.push(text(W - M - 12, ty, value, { size: 10, font: 'F2', align: 'right', ...opts }));
    ty += 22;
  };
  totalRow('Subtotal', money(base));
  if (taxed) totalRow(`GST (${gstPercent}%, included)`, money(tax));
  ops.push(rect(W / 2 + 28, ty - 6, W / 2 - 28 - M, 34, C.obsidian));
  ops.push(text(W / 2 + 40, ty + 15, 'Total paid', { size: 10, font: 'F2', color: C.white }));
  ops.push(text(W - M - 12, ty + 15, money(record.amountPaise), { size: 13, font: 'F2', color: C.white, align: 'right' }));

  ops.push(text(M, top + 112, `Paid online via Razorpay on ${record.paymentDate}.`, { size: 9, color: C.slate }));
  if (record.method) ops.push(text(M, top + 126, `Payment method: ${record.method}`, { size: 9, color: C.slate }));

  // Footer
  const fy = H - 120;
  ops.push(hline(M, W - M, fy));
  ops.push(text(M, fy + 22, 'This invoice is computer-generated and does not require a signature.', { size: 8.5, color: C.slate }));
  const contact = [support.phone && `Phone ${support.phone}`, support.email && `Email ${support.email}`].filter(Boolean).join('   |   ');
  if (contact) ops.push(text(M, fy + 38, `Questions? ${contact}`, { size: 8.5, color: C.slate }));
  ops.push(rect(M, H - 40, 28, 3, C.vermilion));
  ops.push(text(W - M, H - 34, 'Thank you for creating with NF Skills.', { size: 9, font: 'F3', color: C.ink, align: 'right' }));

  return writePdf(ops.join('\n'));
}

// Minimal one-page PDF writer (from the base repo's imagePdf, without the image object).
function writePdf(stream) {
  const parts = [];
  const offsets = [];
  let length = 0;
  const write = (chunk) => {
    const bytes = Buffer.from(chunk, 'latin1');
    parts.push(bytes);
    length += bytes.length;
  };
  const object = (body) => {
    offsets.push(length);
    write(`${offsets.length} 0 obj\n${body}\nendobj\n`);
  };
  write('%PDF-1.4\n');
  object('<< /Type /Catalog /Pages 2 0 R >>');
  object('<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  object(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Contents 7 0 R /Resources << /Font << /F1 4 0 R /F2 5 0 R /F3 6 0 R >> >> >>`);
  object('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  object('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  object('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Oblique /Encoding /WinAnsiEncoding >>');
  object(`<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`);
  const xrefAt = length;
  const entries = offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  write(`xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n${entries}`);
  write(`trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`);
  return Buffer.concat(parts);
}
