// CORS, security headers and a small in-memory rate limiter.
// The limiter is per process: enough for a single Render instance. On serverless hosts each instance keeps
// its own counters, so put Vercel Firewall / Cloudflare rate limiting in front for production.

export function allowedOrigins() {
  return (process.env.FRONTEND_ORIGIN ?? '').split(',').map((o) => o.trim().replace(/\/$/, '')).filter(Boolean);
}

export function corsHeaders(req) {
  const origin = req.headers.get('origin');
  if (!origin || !allowedOrigins().includes(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
}

export const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'Cross-Origin-Resource-Policy': 'cross-origin',
};

const buckets = new Map();
const LIMITS = {
  write: { max: 20, windowMs: 10 * 60_000 },
  read: { max: 120, windowMs: 60_000 },
  login: { max: 10, windowMs: 15 * 60_000 }, // per IP, on top of the per-account lockout
  admin: { max: 300, windowMs: 60_000 },
};

export function rateLimited(ip, kind = 'read', now = Date.now()) {
  const { max, windowMs } = LIMITS[kind];
  const key = `${kind}:${ip}`;
  const bucket = buckets.get(key);
  if (!bucket || now - bucket.start > windowMs) {
    buckets.set(key, { start: now, count: 1 });
    if (buckets.size > 10_000) buckets.clear(); // memory guard
    return false;
  }
  bucket.count += 1;
  return bucket.count > max;
}

export const resetRateLimits = () => buckets.clear();
