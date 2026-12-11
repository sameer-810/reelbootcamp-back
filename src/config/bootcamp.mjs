// Program configuration. Every business fact comes from the environment (or an admin override of it) and is `null` until someone
// with authority approves it. Unset facts are hidden on the website, and payment stays disabled until a
// valid fee is configured. Nothing here is copied from the Production Deployment bootcamp.

import { CURRENCY, MAX_AMOUNT_PAISE, MIN_AMOUNT_PAISE, PROGRAM_SLUG } from './constants.mjs';
import { override } from './settings.mjs';

export { CURRENCY, MAX_AMOUNT_PAISE, MIN_AMOUNT_PAISE, PROGRAM_SLUG } from './constants.mjs';

// An admin override (config/settings.mjs) wins over the environment; an override of "" means "not set".
const text = (name) => {
  const value = String(override(name) ?? process.env[name] ?? '').trim();
  return value || null;
};
const list = (name) => (text(name) ?? '').split('|').map((item) => item.trim()).filter(Boolean);
const paise = (name) => {
  const raw = text(name);
  if (raw === null || !/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return value >= MIN_AMOUNT_PAISE && value <= MAX_AMOUNT_PAISE ? value : null;
};
const percent = (name) => {
  const raw = text(name);
  const value = Number(raw);
  return raw !== null && Number.isFinite(value) && value >= 0 && value <= 50 ? value : 0;
};
const httpsUrl = (name) => {
  const value = text(name);
  return value && /^https:\/\/[^\s]+$/.test(value) ? value : null;
};

/** Fee before tax, the tax, and the payable total, all in integer paise. null when no fee is approved. */
export function pricing() {
  const feePaise = paise('PROGRAM_FEE_PAISE');
  if (feePaise === null) return null;
  const taxPercent = percent('TAX_PERCENT');
  const taxPaise = Math.round((feePaise * taxPercent) / 100);
  const originalPaise = paise('ORIGINAL_PRICE_PAISE');
  return {
    currency: CURRENCY,
    feePaise,
    taxPercent,
    taxLabel: text('TAX_LABEL') ?? (taxPercent ? 'GST' : null),
    taxPaise,
    totalPaise: feePaise + taxPaise,
    // A struck-through price is only shown when it is genuinely higher than the fee.
    originalPaise: originalPaise && originalPaise > feePaise ? originalPaise : null,
  };
}

/**
 * Test Mode only: TEST_AMOUNT_PAISE lets you run a real ₹1 checkout. It is ignored unless the
 * Razorpay key is a test key AND NODE_ENV is not production, so it can never undercharge a live payment.
 */
export function chargeablePaise() {
  const price = pricing();
  if (!price) return null;
  const testOverride = paise('TEST_AMOUNT_PAISE');
  const testMode = String(process.env.RAZORPAY_KEY_ID ?? '').startsWith('rzp_test_') && process.env.NODE_ENV !== 'production';
  return testMode && testOverride !== null ? testOverride : price.totalPaise;
}

export function registrationState(now = Date.now()) {
  const forced = text('REGISTRATION_STATUS'); // open | closed | upcoming | waitlist
  const closesAt = Date.parse(text('REGISTRATION_CLOSES_AT') ?? '');
  if (forced && ['closed', 'upcoming', 'waitlist'].includes(forced)) return forced;
  if (Number.isFinite(closesAt) && closesAt <= now) return 'closed';
  if (!pricing()) return 'upcoming';
  return 'open';
}

export function supportContact() {
  return {
    phone: text('SUPPORT_PHONE'),
    email: text('SUPPORT_EMAIL'),
    whatsapp: text('SUPPORT_WHATSAPP'), // digits with country code, e.g. 9198xxxxxxx
    hours: text('SUPPORT_HOURS'),
  };
}

export function business() {
  return {
    name: text('BUSINESS_NAME') ?? 'NF Skills',
    address: text('BUSINESS_ADDRESS'),
    gstin: text('BUSINESS_GSTIN'),
  };
}

/** Public facts, safe to send to any browser. Private values (group link, secrets) never appear here. */
export function publicBootcamp() {
  const price = pricing();
  const state = registrationState();
  return {
    program: PROGRAM_SLUG,
    name: text('PROGRAM_NAME') ?? '5-Day Viral Reel Creation Bootcamp',
    durationDays: 5,
    startDate: text('START_DATE'),
    sessionTimings: text('SESSION_TIMINGS'),
    totalHours: text('TOTAL_HOURS'),
    learningMode: text('LEARNING_MODE'),
    benefits: list('CONFIRMED_BENEFITS'),
    deliverables: list('CONFIRMED_DELIVERABLES'),
    pricing: price,
    registration: { status: state, closesAt: text('REGISTRATION_CLOSES_AT'), paymentsEnabled: state === 'open' && Boolean(price) },
    support: supportContact(),
    testMode: String(process.env.RAZORPAY_KEY_ID ?? '').startsWith('rzp_test_'),
  };
}

/** Shown only to a participant whose payment the server has verified. */
export function privateJoining() {
  return {
    instructions: text('JOINING_INSTRUCTIONS'),
    groupUrl: httpsUrl('WHATSAPP_GROUP_URL'),
  };
}
