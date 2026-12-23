// These tests cover plain cash on delivery (the path used when partial COD is switched off).
require("../config/partial-cod").PARTIAL_COD.enabled = false;
// Coupon redemption limits, claimed atomically inside the real createOrder transaction.
//
// The fake database models what matters for correctness: row locks. `SELECT ... FOR UPDATE`
// on the cart row (per customer) and on the coupon row blocks other transactions until the
// holder commits or rolls back, exactly like InnoDB, and every statement yields to the event
// loop so parallel orders really interleave. It cannot prove MySQL itself locks correctly;
// the report lists a real-database run as the remaining step.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

process.env.JWT_SECRET = "test-secret-not-used-anywhere-else-1234567890";
const root = path.join(__dirname, "..");
const norm = (sql) => sql.replace(/\s+/g, " ").trim().toLowerCase();
const tick = () => new Promise((resolve) => setImmediate(resolve));

// ----------------------------------------------------------------- the database --
const world = {
  schema: true, // coupon_limits.sql applied?
  coupon: { id: "c1", code: "SAVE10", usage_limit: 3, per_user_limit: 1 },
  orders: [], // { id, user_id, status, payment_method, payment_status }
  redemptions: [], // { id, coupon_id, user_id, order_id }
  inserts: 0,
};

class Mutex {
  constructor() { this.queue = []; this.held = false; }
  async acquire() {
    if (!this.held) { this.held = true; return; }
    await new Promise((resolve) => this.queue.push(resolve));
  }
  release() {
    const next = this.queue.shift();
    if (next) next(); else this.held = false;
  }
}
const cartLocks = new Map(); // user id -> Mutex
const couponLock = new Mutex();

const cartLock = (userId) => {
  if (!cartLocks.has(userId)) cartLocks.set(userId, new Mutex());
  return cartLocks.get(userId);
};

const makeConnection = (userId) => {
  const held = [];
  const undo = [];
  const lock = async (mutex) => { await mutex.acquire(); held.push(mutex); };
  const finish = () => { while (held.length) held.pop().release(); undo.length = 0; };

  return {
    beginTransaction: async () => {},
    commit: async () => { finish(); },
    rollback: async () => { while (undo.length) undo.pop()(); finish(); },
    release: () => {},
    execute: async (sql, params = []) => {
      await tick();
      const q = norm(sql);

      if (q.startsWith("select id, coupon_code from carts")) {
        await lock(cartLock(params[0]));
        return [[{ id: `cart-${params[0]}`, coupon_code: "SAVE10" }]];
      }
      if (q.includes("left join featured_drops")) return [[]]; // no members-only drops in these carts
      if (q.includes("from cart_items ci")) {
        return [[{ id: "ci1", variant_id: "v1", quantity: 1, price_snapshot: 1000, product_id: "p1", product_name: "Shirt", product_mrp: 1000, product_image: null, size: "M", color: "Black", inventory: 999 }]];
      }
      if (q.startsWith("select code, discount_type")) {
        return [[{ code: "SAVE10", discount_type: "percentage", discount_value: 10, min_order: 0, max_discount: null, expiry: new Date(Date.now() + 86400000), active: 1 }]];
      }
      if (q.startsWith("update orders set status = 'cancelled'") && q.includes("in ('pending', 'failed')")) {
        for (const o of world.orders) {
          if (o.user_id === params[0] && o.payment_method === "online" && o.status === "Processing" && ["pending", "failed"].includes(String(o.payment_status).toLowerCase())) o.status = "Cancelled";
        }
        return [{ affectedRows: 1 }];
      }
      if (q.startsWith("insert into orders")) {
        const order = { id: params[0], user_id: params[1], status: params[3], payment_method: params[4], payment_status: params[5] };
        world.orders.push(order);
        undo.push(() => { world.orders = world.orders.filter((o) => o !== order); });
        return [{ affectedRows: 1 }];
      }
      if (q.includes("from information_schema.tables")) {
        return [[{ has_table: world.schema ? 1 : 0, has_columns: world.schema ? 2 : 0 }]];
      }
      if (q.startsWith("select id, usage_limit, per_user_limit from coupons")) {
        if (q.includes("for update")) await lock(couponLock);
        return [[world.coupon]];
      }
      if (q.startsWith("select count(*) as used from coupon_redemptions")) {
        const userOnly = q.includes("and r.user_id = ?");
        const used = world.redemptions.filter((r) => {
          const order = world.orders.find((o) => o.id === r.order_id);
          return r.coupon_id === params[0] && (!userOnly || r.user_id === params[1]) && order && order.status.toLowerCase() !== "cancelled";
        }).length;
        return [[{ used }]];
      }
      if (q.startsWith("insert into coupon_redemptions")) {
        if (world.redemptions.some((r) => r.order_id === params[3])) {
          const error = new Error("Duplicate entry");
          error.code = "ER_DUP_ENTRY";
          throw error;
        }
        const row = { id: params[0], coupon_id: params[1], user_id: params[2], order_id: params[3] };
        world.redemptions.push(row);
        world.inserts += 1;
        undo.push(() => { world.redemptions = world.redemptions.filter((r) => r !== row); });
        return [{ affectedRows: 1 }];
      }
      if (q.startsWith("update product_variants")) return [{ affectedRows: 1 }];
      return [{ affectedRows: 1 }];
    },
  };
};

