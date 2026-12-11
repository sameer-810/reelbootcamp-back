import { createHmac, timingSafeEqual } from 'node:crypto';

export const hmac = (value, key) => createHmac('sha256', key).update(value).digest('hex');

export function sameText(a, b) {
  const left = Buffer.from(String(a ?? ''));
  const right = Buffer.from(String(b ?? ''));
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Key for links we hand to participants (invoice, confirmation). Separate from Razorpay's when set. */
export const linkSecret = () => process.env.SESSION_SECRET || process.env.RAZORPAY_KEY_SECRET;

export const accessToken = (paymentId) => hmac(`access:${paymentId}`, linkSecret());
