const test = require("node:test");
const assert = require("node:assert/strict");
const { requestContext } = require("../middleware/request-context");
const monitor = require("../utils/monitor");

const run = (req) => {
  const res = {
    headers: {}, statusCode: 200, listeners: {},
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    on(event, fn) { this.listeners[event] = fn; },
  };
  const lines = [];
  const original = console.log;
  console.log = (line) => lines.push(line);
  try {
    requestContext({ headers: {}, method: "POST", ...req }, res, () => {});
    res.statusCode = req.status || 200;
    res.listeners.finish?.();
  } finally {
    console.log = original;
  }
  return { res, lines };
};

test("every response gets a request id; a valid incoming one is kept, junk is replaced", () => {
  assert.match(run({ originalUrl: "/api/health" }).res.headers["x-request-id"], /^[0-9a-f-]{36}$/);
  assert.equal(run({ originalUrl: "/api/health", headers: { "x-request-id": "support-ticket-1234" } }).res.headers["x-request-id"], "support-ticket-1234");
  assert.notEqual(run({ originalUrl: "/api/health", headers: { "x-request-id": "<script>" } }).res.headers["x-request-id"], "<script>");
});

test("checkout requests log one JSON line with ids only: no body, query, phone or address", () => {
  const { lines } = run({
    originalUrl: "/api/orders/3b9d8f1e-1111-4222-8333-444455556666/cancel?phone=9876543210&email=a@b.co",
    user: { id: "u-1" }, status: 409,
    body: { shippingAddress: { phone: "9876543210", address: "12 Park Street" } },
  });
  assert.equal(lines.length, 1);
  const line = JSON.parse(lines[0]);
  assert.equal(line.status, 409);
  assert.equal(line.level, "warn");
  assert.equal(line.userId, "u-1");
  assert.equal(line.orderId, "3b9d8f1e-1111-4222-8333-444455556666");
  assert.equal(line.path, "/api/orders/:id/cancel");
  assert.doesNotMatch(lines[0], /9876543210|a@b\.co|Park Street/);
});

test("unrelated routes are not logged", () => {
  assert.equal(run({ originalUrl: "/api/products" }).lines.length, 0);
});

test("monitoring without a DSN logs a structured line, masks PII and never throws", () => {
  monitor._resetForTests();
  delete process.env.SENTRY_DSN;
  const lines = [];
  const original = console.error;
  console.error = (line) => lines.push(line);
  try {
    monitor.captureException(new Error("failed for 9876543210 jane@x.com"), { where: "test", requestId: "r-1" });
    monitor.captureException(null);
  } finally {
    console.error = original;
  }
  const parsed = JSON.parse(lines[0]);
  assert.equal(parsed.requestId, "r-1");
  assert.doesNotMatch(lines[0], /9876543210|jane@x\.com/);
});
