// Thin Razorpay REST client (adapted from the base repo's lib/payments.mjs). Uses global fetch, so tests
// replace Razorpay with an in-memory fake at this boundary.
import { HttpError } from '../utils/http.mjs';

const API = 'https://api.razorpay.com/v1';
const TIMEOUT_MS = 10_000;
export const PAYMENT_ID = /^pay_[A-Za-z0-9]{6,32}$/;
export const ORDER_ID = /^order_[A-Za-z0-9]{6,32}$/;

export async function razorpay(path, { method = 'GET', body } = {}) {
  const { RAZORPAY_KEY_ID: id, RAZORPAY_KEY_SECRET: secret } = process.env;
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`,
      'Content-Type': 'application/json',
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const data = await res.json();
  if (!res.ok) {
    const error = new Error(data.error?.description ?? `Razorpay responded ${res.status}`);
    error.razorpayStatus = res.status;
    throw error;
  }
  return data;
}

export async function fetchPayment(paymentId) {
  if (!PAYMENT_ID.test(String(paymentId))) throw new HttpError(404, 'Payment not found.');
  try {
    return await razorpay(`/payments/${paymentId}`);
  } catch (error) {
    if (error.razorpayStatus === 400 || error.razorpayStatus === 404) throw new HttpError(404, 'Payment not found.');
    throw error;
  }
}
