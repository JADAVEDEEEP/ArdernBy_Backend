// Featured Drops: everyone can see, add and order a live drop; nobody an ended one.
// Runs the REAL drop / cart / membership services against the in-memory fake pool.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const http = require("http");
const express = require("express");

const { createFakeDb, installFakePool, callController, seedCatalog } = require("./helpers/fake-db");

const root = path.join(__dirname, "..");
const { db, pool } = createFakeDb();
installFakePool(root, pool);

const cartController = require("../controller/cart.controller");
const dropController = require("../controller/drop.controller");
const dropService = require("../services/drop.service");
const membership = require("../services/membership.service");

const MEMBER = { id: "member1", role: "customer" };
const OTHER = { id: "plain1", role: "customer" };

test.beforeEach(() => {
  db.carts.length = 0;
  db.cart_items.length = 0;
  db.products.length = 0;
  db.variants.length = 0;
  db.coupons.length = 0;
  db.members.length = 0;
  seedCatalog(db);
  db.products.push(
    { id: "d1", slug: "dragon-drop-aa", name: "Dragon Jacket", price: 4999, mrp: 5999, is_member_drop: 1, drop_live: true },
    { id: "d2", slug: "old-drop-bb", name: "Old Drop", price: 2999, mrp: 2999, is_member_drop: 1, drop_live: false }
  );
  db.variants.push(
    { id: "dv1", product_id: "d1", size: "M", color: "Black", inventory: 5, sku: null },
    { id: "dv2", product_id: "d2", size: "M", color: "Black", inventory: 5, sku: null }
  );
  db.members.push({ user_id: MEMBER.id });
});

const add = (user, productId, variantId) =>
  callController(cartController.addCartItem, { user, body: { product_id: productId, variant_id: variantId, quantity: 1 } });

test("members and non-members can add a live drop; nobody can add an ended or unpublished one", async () => {
  for (const user of [MEMBER, OTHER]) {
    assert.equal((await add(user, "d1", "dv1")).status, 200);
    const ended = await add(user, "d2", "dv2");
    assert.notEqual(ended.status, 200);
    assert.equal(ended.body.message, "Product not found.");
  }
  assert.deepEqual(db.cart_items.map((i) => i.product_id), ["d1", "d1"]);
});

test("normal products are unaffected for members and non-members", async () => {
  assert.equal((await add(OTHER, "p1", "v1")).status, 200);
  assert.equal((await add(MEMBER, "p2", "v3")).status, 200);
});

test("the bag keeps a live drop for a non-member, and drops it once it ends", async () => {
  await add(OTHER, "d1", "dv1");
  await add(OTHER, "p1", "v1");
  const live = await callController(cartController.getCart, { user: OTHER });
  assert.ok(JSON.stringify(live.body).includes("Dragon Jacket"));

  db.products.find((p) => p.id === "d1").drop_live = false;
  const res = await callController(cartController.getCart, { user: OTHER });
  assert.equal(res.status, 200);
  const payload = JSON.stringify(res.body);
  assert.ok(!payload.includes("Dragon Jacket"), "ended drop not returned");
  assert.ok(payload.includes("Oxford Shirt"), "normal line kept");
  assert.deepEqual(db.cart_items.map((i) => i.product_id), ["p1"]);
});

test("placing an order re-checks: an ended drop is refused with DROP_UNAVAILABLE", async () => {
  await dropService.assertCanOrder(pool, [{ product_id: "d1" }, { product_id: "p1" }]);
  await assert.rejects(
    dropService.assertCanOrder(pool, [{ product_id: "d2" }]),
    (e) => e.code === "DROP_UNAVAILABLE" && e.statusCode === 409
  );
});

test("drops get the member price like any other product", async () => {
  const priced = await membership.priceLines(pool, MEMBER.id, [
    { productId: "d1", price: 4999, mrp: 5999 },
    { productId: "p1", price: 1000, mrp: 1500 },
    { productId: "p1", price: 4999, mrp: 5999 },
  ]);
  assert.ok(priced.unitPrices[0] < 4999);
  assert.equal(priced.unitPrices[0], priced.unitPrices[2]);
  assert.equal(priced.unitPrices[1], 850);
});

test("HTTP: a guest, or an expired session, reads live drops; ended and unknown drops are 404", async () => {
  const app = express();
  app.use("/api/drops", require("../routes/drop.routes"));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  try {
    const base = `http://127.0.0.1:${server.address().port}/api/drops`;
    for (const headers of [{}, { Authorization: "Bearer not-a-jwt" }]) {
      const list = await fetch(base, { headers });
      assert.equal(list.status, 200);
      assert.equal(list.headers.get("cache-control"), "no-store");
      assert.deepEqual((await list.json()).drops.map((d) => d.id), ["d1"]);
      const detail = await fetch(`${base}/dragon-drop-aa`, { headers });
      assert.equal(detail.status, 200);
      assert.equal((await detail.json()).product.id, "d1");
    }
    for (const slug of ["old-drop-bb", "nope"]) {
      const res = await fetch(`${base}/${slug}`);
      assert.equal(res.status, 404);
      assert.equal((await res.json()).code, "NOT_FOUND");
    }
  } finally {
    server.close();
  }
});

test("admin form validation: required fields, sizes, MRP and dates", () => {
  const { readFields } = dropService._internal;
  assert.throws(() => readFields({}), /Name is required/);
  assert.throws(() => readFields({ name: "X", price: "100", dropTitle: "T", variants: "[]" }), /at least one size/);
  assert.throws(() => readFields({ name: "X", price: "100", mrp: "50", dropTitle: "T", variants: '[{"size":"M","inventory":1}]' }), /MRP cannot be lower/);
  assert.throws(
    () => readFields({ name: "X", price: "100", dropTitle: "T", variants: '[{"size":"M","inventory":1},{"size":"m","inventory":2}]' }),
    /listed twice/
  );
  assert.throws(
    () => readFields({ name: "X", price: "100", dropTitle: "T", status: "live", startsAt: "2027-01-02T00:00:00Z", endsAt: "2027-01-01T00:00:00Z", variants: '[{"size":"M","inventory":1}]' }),
    /End date must be after/
  );
  assert.throws(() => readFields({ name: "X", price: "100", dropTitle: "T", status: "public", variants: '[{"size":"M","inventory":1}]' }), /draft, live or ended/);
  const ok = readFields({ name: "X", price: "100", dropTitle: "T", variants: '[{"size":"M","inventory":1}]' });
  assert.equal(ok.status, "draft", "new drops start as draft unless published");
  assert.equal(ok.mrp, 100);
});
