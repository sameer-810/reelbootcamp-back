// Persistence for the admin read model (registrations, payments, audit log, editable settings).
//
// Razorpay stays the system of record for money: nothing here can confirm a payment by itself.
// Backends, chosen once per process:
//   MONGODB_URI set              -> MongoDB (src/store/mongo.mjs; needs the `mongodb` package)
//   STORE=memory                 -> in-memory (tests)
//   otherwise, not production    -> JSON file at STORE_FILE (default backend/.data/store.json), single process
//   otherwise (production)       -> none: payments still work, admin features answer 503
//
// The query language is deliberately tiny so every backend implements it identically:
//   where:  { field: value | { $in: [...] } | { $gte: x } | { $lt: x } | { $ne: x } }  (dotted paths allowed)
//   search: { q, fields: [...] }  case-insensitive substring match on any of the fields
//   sort:   { field: 1 | -1 }
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HttpError } from '../utils/http.mjs';

export const COLLECTIONS = [
  'bootcamps', 'registrations', 'payment_orders', 'transactions', 'webhook_events',
  'invoices', 'refunds', 'admins', 'admin_sessions', 'audit_logs',
];

const get = (doc, path) => path.split('.').reduce((v, k) => (v == null ? undefined : v[k]), doc);
const clone = (v) => (v === undefined ? undefined : structuredClone(v));

export function matches(doc, where = {}) {
  return Object.entries(where).every(([path, cond]) => {
    const value = get(doc, path);
    if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date)) {
      if ('$in' in cond && !cond.$in.includes(value)) return false;
      if ('$ne' in cond && value === cond.$ne) return false;
      if ('$gte' in cond && !(value >= cond.$gte)) return false;
      if ('$lt' in cond && !(value < cond.$lt)) return false;
      return true;
    }
    return value === cond;
  });
}

const searchMatch = (doc, search) => {
  if (!search?.q) return true;
  const q = search.q.toLowerCase();
  return search.fields.some((f) => String(get(doc, f) ?? '').toLowerCase().includes(q));
};

/** In-memory store; the file store persists the same structure to disk after every write. */
class MemoryStore {
  kind = 'memory';
  constructor(data = {}, persist = null) {
    this.data = Object.fromEntries(COLLECTIONS.map((c) => [c, new Map(Object.entries(data[c] ?? {}))]));
    this.persist = persist;
    this.queue = Promise.resolve();
  }
  col(name) {
    if (!this.data[name]) throw new Error(`Unknown collection ${name}`);
    return this.data[name];
  }
  async write() {
    if (!this.persist) return;
    const snapshot = Object.fromEntries(COLLECTIONS.map((c) => [c, Object.fromEntries(this.data[c])]));
    this.queue = this.queue.then(() => this.persist(snapshot));
    await this.queue;
  }
  async ensureIndexes() {}
  /** Inserts only if _id is new. Returns false on a duplicate: the atomic "first one wins" primitive. */
  async insert(name, doc) {
    const col = this.col(name);
    if (col.has(doc._id)) return false;
    col.set(doc._id, clone(doc));
    await this.write();
    return true;
  }
  /** Sets fields on _id, creating the document (with setOnInsert) if missing. Returns the new document. */
  async upsert(name, _id, set = {}, setOnInsert = {}) {
    const col = this.col(name);
    const existing = col.get(_id);
    const next = existing ? { ...existing, ...clone(set) } : { _id, ...clone(setOnInsert), ...clone(set) };
    col.set(_id, next);
    await this.write();
    return clone(next);
  }
  async get(name, _id) { return clone(this.col(name).get(_id)) ?? null; }
  async findOne(name, where) {
    for (const doc of this.col(name).values()) if (matches(doc, where)) return clone(doc);
    return null;
  }
  async find(name, { where = {}, search, sort, skip = 0, limit = 50 } = {}) {
    let rows = [...this.col(name).values()].filter((d) => matches(d, where) && searchMatch(d, search));
    if (sort) {
      const [[field, dir]] = Object.entries(sort);
      rows.sort((a, b) => {
        const x = get(a, field); const y = get(b, field);
        return (x > y ? 1 : x < y ? -1 : 0) * dir;
      });
    }
    rows = rows.slice(skip, skip + limit);
    return rows.map(clone);
  }
  async count(name, where = {}, search) {
    let n = 0;
    for (const doc of this.col(name).values()) if (matches(doc, where) && searchMatch(doc, search)) n += 1;
    return n;
  }
  async sum(name, where, field) {
    let total = 0;
    for (const doc of this.col(name).values()) if (matches(doc, where)) total += Number(get(doc, field)) || 0;
    return total;
  }
  async remove(name, where) {
    const col = this.col(name);
    let n = 0;
    for (const [id, doc] of col) if (matches(doc, where)) { col.delete(id); n += 1; }
    if (n) await this.write();
    return n;
  }
}

function fileStore(path) {
  let data = {};
  try {
    data = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error(`Cannot read store file ${path}: ${error.message}`);
  }
  const store = new MemoryStore(data, async (snapshot) => {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(snapshot));
    renameSync(tmp, path); // atomic replace: a crash never leaves half a file
  });
  store.kind = 'file';
  return store;
}

let current; // Promise<store | null>

export function store() {
  current ??= (async () => {
    if (process.env.MONGODB_URI) {
      const { mongoStore } = await import('./mongo.mjs');
      const s = await mongoStore(process.env.MONGODB_URI, process.env.MONGODB_DB || 'nfskills_reels');
      await s.ensureIndexes();
      return s;
    }
    if (process.env.STORE === 'memory') return new MemoryStore();
    if (process.env.NODE_ENV === 'production') return null;
    const file = process.env.STORE_FILE || fileURLToPath(new URL('../../.data/store.json', import.meta.url));
    return fileStore(file);
  })().catch((error) => {
    current = undefined; // retry on the next request instead of caching the failure
    throw error;
  });
  return current;
}

/** For admin features, which cannot work without persistence. */
export async function requireStore() {
  const s = await store().catch((error) => {
    console.error('Database unavailable:', error.message);
    return null;
  });
  if (!s) {
    throw new HttpError(503, process.env.MONGODB_URI
      ? 'The database is not reachable right now. Check MONGODB_URI and the database network access list, then try again.'
      : 'The admin area needs a database. Set MONGODB_URI on the server.');
  }
  return s;
}

/** Tests only: start from an empty in-memory store. */
export function resetStore() {
  current = undefined;
}
