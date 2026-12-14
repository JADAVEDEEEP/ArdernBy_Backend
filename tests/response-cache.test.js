const test = require("node:test");
const assert = require("node:assert");
const express = require("express");
const { cachePublicGet, invalidateOnWrite, clearResponseCache } = require("../middleware/response-cache");

const makeApp = () => {
  let calls = 0;
  const app = express();
  app.use(invalidateOnWrite);
  app.use("/api/products", cachePublicGet);
  app.get("/api/products", async (req, res) => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 30)); // a slow database
    res.json({ success: true, n: calls });
  });
  app.get("/api/products/missing", (req, res) => {
    calls += 1;
    res.status(404).json({ success: false });
  });
  app.post("/api/orders", (req, res) => res.json({ success: true }));
  app.post("/api/fails", (req, res) => res.status(400).json({ success: false }));
  return { app, calls: () => calls };
};

const listen = (app) =>
  new Promise((resolve) => {
    const server = app.listen(0, () => resolve(server));
  });

test("response cache", async (t) => {
  clearResponseCache();
  const { app, calls } = makeApp();
  const server = await listen(app);
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => server.close());

  const first = await fetch(`${base}/api/products`);
  assert.equal(first.headers.get("x-cache"), "MISS");
  assert.deepEqual(await first.json(), { success: true, n: 1 });

  const second = await fetch(`${base}/api/products`);
  assert.equal(second.headers.get("x-cache"), "HIT");
  assert.deepEqual(await second.json(), { success: true, n: 1 });
  assert.equal(calls(), 1);

  // Signed-in requests are never served from or stored in the cache.
  const authed = await fetch(`${base}/api/products`, { headers: { Authorization: "Bearer x" } });
  assert.equal(authed.headers.get("x-cache"), null);
  assert.equal(calls(), 2);

  // A failed write does not clear it; a successful one does.
  await fetch(`${base}/api/fails`, { method: "POST" });
  assert.equal((await fetch(`${base}/api/products`)).headers.get("x-cache"), "HIT");
  await fetch(`${base}/api/orders`, { method: "POST" });
  const after = await fetch(`${base}/api/products`);
  assert.equal(after.headers.get("x-cache"), "MISS");
  assert.equal((await after.json()).n, 3);

  // Errors are not cached.
  await fetch(`${base}/api/products/missing`);
  await fetch(`${base}/api/products/missing`);
  assert.equal(calls(), 5);

  // A burst of identical requests runs the handler once.
  clearResponseCache();
  const before = calls();
  const burst = await Promise.all(Array.from({ length: 5 }, () => fetch(`${base}/api/products`).then((r) => r.json())));
  assert.equal(calls(), before + 1);
  assert.ok(burst.every((b) => b.n === before + 1));
});
