// Admin authentication.
//  - Passwords: scrypt (N=2^15, r=8, p=1) with a random 16-byte salt; compared in constant time.
//  - Sessions: a random 32-byte token in an HttpOnly, SameSite=Strict cookie. Only its SHA-256 hash is
//    stored, so a database leak does not leak live sessions. Sessions end after 8 hours or on logout.
//  - CSRF: every state-changing admin request must carry the session's CSRF token in X-CSRF-Token and come
//    from the same origin (the admin UI is served by this backend, never by the public site).
//  - Brute force: 5 failed passwords lock an account for 15 minutes; login is also rate limited per IP.
//  - No self-registration: admins are created with `npm run admin:create` on a trusted machine.
import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { requireStore } from '../store/index.mjs';
import { HttpError } from '../utils/http.mjs';

const scrypt = promisify(scryptCb);
const N = 32768; const R = 8; const P = 1; const KEYLEN = 64;
const SCRYPT_OPTS = { N, r: R, p: P, maxmem: 64 * 1024 * 1024 };
export const SESSION_MS = 8 * 60 * 60 * 1000;
const LOCK_AFTER = 5;
const LOCK_MS = 15 * 60 * 1000;
export const COOKIE = 'nf_admin';
export const ROLES = ['admin', 'viewer']; // viewer: read-only, no exports, settings or reconciliation
export const MIN_PASSWORD = 12;

const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const now = () => new Date();

export async function hashPassword(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) throw new Error(`Passwords need at least ${MIN_PASSWORD} characters.`);
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, KEYLEN, SCRYPT_OPTS);
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export async function verifyPassword(password, stored) {
  const [alg, n, r, p, salt, hash] = String(stored).split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const actual = await scrypt(String(password), Buffer.from(salt, 'base64'), expected.length, { N: Number(n), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024 });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// Spent on unknown emails too, so response time does not reveal which admin accounts exist.
let dummyHash;
const dummy = async () => (dummyHash ??= await hashPassword(randomBytes(18).toString('base64')));

export const normalEmail = (e) => String(e ?? '').trim().toLowerCase();

/** Creates or resets an admin. Only reachable from scripts/create-admin.mjs, never over HTTP. */
export async function upsertAdmin({ email, name, role = 'admin', password }) {
  const s = await requireStore();
  const id = normalEmail(email);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(id)) throw new Error('Enter a valid email address.');
  if (!ROLES.includes(role)) throw new Error(`Role must be one of: ${ROLES.join(', ')}.`);
  const passwordHash = await hashPassword(password);
  const at = now().toISOString();
  await s.upsert('admins', id, { name: name || id, role, passwordHash, failedLogins: 0, lockedUntil: null, updatedAt: at }, { createdAt: at, active: true });
  // A password reset signs the admin out everywhere.
  await s.remove('admin_sessions', { adminId: id });
  return { email: id, role };
}

export async function login({ email, password }) {
  const s = await requireStore();
  const id = normalEmail(email);
  const admin = id ? await s.get('admins', id) : null;
  const fail = new HttpError(401, 'Email or password is incorrect.');
  if (!admin || admin.active === false) {
    await verifyPassword(String(password ?? ''), await dummy());
    throw fail;
  }
  if (admin.lockedUntil && Date.parse(admin.lockedUntil) > Date.now()) {
    throw new HttpError(423, 'Too many failed attempts. This account is locked for 15 minutes.');
  }
  if (!(await verifyPassword(String(password ?? ''), admin.passwordHash))) {
    const failed = (admin.failedLogins ?? 0) + 1;
    await s.upsert('admins', id, {
      failedLogins: failed >= LOCK_AFTER ? 0 : failed,
      lockedUntil: failed >= LOCK_AFTER ? new Date(Date.now() + LOCK_MS).toISOString() : null,
    });
    throw fail;
  }
  const token = randomBytes(32).toString('base64url');
  const csrf = randomBytes(24).toString('base64url');
  const created = now();
  await s.insert('admin_sessions', {
    _id: sha256(token), adminId: id, csrf, createdAt: created.toISOString(), expiresAt: new Date(created.getTime() + SESSION_MS),
  });
  await s.upsert('admins', id, { failedLogins: 0, lockedUntil: null, lastLoginAt: created.toISOString() });
  return { token, csrf, admin: { email: id, name: admin.name, role: admin.role } };
}

export function readCookie(req, name = COOKIE) {
  for (const part of (req.headers.get('cookie') ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}

/** Same-origin check for state-changing admin requests (in addition to SameSite=Strict and the CSRF token). */
// Cross-site request check. Browsers set Sec-Fetch-Site themselves (page scripts cannot change it),
// so it is the primary signal. Older browsers fall back to comparing the Origin host with the Host
// header; the scheme is ignored because behind a TLS-terminating proxy (Render) the server itself
// is reached over plain http. Non-browser clients send neither header and are not a CSRF vector.
function sameOrigin(req) {
  const site = req.headers.get('sec-fetch-site');
  if (site) return site === 'same-origin' || site === 'none';
  const origin = req.headers.get('origin');
  if (!origin) return true;
  try {
    return new URL(origin).host === new URL(req.url).host;
  } catch {
    return false;
  }
}

export function assertSameOrigin(req) {
  if (!sameOrigin(req)) throw new HttpError(403, 'Cross-site request blocked.');
}

/** Returns { admin, session } or throws 401/403. Write requests also need a valid CSRF token. */
export async function authenticate(req, { role } = {}) {
  const s = await requireStore();
  const token = readCookie(req);
  if (!token || !/^[A-Za-z0-9_-]{40,60}$/.test(token)) throw new HttpError(401, 'Please sign in.');
  const session = await s.get('admin_sessions', sha256(token));
  if (!session || new Date(session.expiresAt).getTime() <= Date.now()) throw new HttpError(401, 'Your session has ended. Please sign in again.');
  const admin = await s.get('admins', session.adminId);
  if (!admin || admin.active === false) throw new HttpError(401, 'Please sign in.');
  if (!['GET', 'HEAD'].includes(req.method)) {
    assertSameOrigin(req);
    const sent = req.headers.get('x-csrf-token') ?? '';
    const ok = sent.length === session.csrf.length && timingSafeEqual(Buffer.from(sent), Buffer.from(session.csrf));
    if (!ok) throw new HttpError(403, 'Security check failed. Reload the page and try again.');
  }
  if (role === 'admin' && admin.role !== 'admin') throw new HttpError(403, 'Your account can view but not change this.');
  return { admin: { email: session.adminId, name: admin.name, role: admin.role }, session };
}

export async function logout(req) {
  const token = readCookie(req);
  if (!token) return;
  const s = await requireStore();
  await s.remove('admin_sessions', { _id: sha256(token) });
}

/** Secure is dropped only for plain-http localhost development, where browsers would refuse the cookie. */
export function sessionCookie(req, token, maxAgeMs = SESSION_MS) {
  const { protocol, hostname } = new URL(req.url);
  const local = protocol === 'http:' && ['localhost', '127.0.0.1'].includes(hostname);
  const secure = local ? '' : '; Secure';
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(maxAgeMs / 1000)}${secure}`;
}
