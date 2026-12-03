// Rate limiting: shared Redis counters (distributed), parallel correctness, outage fallback.
// The REAL ioredis client talks to a RESP test server (tests/helpers/mini-redis.js), so this
// proves protocol-level behaviour across two "server instances". It is not a substitute for
// one smoke test against a real Redis (see the audit report).
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const Redis = require("ioredis");
const { startMiniRedis } = require("./helpers/mini-redis");

const root = path.join(__dirname, "..");
const { rateLimit, perEmail, perEmailOnly } = require(path.join(root, "middleware", "security.middleware.js"));
const { createRedisStore, createMemoryStore } = require(path.join(root, "config", "rate-limit-store.js"));

// Same options as production (fail fast, no offline queue); wait until the socket is up so the
// tests exercise Redis itself and not the outage fallback.
const connect = async (url) => {
  const client = new Redis(url, { maxRetriesPerRequest: 1, enableOfflineQueue: false, enableReadyCheck: false, commandTimeout: 1000 });
  if (client.status !== "ready") await new Promise((resolve) => client.once("ready", resolve));
  return client;
};

// Drive a limiter middleware without HTTP.
const hit = async (limiter, req = { ip: "1.2.3.4", body: {} }) => {
  let status = 200;
  let retryAfter = null;
  const res = {
    setHeader: (k, v) => { if (k === "Retry-After") retryAfter = v; },
    status(code) { status = code; return this; },
    json() { return this; },
  };
  let passed = false;
  await limiter(req, res, () => { passed = true; });
  return { passed, status, retryAfter };
};

test("parallel requests: exactly `max` get through, the rest are 429 (memory store)", async () => {
  const store = createMemoryStore();
  const limiter = rateLimit({ name: "t-mem", windowMs: 60000, max: 10, store });
  const results = await Promise.all(Array.from({ length: 200 }, () => hit(limiter)));
  assert.equal(results.filter((r) => r.passed).length, 10);
  assert.equal(results.filter((r) => r.status === 429).length, 190);
  assert.ok(results.find((r) => r.status === 429).retryAfter >= 1);
  await store.close();
});

test("distributed: two server instances share one Redis budget", async () => {
  const redis = await startMiniRedis();
  const a = createRedisStore(await connect(redis.url));
  const b = createRedisStore(await connect(redis.url));
  // The same limiter definition on two instances (same name => same keys).
  const limiterA = rateLimit({ name: "login", windowMs: 60000, max: 10, store: a });
  const limiterB = rateLimit({ name: "login", windowMs: 60000, max: 10, store: b });

  const calls = [];
  for (let i = 0; i < 100; i += 1) calls.push(hit(i % 2 ? limiterA : limiterB));
  const results = await Promise.all(calls);

  assert.equal(results.filter((r) => r.passed).length, 10, "10 in total across both instances, not 10 each");
  assert.equal(results.filter((r) => r.status === 429).length, 90);
  assert.equal(a.kind, "redis");
  assert.ok(redis.log.includes("INCR"), "counters really went through Redis");

  // A different limiter name is a separate budget.
  const other = rateLimit({ name: "otp", windowMs: 60000, max: 10, store: a });
  assert.equal((await hit(other)).passed, true);

  await a.close();
  await b.close();
  await redis.close();
});

test("distributed: other clients are unaffected, windows expire, every counter has a TTL", async () => {
  const redis = await startMiniRedis();
  const store = createRedisStore(await connect(redis.url));
  const limiter = rateLimit({ name: "short", windowMs: 300, max: 2, store });

  assert.equal((await hit(limiter, { ip: "9.9.9.9" })).passed, true);
  assert.equal((await hit(limiter, { ip: "9.9.9.9" })).passed, true);
  assert.equal((await hit(limiter, { ip: "9.9.9.9" })).passed, false);
  assert.equal((await hit(limiter, { ip: "8.8.8.8" })).passed, true, "another client is unaffected");

  for (const entry of redis.data.values()) assert.ok(entry.expiresAt, "counter has a TTL");

  await new Promise((r) => setTimeout(r, 400));
  assert.equal((await hit(limiter, { ip: "9.9.9.9" })).passed, true, "window reset");

  await store.close();
  await redis.close();
});

test("Redis outage: requests keep flowing and the limit still holds per instance", async () => {
  const redis = await startMiniRedis();
  const client = await connect(redis.url);
  const store = createRedisStore(client);
  const limiter = rateLimit({ name: "outage", windowMs: 60000, max: 3, store });

  assert.equal((await hit(limiter)).passed, true);
  await redis.close(); // Redis dies
  await new Promise((r) => setTimeout(r, 50));

  const originalError = console.error;
  console.error = () => {};
  try {
    const results = [];
    for (let i = 0; i < 6; i += 1) results.push(await hit(limiter, { ip: "7.7.7.7" }));
    assert.equal(results.filter((r) => r.passed).length, 3, "fallback counters enforce the limit");
    assert.equal(results.filter((r) => r.status === 429).length, 3);
  } finally {
    console.error = originalError;
    client.disconnect();
  }
});

test("per-account keys: email+IP and email-only", () => {
  assert.equal(perEmail({ ip: "1.1.1.1", body: { email: " A@B.co " } }), "e:a@b.co|1.1.1.1");
  assert.equal(perEmailOnly({ ip: "1.1.1.1", body: { email: " A@B.co " } }), "eo:a@b.co");
  assert.equal(perEmailOnly({ body: {} }), null);
});
