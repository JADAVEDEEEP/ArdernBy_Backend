// In-memory cache for public, user-independent catalogue reads (products, categories, banners,
// membership plans/preview prices).
//
// Why: the API server and the MySQL database are far apart, so every query costs a long
// network round trip. Catalogue reads are identical for every visitor, so the first request
// pays that cost and the rest are answered from memory in a few milliseconds.
//
// Safety:
//  - Only GET requests WITHOUT an Authorization header are cached, and only 200 JSON answers.
//  - Any successful write anywhere in the API (admin edits, orders, payments, webhooks...)
//    clears the whole cache, so stock, prices and banners are never stale after a change.
//  - Background jobs that change data (unpaid-order sweep etc.) are covered by the short TTL.

const TTL_MS = Math.max(5_000, Number(process.env.RESPONSE_CACHE_TTL_MS) || 120_000);
const MAX_ENTRIES = 500;

const store = new Map(); // key -> { body, expires }
const inflight = new Map(); // key -> array of waiting [req,res] while the first miss runs

const clearResponseCache = () => {
  store.clear();
};

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// Mount once, before the routers: clears the cache after any successful write.
const invalidateOnWrite = (req, res, next) => {
  if (!READ_METHODS.has(req.method)) {
    res.on("finish", () => {
      if (res.statusCode < 400) clearResponseCache();
    });
  }
  next();
};

const sendCached = (res, body, state) => {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("X-Cache", state);
  res.status(200).send(body);
};

// Mount on a public read-only path, e.g. app.use("/api/products", cachePublicGet).
const cachePublicGet = (req, res, next) => {
  if (req.method !== "GET" || req.headers.authorization) return next();

  const key = req.originalUrl;
  const hit = store.get(key);
  if (hit && hit.expires > Date.now()) return sendCached(res, hit.body, "HIT");
  if (hit) store.delete(key);

  // A burst of identical requests (e.g. right after a restart) runs the query only once.
  const waiting = inflight.get(key);
  if (waiting) {
    waiting.push({ res, next });
    return;
  }
  inflight.set(key, []);

  const release = (body) => {
    const queue = inflight.get(key) || [];
    inflight.delete(key);
    for (const w of queue) {
      if (body !== null) sendCached(w.res, body, "HIT");
      else w.next(); // the first one failed: let each one try for itself
    }
  };

  const originalJson = res.json.bind(res);
  let settled = false;
  res.json = (payload) => {
    if (!settled) {
      settled = true;
      if (res.statusCode === 200 && payload && payload.success !== false) {
        const body = JSON.stringify(payload);
        if (store.size >= MAX_ENTRIES) store.delete(store.keys().next().value);
        store.set(key, { body, expires: Date.now() + TTL_MS });
        res.setHeader("X-Cache", "MISS");
        release(body);
      } else {
        release(null);
      }
    }
    return originalJson(payload);
  };
  // Errors, timeouts or non-JSON answers still free the waiters.
  res.on("close", () => {
    if (!settled) {
      settled = true;
      release(null);
    }
  });

  next();
};

module.exports = { cachePublicGet, invalidateOnWrite, clearResponseCache };
