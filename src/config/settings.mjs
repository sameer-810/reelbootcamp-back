// Admin-editable program settings. Each one overrides the environment variable of the same name;
// removing an override falls back to the environment again. Values are kept in the same string format as
// the environment (lists joined with "|"), so config/bootcamp.mjs reads both the same way.
//
// Secrets (Razorpay keys, the WhatsApp group link, sheet credentials) are deliberately NOT editable here.
import { MAX_AMOUNT_PAISE, MIN_AMOUNT_PAISE, PROGRAM_SLUG } from './constants.mjs';
import { store } from '../store/index.mjs';

const REFRESH_MS = 30_000;
let overrides = {};
let loadedAt = 0;

/** Synchronous read used by config/bootcamp.mjs. undefined = no override. */
export const override = (name) => overrides[name];
export const currentOverrides = () => ({ ...overrides });

/** Reload overrides from the database at most every 30 s (other instances may have changed them). */
export async function refreshSettings({ force = false } = {}) {
  if (!force && Date.now() - loadedAt < REFRESH_MS) return;
  loadedAt = Date.now();
  try {
    const s = await store();
    if (!s) return;
    const doc = await s.get('bootcamps', PROGRAM_SLUG);
    overrides = doc?.overrides ?? {};
  } catch (error) {
    // Keep the last known settings: a database blip must not change prices or close registration.
    console.error('Settings refresh failed:', error.message);
  }
}

export function resetSettings() {
  overrides = {};
  loadedAt = 0;
}

const clean = (v) => String(v).replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim();
const shortText = (max) => (v) => {
  const s = clean(v);
  if (s.length > max) throw new Error(`Keep this under ${max} characters.`);
  return s;
};
const paise = (v) => {
  const s = clean(v);
  if (s === '') return '';
  if (!/^\d+$/.test(s)) throw new Error('Enter a whole number of paise (₹1 = 100 paise).');
  const n = Number(s);
  if (n < MIN_AMOUNT_PAISE || n > MAX_AMOUNT_PAISE) throw new Error(`Must be between ${MIN_AMOUNT_PAISE} and ${MAX_AMOUNT_PAISE} paise.`);
  return String(n);
};
const items = (v) => {
  const arr = Array.isArray(v) ? v : String(v).split('|');
  const out = arr.map((x) => clean(x).replaceAll('|', '/')).filter(Boolean);
  if (out.length > 20) throw new Error('At most 20 items.');
  if (out.some((x) => x.length > 160)) throw new Error('Each item must be under 160 characters.');
  return out.join('|');
};

/** Editable fields: environment name -> { label, parse }. Parsers throw a readable message on bad input. */
export const EDITABLE = {
  PROGRAM_NAME: { label: 'Bootcamp name', parse: (v) => { const s = shortText(120)(v); if (s.length < 3) throw new Error('Enter the bootcamp name.'); return s; } },
  START_DATE: { label: 'Start date', parse: (v) => {
    const s = clean(v);
    if (s && (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(`${s}T00:00:00Z`)))) throw new Error('Use the format YYYY-MM-DD.');
    return s;
  } },
  SESSION_TIMINGS: { label: 'Session timings', parse: shortText(120) },
  TOTAL_HOURS: { label: 'Total learning hours', parse: shortText(40) },
  LEARNING_MODE: { label: 'Learning mode', parse: shortText(60) },
  PROGRAM_FEE_PAISE: { label: 'Program fee (paise, before tax)', parse: paise },
  ORIGINAL_PRICE_PAISE: { label: 'Price before approved discount (paise)', parse: paise },
  CONFIRMED_BENEFITS: { label: 'Confirmed benefits', parse: items },
  CONFIRMED_DELIVERABLES: { label: 'Confirmed deliverables', parse: items },
  REGISTRATION_STATUS: { label: 'Registration availability', parse: (v) => {
    const s = clean(v).toLowerCase();
    if (!['', 'open', 'closed', 'upcoming', 'waitlist'].includes(s)) throw new Error('Choose automatic, closed, upcoming or waitlist.');
    return s === 'open' ? '' : s; // "open" means automatic: open when a fee is set and the close time has not passed
  } },
  REGISTRATION_CLOSES_AT: { label: 'Registration closes at', parse: (v) => {
    const s = clean(v);
    if (s && Number.isNaN(Date.parse(s))) throw new Error('Use a date and time such as 2027-01-10T23:59:00+05:30.');
    return s;
  } },
  SUPPORT_PHONE: { label: 'Support phone', parse: (v) => { const s = clean(v); if (s && !/^\+?[\d\s-]{8,20}$/.test(s)) throw new Error('Enter a phone number.'); return s; } },
  SUPPORT_EMAIL: { label: 'Support email', parse: (v) => { const s = clean(v).toLowerCase(); if (s && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s)) throw new Error('Enter an email address.'); return s; } },
  SUPPORT_WHATSAPP: { label: 'Support WhatsApp (digits with country code)', parse: (v) => { const s = clean(v).replace(/[\s+-]/g, ''); if (s && !/^\d{10,15}$/.test(s)) throw new Error('Digits only, with country code, e.g. 919800000000.'); return s; } },
  SUPPORT_HOURS: { label: 'Support hours', parse: shortText(80) },
  JOINING_INSTRUCTIONS: { label: 'Joining instructions (shown after payment)', parse: shortText(1000) },
};

/**
 * Validates a patch ({ NAME: value | null }) and returns { next, changes }. null removes the override.
 * Throws { errors } keyed by field when anything is invalid, so nothing is half-applied.
 */
export function applyPatch(patch, base = overrides) {
  const errors = {};
  const next = { ...base };
  const changes = [];
  for (const [name, value] of Object.entries(patch ?? {})) {
    const field = EDITABLE[name];
    if (!field) { errors[name] = 'This setting cannot be changed here.'; continue; }
    try {
      const parsed = value === null ? undefined : field.parse(value);
      if (parsed === base[name]) continue;
      changes.push({ field: name, from: base[name] ?? null, to: parsed ?? null });
      if (parsed === undefined) delete next[name];
      else next[name] = parsed;
    } catch (error) {
      errors[name] = error.message;
    }
  }
  const fee = Number(next.PROGRAM_FEE_PAISE ?? process.env.PROGRAM_FEE_PAISE ?? 0);
  const before = Number(next.ORIGINAL_PRICE_PAISE ?? 0);
  if (before && fee && before <= fee && !errors.ORIGINAL_PRICE_PAISE) errors.ORIGINAL_PRICE_PAISE = 'The price before discount must be higher than the fee.';
  return { next, changes, errors };
}

/** Used after a successful save so this instance sees the change immediately. */
export function setOverrides(next) {
  overrides = { ...next };
  loadedAt = Date.now();
}
