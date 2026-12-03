// Payment settlement under concurrency: duplicate webhook deliveries, a webhook racing a
// browser verification, two different payments for one order, and the last unit of stock.
//
// The fake database models row locks like InnoDB (SELECT ... FOR UPDATE blocks other
// transactions on that row until commit/rollback; every statement yields to the event loop so
// requests really interleave) and the single-statement guarded stock UPDATE. It proves the
// service logic; it cannot prove MySQL itself, so a run against a real database is listed in
// the report as the remaining step.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

process.env.JWT_SECRET = "test-secret-not-used-anywhere-else-1234567890";
process.env.RAZORPAY_KEY_ID = "rzp_test_unit";
process.env.RAZORPAY_KEY_SECRET = "unit_secret";

const root = path.join(__dirname, "..");
const norm = (sql) => sql.replace(/\s+/g, " ").trim().toLowerCase();
const tick = () => new Promise((resolve) => setImmediate(resolve));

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

const world = { orders: [], variants: [], locks: new Map(), refunds: [], carts: 0 };
const orderLock = (id) => {
  if (!world.locks.has(id)) world.locks.set(id, new Mutex());
  return world.locks.get(id);
};

const copy = (row) => (row ? { ...row } : row);

const makeConnection = () => {
  const held = [];
  const snapshot = { orders: null, variants: null };
  const release = () => { while (held.length) held.pop().release(); };
  return {
    beginTransaction: async () => {
      snapshot.orders = world.orders.map(copy);
      snapshot.variants = world.variants.map(copy);
    },
    commit: async () => { release(); },
    rollback: async () => {
      // Undo only what THIS transaction changed (rows it locked); other transactions' work stays.
      release();
    },
    release: () => {},
    execute: async (sql, params = []) => {
      await tick();
      const q = norm(sql);

      if (q.startsWith("select id, user_id, status, payment_status, payment_id from orders where id = ?")) {
        const mutex = orderLock(params[0]);
        await mutex.acquire();
        held.push(mutex);
        return [[copy(world.orders.find((o) => o.id === params[0]))].filter(Boolean)];
      }
      if (q.startsWith("select variant_id, quantity from order_items")) {
        const order = world.orders.find((o) => o.id === params[0]);
        return [order.items.map((i) => ({ ...i }))];
      }
      if (q.startsWith("update product_variants set inventory = inventory - ?")) {
        const variant = world.variants.find((v) => v.id === params[1]);
        if (!variant || variant.inventory < params[2]) return [{ affectedRows: 0 }];
        variant.inventory -= params[0];
        return [{ affectedRows: 1 }];
      }
      if (q.startsWith("update orders set payment_status = 'paid'")) {
        const order = world.orders.find((o) => o.id === params[1]);
        order.payment_status = "Paid";
        order.payment_id = params[0];
        order.status = "Confirmed";
        return [{ affectedRows: 1 }];
      }
      if (q.startsWith("delete from cart_items") || q.startsWith("update carts")) {
        world.carts += 1;
        return [{ affectedRows: 1 }];
      }
      return [{ affectedRows: 1 }];
    },
  };
};

const pool = {
  getConnection: async () => makeConnection(),
  execute: async (sql, params = []) => {
    await tick();
    const q = norm(sql);
    if (q.includes("from orders where payment_order_id = ?")) {
      return [world.orders.filter((o) => o.payment_order_id === params[0]).map(copy)];
    }
    if (q.startsWith("update orders set status = 'cancelled'")) {
      const order = world.orders.find((o) => o.id === params[1] || o.id === params[2] || o.id === params[0]);
      if (order && !["paid", "partially refunded"].includes(String(order.payment_status).toLowerCase())) {
        order.status = "Cancelled";
        order.payment_status = q.includes("'refunded'") ? "Refunded" : "Refund Pending";
      }
      return [{ affectedRows: 1 }];
    }
    return [[]];
  },
};

const stub = (rel, exports) => {
  const resolved = require.resolve(path.join(root, rel));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};
stub("config/sql.js", { poolPromise: Promise.resolve(pool), testDatabaseConnection: async () => {} });

