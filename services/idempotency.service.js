// Idempotency for "place order": the same key from the same customer runs the work ONCE.
//   * a repeat that arrives while the first is still running waits for it and gets the same answer
//   * a repeat after it finished (refresh, retry, double click) gets the stored answer, no second order
//   * a failure is never stored, so a corrected retry works
// Kept in process memory (like the default rate limiter), which is right for one server instance.
// For several instances back it with Redis (REDIS_URL is already used by the rate limiter) or an
// orders.idempotency_key column; see the README.

const TTL_MS = 15 * 60 * 1000;
const MAX_ENTRIES = 5000;
const store = new Map(); // `${userId}:${key}` -> { promise, expires }

const KEY_RE = /^[A-Za-z0-9_-]{8,100}$/;
const isValidKey = (key) => typeof key === "string" && KEY_RE.test(key);

const sweep = (now) => {
  if (store.size < MAX_ENTRIES) return;
  for (const [k, v] of store) if (v.expires <= now) store.delete(k);
  // still full: drop the oldest entries
  while (store.size >= MAX_ENTRIES) store.delete(store.keys().next().value);
};

// Returns { result, replayed }.
const once = async (userId, key, work) => {
  const now = Date.now();
  const id = `${userId}:${key}`;
  const hit = store.get(id);
  if (hit && hit.expires > now) {
    return { result: await hit.promise, replayed: true };
  }

  sweep(now);
  const promise = Promise.resolve().then(work);
  store.set(id, { promise, expires: now + TTL_MS });
  try {
    return { result: await promise, replayed: false };
  } catch (error) {
    if (store.get(id)?.promise === promise) store.delete(id);
    throw error;
  }
};

const clear = () => store.clear();

module.exports = { once, isValidKey, clear };
