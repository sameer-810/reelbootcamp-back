// Registration validation. The frontend validates the same rules for quick feedback, but only this
// result is trusted. Everything is normalised before it reaches Razorpay, the sheet or the invoice.
import { HttpError } from '../utils/http.mjs';

// Helvetica in the invoice PDF covers Latin-1 only, so printable fields are limited to it.
const LATIN_TEXT = /^[\x20-\x7EÀ-ÿ]+$/;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[A-Za-z]{2,24}$/;

export const OPTIONS = {
  occupation: ['student', 'working-professional', 'freelancer', 'content-creator', 'business-owner', 'other'],
  experience: ['beginner', 'some', 'intermediate', 'experienced'],
  reason: ['reel-creation', 'video-editing', 'social-content', 'promote-business', 'freelancing', 'ai-content', 'other'],
};

const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();

export function parseRegistration(input) {
  const errors = {};
  const reg = {
    name: clean(input.name),
    email: clean(input.email).toLowerCase(),
    phone: clean(input.phone).replace(/[\s()-]/g, '').replace(/^(\+?91|0)(?=\d{10}$)/, ''),
    occupation: clean(input.occupation) || null,
    experience: clean(input.experience) || null,
    reason: clean(input.reason) || null,
    marketing: input.marketingConsent === true,
  };

  if (reg.name.length < 2 || reg.name.length > 80) errors.name = 'Enter your full name (2-80 characters).';
  else if (!LATIN_TEXT.test(reg.name)) errors.name = 'Please use English letters so your name prints correctly on the invoice.';
  if (!EMAIL.test(reg.email)) errors.email = 'Enter a valid email address.';
  if (!/^[6-9]\d{9}$/.test(reg.phone)) errors.phone = 'Enter a valid 10-digit Indian mobile number.';
  for (const field of ['occupation', 'experience', 'reason']) {
    if (reg[field] !== null && !OPTIONS[field].includes(reg[field])) errors[field] = 'Choose one of the listed options.';
  }
  if (input.acceptTerms !== true) errors.acceptTerms = 'Please accept the terms and conditions to continue.';
  if (input.acknowledgePrivacy !== true) errors.acknowledgePrivacy = 'Please confirm you have read the privacy policy.';

  if (Object.keys(errors).length) throw new HttpError(422, 'Please correct the highlighted fields.', errors);
  return reg;
}
