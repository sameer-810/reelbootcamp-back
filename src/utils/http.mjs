export class HttpError extends Error {
  constructor(status, message, errors = null) {
    super(message);
    this.status = status;
    this.errors = errors;
  }
}

/** Every JSON answer has the same shape: { success, message, data, errors }. */
export const json = (status, message, data = null, errors = null, headers = {}) =>
  Response.json({ success: status < 400, message, data, errors }, { status, headers: { 'Cache-Control': 'no-store', ...headers } });

const MAX_BODY_BYTES = 16 * 1024;

export async function readJson(req) {
  const body = await req.text().catch(() => '');
  if (body.length > MAX_BODY_BYTES) throw new HttpError(413, 'Request is too large.');
  try {
    const value = JSON.parse(body);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    // fall through
  }
  throw new HttpError(400, 'Invalid request.');
}