const sqlModule = require.resolve(path.join(root, "config", "sql.js"));
let nextUser = null;
require.cache[sqlModule] = {
  id: sqlModule,
  filename: sqlModule,
  loaded: true,
  exports: {
    poolPromise: Promise.resolve({
      getConnection: async () => makeConnection(nextUser),
      execute: async () => [[]],
    }),
  },
};

const membership = require(path.join(root, "services", "membership.service.js"));
membership.priceLines = async (_c, _u, lines) => ({ member: null, unitPrices: lines.map((l) => Number(l.price)), maxTotalDiscountPercent: null });
require(path.join(root, "services", "inventory-history.service.js")).recordVariantDelta = async () => {};
const orders = require(path.join(root, "services", "order.service.js"));
const redemption = require(path.join(root, "services", "coupon-redemption.service.js"));

const address = { name: "A", phone: "9999999999", pincode: "110001", address: "x", city: "y", state: "z" };
// createOrder asks the pool for a connection; scope it to one customer for the lock model.
const placeFor = (userId, method = "cod") => {
  // getConnection is called synchronously at the start of createOrder.
  nextUser = userId;
  return orders.createOrder({ userId, paymentMethod: method, shippingAddress: address });
};
const settle = (promise) => promise.then((order) => ({ ok: true, order }), (error) => ({ ok: false, error }));

test.beforeEach(() => {
  world.schema = true;
  world.coupon = { id: "c1", code: "SAVE10", usage_limit: 3, per_user_limit: 1 };
  world.orders = [];
  world.redemptions = [];
  world.inserts = 0;
  cartLocks.clear();
  redemption.resetCacheForTests();
});

// ------------------------------------------------------------------------ tests --

test("total limit: 12 customers race for 3 uses; exactly 3 orders are created", async () => {
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) => settle(placeFor(`user-${i}`))));
  const winners = results.filter((r) => r.ok);
  const losers = results.filter((r) => !r.ok);

  assert.equal(winners.length, 3);
  assert.equal(losers.length, 9);
  for (const loser of losers) {
    assert.equal(loser.error.code, "COUPON_EXHAUSTED");
    assert.equal(loser.error.statusCode, 409);
  }
  assert.equal(world.redemptions.length, 3);
  assert.equal(world.orders.length, 3, "a refused redemption rolled its whole order back");
  assert.equal(new Set(world.redemptions.map((r) => r.user_id)).size, 3);
});

test("per-customer limit: the same customer cannot use a one-time coupon twice, even in parallel", async () => {
  world.coupon.usage_limit = null;
  const results = await Promise.all(Array.from({ length: 5 }, () => settle(placeFor("user-double"))));
  assert.equal(results.filter((r) => r.ok).length, 1, "double-click / many tabs: one order only");
  for (const refused of results.filter((r) => !r.ok)) assert.equal(refused.error.code, "COUPON_ALREADY_USED");
  assert.equal(world.redemptions.length, 1);
  assert.equal(world.orders.length, 1);
});