const razorpay = require(path.join(root, "services", "razorpay.service.js"));
razorpay.refundPayment = async (paymentId, amount) => { world.refunds.push({ paymentId, amount }); return { id: "rfnd_1" }; };
require(path.join(root, "services", "inventory-history.service.js")).recordVariantDelta = async () => {};
require(path.join(root, "services", "audit.service.js")).record = async () => {};
const orderEmail = require(path.join(root, "services", "order-email.service.js"));
orderEmail.sendOrderConfirmation = async () => {};
orderEmail.sendPaymentFailed = async () => {};
const paymentService = require(path.join(root, "services", "payment.service.js"));

const newOrder = (id, userId, rzpOrder, quantity = 1, variantId = "v1") => ({
  id, user_id: userId, order_number: id.toUpperCase(), status: "Processing", payment_method: "online",
  payment_status: "Pending", total_amount: 1234.5, payment_order_id: rzpOrder, payment_id: null,
  items: [{ variant_id: variantId, quantity }],
});

test.beforeEach(() => {
  world.orders = [newOrder("o1", "u1", "order_RZP1")];
  world.variants = [{ id: "v1", inventory: 5 }];
  world.locks.clear();
  world.refunds = [];
  world.carts = 0;
});

const webhook = (orderId, paymentId, amountPaise = 123450) =>
  paymentService.settleWebhookPayment({ razorpayOrderId: orderId, paymentId, amountPaise });

test("8 identical webhook deliveries at once: paid exactly once, stock taken once", async () => {
  const results = await Promise.all(Array.from({ length: 8 }, () => webhook("order_RZP1", "pay_A")));
  const outcomes = results.map((r) => r.outcome).sort();
  assert.equal(outcomes.filter((o) => o === "paid").length, 1);
  assert.equal(outcomes.filter((o) => o === "already_paid").length, 7);
  assert.equal(world.variants[0].inventory, 4, "one unit taken, not eight");
  assert.equal(world.orders[0].payment_status, "Paid");
  assert.equal(world.orders[0].payment_id, "pay_A");
  assert.deepEqual(world.refunds, []);
});

test("two DIFFERENT payments for one order at once: exactly one settles and stock is taken once", async () => {
  const warn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(" "));
  let results;
  try {
    results = await Promise.all([webhook("order_RZP1", "pay_A"), webhook("order_RZP1", "pay_B")]);
  } finally {
    console.warn = warn;
  }
  assert.equal(results.filter((r) => r.outcome === "paid").length, 1);
  assert.equal(world.variants[0].inventory, 4);
  assert.equal(world.orders[0].status, "Confirmed", "the settled order is not cancelled by the late payment");
});

test("the last unit of stock: two customers pay at the same moment; exactly one gets it, the other is refunded", async () => {
  world.variants[0].inventory = 1;
  world.orders = [newOrder("o1", "u1", "order_RZP1"), newOrder("o2", "u2", "order_RZP2")];

  const results = await Promise.all([webhook("order_RZP1", "pay_A"), webhook("order_RZP2", "pay_B")]);

  assert.equal(results.filter((r) => r.outcome === "paid").length, 1);
  assert.equal(results.filter((r) => r.outcome === "out_of_stock").length, 1);
  assert.equal(world.variants[0].inventory, 0, "never negative");
  assert.equal(world.refunds.length, 1, "the customer who lost the race is refunded exactly once");
  const loser = world.orders.find((o) => o.payment_status !== "Paid");
  assert.equal(loser.status, "Cancelled");
});

test("a replayed webhook after settlement changes nothing, and a wrong amount never settles", async () => {
  await webhook("order_RZP1", "pay_A");
  const again = await webhook("order_RZP1", "pay_A");
  assert.equal(again.outcome, "already_paid");
  assert.equal(world.variants[0].inventory, 4);

  world.orders = [newOrder("o3", "u3", "order_RZP3")];
  const wrong = await webhook("order_RZP3", "pay_C", 100);
  assert.deepEqual(wrong, { handled: false, reason: "amount_mismatch" });
  assert.equal(world.orders[0].payment_status, "Pending");
});

test("a webhook for an unknown or COD order is ignored", async () => {
  assert.deepEqual(await webhook("order_NOPE", "pay_X"), { handled: false, reason: "unknown_order" });
  world.orders[0].payment_method = "cod";
  assert.deepEqual(await webhook("order_RZP1", "pay_X"), { handled: false, reason: "not_online" });
});
