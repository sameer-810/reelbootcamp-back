// MongoDB backend for src/store/index.mjs. Same tiny interface as the memory store.
// Requires the official driver: `npm install mongodb` in backend/ (the only runtime dependency, and only
// when MONGODB_URI is set). Database: MONGODB_DB, default nfskills_reels — a new database, never the
// original bootcamp's production data.

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function toFilter(where = {}, search) {
  const filter = {};
  for (const [path, cond] of Object.entries(where)) {
    if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date)) {
      const c = {};
      for (const op of ['$in', '$ne', '$gte', '$lt']) if (op in cond) c[op] = cond[op];
      filter[path] = c;
    } else filter[path] = cond;
  }
  if (search?.q) {
    const rx = { $regex: escapeRegex(search.q), $options: 'i' };
    filter.$or = search.fields.map((f) => ({ [f]: rx }));
  }
  return filter;
}

export async function mongoStore(uri, dbName) {
  let MongoClient;
  try {
    ({ MongoClient } = await import('mongodb'));
  } catch {
    throw new Error('MONGODB_URI is set but the "mongodb" package is not installed. Run `npm install mongodb` in backend/.');
  }
  const client = new MongoClient(uri, { maxPoolSize: 10, serverSelectionTimeoutMS: 5000, appName: 'nfskills-reel-bootcamp' });
  await client.connect();
  const db = client.db(dbName);
  const col = (name) => db.collection(name);

  return {
    kind: 'mongodb',
    async ensureIndexes() {
      await Promise.all([
        col('registrations').createIndex({ status: 1, updatedAt: -1 }),
        col('registrations').createIndex({ paymentId: 1 }, { unique: true, partialFilterExpression: { paymentId: { $type: 'string' } } }),
        col('payment_orders').createIndex({ registrationId: 1 }),
        col('payment_orders').createIndex({ status: 1 }),
        col('transactions').createIndex({ status: 1, createdAt: -1 }),
        col('transactions').createIndex({ orderId: 1 }),
        col('refunds').createIndex({ paymentId: 1 }),
        col('invoices').createIndex({ paymentId: 1 }, { unique: true }),
        col('audit_logs').createIndex({ at: -1 }),
        // Sessions delete themselves when they expire.
        col('admin_sessions').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      ]);
    },
    async insert(name, doc) {
      try {
        await col(name).insertOne(doc);
        return true;
      } catch (error) {
        if (error.code === 11000) return false; // duplicate key: someone else got there first
        throw error;
      }
    },
    async upsert(name, _id, set = {}, setOnInsert = {}) {
      const onInsert = Object.fromEntries(Object.entries(setOnInsert).filter(([k]) => !(k in set)));
      const update = {};
      if (Object.keys(set).length) update.$set = set; // MongoDB rejects an empty $set
      if (Object.keys(onInsert).length) update.$setOnInsert = onInsert;
      if (!Object.keys(update).length) update.$setOnInsert = { _id };
      const run = () => col(name).findOneAndUpdate({ _id }, update, { upsert: true, returnDocument: 'after' });
      try {
        return await run();
      } catch (error) {
        // Two concurrent upserts of a new _id: one inserts, the other hits a duplicate key. Retrying updates it.
        if (error.code === 11000) return run();
        throw error;
      }
    },
    get: (name, _id) => col(name).findOne({ _id }),
    findOne: (name, where) => col(name).findOne(toFilter(where)),
    find(name, { where, search, sort, skip = 0, limit = 50 } = {}) {
      let cursor = col(name).find(toFilter(where, search));
      if (sort) cursor = cursor.sort(sort);
      return cursor.skip(skip).limit(limit).toArray();
    },
    count: (name, where, search) => col(name).countDocuments(toFilter(where, search)),
    async sum(name, where, field) {
      const [row] = await col(name).aggregate([{ $match: toFilter(where) }, { $group: { _id: null, total: { $sum: `$${field}` } } }]).toArray();
      return row?.total ?? 0;
    },
    async remove(name, where) {
      const { deletedCount } = await col(name).deleteMany(toFilter(where));
      return deletedCount;
    },
  };
}