test("a second sequential order with the same one-time coupon is refused", async () => {
  world.coupon.usage_limit = null;
  await placeFor("user-seq");
  await assert.rejects(() => placeFor("user-seq"), (e) => e.code === "COUPON_ALREADY_USED" && /already used/i.test(e.message));
  assert.equal(world.orders.length, 1);
});

test("cancelling the order gives the use back", async () => {
  world.coupon.usage_limit = null;
  const first = await placeFor("user-cancel");
  world.orders.find((o) => o.id === first.id).status = "Cancelled";
  const again = await placeFor("user-cancel");
  assert.ok(again.id);
  assert.equal(world.redemptions.length, 2, "history is kept; only active ones count");
});

test("a retried online checkout is not blocked by the customer's own abandoned unpaid order", async () => {
  world.coupon.usage_limit = null;
  const first = await placeFor("user-retry", "online");
  assert.equal(first.status, "Processing");
  // The customer abandoned the payment page and tries again: the old unpaid order is closed
  // inside the transaction, which frees its coupon use before the new order claims it.
  const second = await placeFor("user-retry", "online");
  assert.ok(second.id && second.id !== first.id);
  assert.equal(world.orders.filter((o) => o.status === "Cancelled").length, 1);
});

test("a PAID online order keeps its use (it is not an abandoned one)", async () => {
  world.coupon.usage_limit = null;
  const first = await placeFor("user-paid", "online");
  const order = world.orders.find((o) => o.id === first.id);
  order.payment_status = "Paid";
  order.status = "Confirmed";
  await assert.rejects(() => placeFor("user-paid", "online"), (e) => e.code === "COUPON_ALREADY_USED");
});

test("unlimited coupons (NULL limits) behave exactly as before", async () => {
  world.coupon.usage_limit = null;
  world.coupon.per_user_limit = null;
  const results = await Promise.all(Array.from({ length: 6 }, () => settle(placeFor("user-many"))));
  // (the cart row lock serializes this customer; each order is allowed)
  assert.equal(results.filter((r) => r.ok).length, 6);
});

test("before the database update is applied nothing changes (no limits, no errors)", async () => {
  world.schema = false;
  const results = await Promise.all(Array.from({ length: 5 }, (_, i) => settle(placeFor(`user-old-${i}`))));
  assert.equal(results.filter((r) => r.ok).length, 5);
  assert.equal(world.redemptions.length, 0);
});

test("parseLimit: whole numbers only, empty means unlimited, undefined means untouched", () => {
  const { parseLimit } = redemption;
  assert.equal(parseLimit(undefined, "x"), undefined);
  assert.equal(parseLimit(null, "x"), null);
  assert.equal(parseLimit("", "x"), null);
  assert.equal(parseLimit("5", "x"), 5);
  for (const bad of [0, -1, 1.5, "abc", 1e9, NaN]) assert.throws(() => parseLimit(bad, "Limit"), /whole number/);
});

test("admin: limits are refused clearly (not silently dropped) until the database update is applied", async () => {
  const couponService = require(path.join(root, "services", "coupon.service.js"));
  const base = { code: "WELCOME10", discount_type: "percentage", discount_value: 10, min_order: 0, expiry: "2099-01-01T00:00:00" };

  await assert.rejects(() => couponService.createCoupon({ ...base, usage_limit: 5 }), /not available yet/i);
  await assert.rejects(() => couponService.createCoupon({ ...base, per_user_limit: 1 }), /not available yet/i);
  // "No limit" (what the form sends by default) is always fine.
  await assert.doesNotReject(() => couponService.createCoupon({ ...base, usage_limit: null, per_user_limit: null }));
  // Garbage is refused before anything is written.
  await assert.rejects(() => couponService.createCoupon({ ...base, usage_limit: 0 }), /whole number/i);
  await assert.rejects(() => couponService.createCoupon({ ...base, per_user_limit: "abc" }), /whole number/i);
});
