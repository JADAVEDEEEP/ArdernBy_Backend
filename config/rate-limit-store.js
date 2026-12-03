// Counters behind the rate limiters.
//
//   REDIS_URL set   -> counters live in Redis, so every server instance shares them
//                      (redis:// or rediss:// for TLS).
//   REDIS_URL unset -> per-process memory (fine for ONE instance; limits are not shared).
//
// A Redis outage must not take the shop down: a failed call falls back to the in-process
// counters for that request (so a flood is still limited per instance) and is logged at
// most once a minute.

const MEMORY_SWEEP_MS = 60 * 1000;

const createMemoryStore = () => {
  const hits = new Map();
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) if (entry.resetAt <= now) hits.delete(key);
  }, MEMORY_SWEEP_MS);
  timer.unref();

  return {
    kind: "memory",
    async hit(key, windowMs) {
      const now = Date.now();
      const entry = hits.get(key);
      if (!entry || entry.resetAt <= now) {
        hits.set(key, { count: 1, resetAt: now + windowMs });
        return { count: 1, resetInMs: windowMs };
      }
      entry.count += 1;
      return { count: entry.count, resetInMs: Math.max(1, entry.resetAt - now) };
    },
    async close() {
      clearInterval(timer);
    },
  };
};

const createRedisStore = (client, { prefix = "kv:rl:" } = {}) => {
  const fallback = createMemoryStore();
  let lastLog = 0;
  const complain = (error) => {
    const now = Date.now();
    if (now - lastLog > 60 * 1000) {
      lastLog = now;
      console.error("Rate-limit Redis unavailable, using per-instance counters:", error.code || error.message);
    }
  };

  return {
    kind: "redis",
    async hit(key, windowMs) {
      try {
        // One atomic transaction: create the counter WITH its expiry if it does not exist,
        // count, read the time left. (INCR followed by a separate EXPIRE could leave a
        // counter without a TTL after a crash, locking a client out for good.)
        const results = await client
          .multi()
          .set(prefix + key, 0, "PX", windowMs, "NX")
          .incr(prefix + key)
          .pttl(prefix + key)
          .exec();

        if (!results || results.some(([error]) => error)) {
          throw (results && results.find(([error]) => error)?.[0]) || new Error("redis transaction failed");
        }

        const count = Number(results[1][1]);
        let ttl = Number(results[2][1]);
        if (!Number.isFinite(ttl) || ttl < 0) ttl = windowMs;
        return { count, resetInMs: Math.max(1, ttl) };
      } catch (error) {
        complain(error);
        return fallback.hit(key, windowMs);
      }
    },
    async close() {
      await fallback.close();
      try {
        await client.quit();
      } catch (_) {
        client.disconnect();
      }
    },
  };
};

let sharedStore = null;

const createStoreFromEnv = (env = process.env) => {
  const url = String(env.REDIS_URL || "").trim();
  if (!url) return createMemoryStore();

  const Redis = require("ioredis");
  const client = new Redis(url, {
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    enableReadyCheck: false,
    connectTimeout: 3000,
    commandTimeout: 1500,
    retryStrategy: (times) => Math.min(times * 500, 5000),
  });
  client.on("error", (error) => {
    // Per-call failures are reported by the store; this only keeps ioredis from throwing.
    if (process.env.NODE_ENV !== "test") console.error("Redis client error:", error.code || error.message);
  });
  return createRedisStore(client);
};

const getStore = () => {
  if (!sharedStore) sharedStore = createStoreFromEnv();
  return sharedStore;
};

const setStoreForTests = (store) => {
  sharedStore = store;
};

module.exports = { createMemoryStore, createRedisStore, createStoreFromEnv, getStore, setStoreForTests };
