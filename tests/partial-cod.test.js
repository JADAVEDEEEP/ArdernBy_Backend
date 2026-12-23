// Partial COD (advance online, balance in cash): the advance rules, and the payment flow
// start -> verify -> order, run on the REAL services (order.service quoteCart / writeOrder,
// partial-cod.service, payment.controller) against an in-memory database with row locks.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const path = require("path");

process.env.RAZORPAY_KEY_ID = "rzp_test_unit";
process.env.RAZORPAY_KEY_SECRET = "unit_secret";

const { PARTIAL_COD, getAdvanceAmount, publicConfig } = require("../config/partial-cod");

// ---- the rules ------------------------------------------------------------------------

test("advance: flat 99 up to 999, 15% up to 2999, 25% above, rounded up, never above the total", () => {
  assert.equal(getAdvanceAmount(500), 99);
  assert.equal(getAdvanceAmount(999), 99);
  assert.equal(getAdvanceAmount(50), 50); // never more than the order total
  assert.equal(getAdvanceAmount(1000), 150);
  assert.equal(getAdvanceAmount(1078), 162); // 161.70 rounds UP
  assert.equal(getAdvanceAmount(2999), 450); // 449.85 rounds up
  assert.equal(getAdvanceAmount(3000), 750);
  assert.equal(getAdvanceAmount(14859), 3715); // 3714.75 rounds up
  assert.equal(getAdvanceAmount(999.5), 150); // just over the first tier
  assert.equal(getAdvanceAmount(0), 0);
  assert.equal(getAdvanceAmount(-10), 0);
  assert.equal(getAdvanceAmount("abc"), 0);
});

test("public config: JSON-safe (no upper limit is null), same rules", () => {
  const cfg = publicConfig();
  assert.equal(cfg.enabled, true);
  assert.deepEqual(cfg.rules, [
    { max: 999, type: "flat", value: 99 },
    { max: 2999, type: "percent", value: 15 },
    { max: null, type: "percent", value: 25 },
  ]);
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(cfg)));
});

// ---- in-memory database ------------------------------------------------------------------

const norm = (sql) => String(sql).replace(/\s+/g, " ").trim().toLowerCase();
const state = {};
const reset = () => {
  state.cart = { id: "cart1", user_id: "u1", coupon_code: null };
  state.cartItems = [{ id: "ci1", variant_id: "v1", quantity: 1, price: 1000 }];
  state.inventory = { v1: 10 };
  state.orders = [];
  state.orderItems = [];
  state.intents = new Map();
  state.locks = new Map();
};
reset();

// Row locks for "SELECT ... FOR UPDATE" on cod_advance_payments, released at commit / rollback.
const acquire = async (key) => {
  while (state.locks.has(key)) await state.locks.get(key).promise;
  let release;
  const promise = new Promise((resolve) => (release = resolve));
  state.locks.set(key, { promise });
  return () => {
    if (state.locks.get(key)?.promise === promise) state.locks.delete(key);
    release();
  };
};

const run = async (sql, p, conn) => {
  const t = norm(sql);
  if (t.includes("left join featured_drops")) return [[]]; // no members-only drops in these carts

  if (t.startsWith("select id, coupon_code from carts")) return [[{ id: state.cart.id, coupon_code: null }]];
  if (t.includes("from cart_items ci")) {
    return [
      state.cartItems.map((i) => ({
        id: i.id, variant_id: i.variant_id, quantity: i.quantity, price_snapshot: i.price, product_id: "p1",
        product_name: "Black Tee", product_mrp: i.price, product_image: null, size: "M", color: "Black",
        inventory: state.inventory[i.variant_id],
      })),
    ];
  }
  if (t.startsWith("insert into orders")) {
    state.orders.push({
      id: p[0], user_id: p[1], order_number: p[2], status: p[3], payment_method: p[4], payment_status: p[5],
      total_amount: p[10], advance_amount: 0, balance_due: 0, advance_payment_id: null,
    });
    return [{ affectedRows: 1 }];
  }
  if (t.startsWith("insert into order_items")) {
    state.orderItems.push({ order_id: p[1], variant_id: p[3], quantity: p[8] });
    return [{ affectedRows: 1 }];
  }
  if (t.startsWith("update product_variants set inventory = inventory - ?")) {
    if (state.inventory[p[1]] >= p[2]) {
      state.inventory[p[1]] -= p[0];
      return [{ affectedRows: 1 }];
    }
    return [{ affectedRows: 0 }];
  }
  if (t.startsWith("delete from cart_items where cart_id = ?")) {
    state.cartItems = [];
    return [{ affectedRows: 1 }];
  }
  if (t.startsWith("update carts set coupon_code = null")) return [{ affectedRows: 1 }];

  if (t.startsWith("update orders set advance_amount = ?")) {
    if (state.orders.some((o) => o.advance_payment_id === p[2])) {
      const dup = new Error("Duplicate entry");
      dup.code = "ER_DUP_ENTRY";
      dup.errno = 1062;
      throw dup;
    }
    const o = state.orders.find((x) => x.id === p[5]);
    Object.assign(o, { advance_amount: p[0], balance_due: p[1], advance_payment_id: p[2], payment_order_id: p[3], payment_id: p[4] });
    return [{ affectedRows: 1 }];
  }
  if (t.startsWith("select id, order_number, status, payment_method, payment_status, total_amount, advance_amount, balance_due from orders")) {
    return [state.orders.filter((o) => o.id === p[0])];
  }
  if (t.startsWith("select id from orders where advance_payment_id = ?")) {
    return [state.orders.filter((o) => o.advance_payment_id === p[0])];
  }

  if (t.startsWith("select 1 from cod_advance_payments")) return [[]];
  if (t.startsWith("insert into cod_advance_payments")) {
    state.intents.set(p[0], {
      razorpay_order_id: p[0], user_id: p[1], status: "created", total_amount: p[2], advance_amount: p[3],
      shipping_address: p[4], payment_id: null, order_id: null, refund_id: null, last_error: null,
    });
    return [{ affectedRows: 1 }];
  }
  if (t.startsWith("select * from cod_advance_payments where razorpay_order_id = ?")) {
    if (t.endsWith("for update") && conn) conn.locks.push(await acquire(p[0]));
    const row = state.intents.get(p[0]);
    return [row ? [{ ...row }] : []];
  }
  if (t.startsWith("select razorpay_order_id, status from cod_advance_payments")) {
    const row = state.intents.get(p[0]);
    return [row && row.user_id === p[1] ? [{ ...row }] : []];
  }
  if (t.startsWith("update cod_advance_payments set status = 'completed'")) {
    Object.assign(state.intents.get(p[2]), { status: "completed", payment_id: p[0], order_id: p[1] });
    return [{ affectedRows: 1 }];
  }
  if (t.startsWith("update cod_advance_payments set status = 'failed'")) {
    const row = state.intents.get(p[0]);
    if (row && row.user_id === p[1] && row.status === "created") row.status = "failed";
    return [{ affectedRows: 1 }];
  }
  if (t.startsWith("update cod_advance_payments set status = ?, payment_id = ?")) {
    const row = state.intents.get(p[4]);
    if (row && row.status !== "completed") Object.assign(row, { status: p[0], payment_id: p[1], refund_id: p[2] || row.refund_id, last_error: p[3] });
    return [{ affectedRows: 1 }];
  }
  if (t.includes("from addresses")) return [[]];

  // ---- order.service: cancel + status change of an existing order
  if (t.startsWith("select id, status, payment_method, payment_status, payment_id, total_amount from orders where id = ?")) {
    return [state.orders.filter((o) => o.id === p[0] && (p.length < 2 || o.user_id === p[1])).map((o) => ({ ...o }))];
  }
  if (t.startsWith("select 1 from order_cancellations") || t.startsWith("select 1 from return_requests")) return [[]];
  if (t.startsWith("select advance_amount, advance_payment_id from orders where id = ?")) {
    return [state.orders.filter((o) => o.id === p[0]).map((o) => ({ advance_amount: o.advance_amount, advance_payment_id: o.advance_payment_id }))];
  }
  if (t.startsWith("select variant_id, quantity from order_items where order_id = ?")) {
    return [state.orderItems.filter((i) => i.order_id === p[0])];
  }
  if (t.startsWith("update product_variants set inventory = inventory + ?")) {
    state.inventory[p[1]] += p[0];
    return [{ affectedRows: 1 }];
  }
  if (t.startsWith("update orders set status = 'cancelled'")) {
    state.orders.find((o) => o.id === p[0]).status = "Cancelled";
    return [{ affectedRows: 1 }];
  }
  if (t.startsWith("update orders set payment_status = ?, updated_at")) {
    state.orders.find((o) => o.id === p[1]).payment_status = p[0];
    return [{ affectedRows: 1 }];
  }
  if (t.startsWith("update orders set balance_due = 0")) {
    const o = state.orders.find((x) => x.id === p[0]);
    if (!t.includes("payment_method") || o.payment_method === "cod_partial") o.balance_due = 0;
    return [{ affectedRows: 1 }];
  }
  if (t.startsWith("select status, payment_method, payment_status from orders where id = ?")) {
    return [state.orders.filter((o) => o.id === p[0]).map((o) => ({ ...o }))];
  }
  if (t.startsWith("update orders set status = ?, payment_status = case")) {
    // Mirrors the SQL CASE: a delivered cod / partial-COD order becomes Paid.
    const o = state.orders.find((x) => x.id === p[2] && x.status === p[3]);
    if (!o) return [{ affectedRows: 0 }];
    const m = o.payment_method.toLowerCase();
    const ps = o.payment_status.toLowerCase();
    assert.ok(t.includes("lower(payment_method) = 'cod_partial' and lower(payment_status) = 'partial_paid'"));
    if (p[1] === "Delivered" && ((m === "cod" && ps === "pending") || (m === "cod_partial" && ps === "partial_paid"))) o.payment_status = "Paid";
    o.status = p[0];
    return [{ affectedRows: 1 }];
  }
  if (t.startsWith("select id, order_number, status, payment_status, total_amount, updated_at from orders where id = ?")) {
    return [state.orders.filter((o) => o.id === p[0])];
  }

  return [{ affectedRows: 0 }];
};

const makeConnection = () => {
  const conn = { locks: [] };
  const releaseLocks = () => conn.locks.splice(0).forEach((release) => release());
  Object.assign(conn, {
    beginTransaction: async () => {},
    commit: async () => releaseLocks(),
    rollback: async () => releaseLocks(),
    release: () => releaseLocks(),
    execute: (sql, p) => run(sql, p, conn),
  });
  return conn;
};

const sqlModule = path.resolve(__dirname, "../config/sql.js");
require.cache[sqlModule] = {
  id: sqlModule, filename: sqlModule, loaded: true,
  exports: { poolPromise: Promise.resolve({ getConnection: async () => makeConnection(), execute: (sql, p) => run(sql, p, null) }) },
};

require("../services/membership.service").priceLines = async (_c, _u, lines) => ({
  member: null, unitPrices: lines.map((l) => Number(l.price)), maxTotalDiscountPercent: null,
});
require("../services/inventory-history.service").recordVariantDelta = async () => {};
require("../services/order-email.service").sendOrderConfirmation = async () => ({ sent: true });
require("../services/audit.service").record = async () => {};

const razorpay = require("../services/razorpay.service");
const calls = { orders: [], refunds: [] };
let rzpSeq = 0;
razorpay.createOrder = async ({ amountRupees, notes }) => {
  calls.orders.push({ amountRupees, notes });
  rzpSeq += 1;
  return { id: `order_T${rzpSeq}`, amount: Math.round(amountRupees * 100), currency: "INR" };
};
razorpay.fetchPaymentRefunds = async (paymentId) => calls.refunds.filter((r) => r.paymentId === paymentId).map((r) => r.refund);
razorpay.refundPayment = async (paymentId, amountRupees, extra) => {
  const refund = { id: `rfnd_${calls.refunds.length + 1}`, status: "processed", amount: Math.round(amountRupees * 100), receipt: extra?.receipt };
  calls.refunds.push({ paymentId, amountRupees, refund });
  return refund;
};

require("../services/delivery-date.service").recordDelivered = async () => {};
require("../services/order-email.service").sendOrderStatusEmail = () => {};
const orderService = require("../services/order.service");
const partialCod = require("../services/partial-cod.service");
const controller = require("../controller/payment.controller");
const idempotency = require("../services/idempotency.service");

const sign = (orderId, paymentId) =>
  crypto.createHmac("sha256", "unit_secret").update(`${orderId}|${paymentId}`).digest("hex");

const address = { name: "Asha Rao", phone: "9876543210", pincode: "411001", address: "12 Park Street", city: "Pune", state: "Maharashtra" };

const call = async (handler, body, headers = {}) => {
  const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  await handler({ user: { id: "u1" }, body, headers, ip: "1.1.1.1", get: () => undefined }, res);
  return res;
};

test.beforeEach(() => {
  reset();
  calls.orders.length = 0;
  calls.refunds.length = 0;
  idempotency.clear();
  PARTIAL_COD.enabled = true;
});

// cart 1000 + shipping 49 + COD fee 29 (GST inside) = 1078 -> 15% = 161.70 -> advance 162, balance 916
test("start: the server prices the cart and opens a Razorpay order for the ADVANCE ONLY; no order exists", async () => {
  const res = await call(controller.startPartialCod, { shippingAddress: address, expectedTotal: 1078 });
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  assert.equal(res.body.payment.totalAmount, 1078);
  assert.equal(res.body.payment.advanceAmount, 162);
  assert.equal(res.body.payment.balanceDue, 916);
  assert.equal(res.body.payment.amount, 16200);
  assert.deepEqual(calls.orders.map((o) => o.amountRupees), [162]);
  assert.equal(state.orders.length, 0);
  assert.equal(state.intents.size, 1);
  assert.equal(state.inventory.v1, 10, "no stock is taken before payment");
});

test("start: a total the customer was not shown is refused (PRICE_CHANGED) and nothing is charged", async () => {
  const res = await call(controller.startPartialCod, { shippingAddress: address, expectedTotal: 999 });
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, "PRICE_CHANGED");
  assert.equal(res.body.currentTotal, 1078);
  assert.equal(calls.orders.length, 0);
});

test("start: amounts sent by the browser are ignored (an advance of 1 is not possible)", async () => {
  const res = await call(controller.startPartialCod, { shippingAddress: address, advanceAmount: 1, totalAmount: 10 });
  assert.equal(res.statusCode, 201);
  assert.equal(res.body.payment.advanceAmount, 162);
});

test("start: a bad address is a clear 400", async () => {
  const res = await call(controller.startPartialCod, { shippingAddress: { ...address, pincode: "12" } });
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, "ADDRESS_INVALID");
  assert.equal(calls.orders.length, 0);
});

test("verify: a forged signature creates nothing", async () => {
  const started = await partialCod.start({ userId: "u1", shippingAddress: address });
  const res = await call(controller.verifyPartialCod, {
    razorpay_order_id: started.razorpayOrderId,
    razorpay_payment_id: "pay_X",
    razorpay_signature: "0".repeat(64),
  });
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, "SIGNATURE_INVALID");
  assert.equal(state.orders.length, 0);
  assert.equal(state.intents.get(started.razorpayOrderId).status, "failed");
});

test("verify: a verified advance creates ONE cod_partial order (partial_paid, advance + balance), takes stock, clears the bag", async () => {
  const started = await partialCod.start({ userId: "u1", shippingAddress: address });
  const res = await call(controller.verifyPartialCod, {
    razorpay_order_id: started.razorpayOrderId,
    razorpay_payment_id: "pay_1",
    razorpay_signature: sign(started.razorpayOrderId, "pay_1"),
  });
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  assert.equal(res.body.order.advanceAmount, 162);
  assert.equal(res.body.order.balanceDue, 916);
  assert.equal(state.orders.length, 1);
  const order = state.orders[0];
  assert.equal(order.payment_method, "cod_partial");
  assert.equal(order.payment_status, "partial_paid");
  assert.equal(order.status, "Confirmed");
  assert.equal(order.total_amount, 1078);
  assert.equal(order.advance_amount, 162);
  assert.equal(order.balance_due, 916);
  assert.equal(order.advance_payment_id, "pay_1");
  assert.equal(state.inventory.v1, 9);
  assert.equal(state.cartItems.length, 0);
  assert.equal(state.intents.get(started.razorpayOrderId).status, "completed");
});

test("idempotent: double verify + webhook at the same time still make exactly one order", async () => {
  const started = await partialCod.start({ userId: "u1", shippingAddress: address });
  const body = {
    razorpay_order_id: started.razorpayOrderId,
    razorpay_payment_id: "pay_2",
    razorpay_signature: sign(started.razorpayOrderId, "pay_2"),
  };
  const [a, b, hook] = await Promise.all([
    call(controller.verifyPartialCod, body),
    call(controller.verifyPartialCod, body),
    partialCod.settleWebhookPayment({ razorpayOrderId: started.razorpayOrderId, paymentId: "pay_2", amountPaise: 16200 }),
  ]);
  assert.equal(state.orders.length, 1);
  assert.equal(a.body.order.id, state.orders[0].id);
  assert.equal(b.body.order.id, state.orders[0].id);
  assert.equal(hook.handled, true);
  assert.equal(state.inventory.v1, 9, "stock taken once");
  assert.equal(calls.refunds.length, 0);

  // a refresh that sends it again later
  const again = await call(controller.verifyPartialCod, body);
  assert.equal(again.statusCode, 200);
  assert.equal(again.body.replayed, true);
  assert.equal(state.orders.length, 1);
});

test("bag changed while paying: no order, the advance is refunded once, a retry says so", async () => {
  const started = await partialCod.start({ userId: "u1", shippingAddress: address });
  state.cartItems[0].quantity = 2; // second tab added another piece
  const body = {
    razorpay_order_id: started.razorpayOrderId,
    razorpay_payment_id: "pay_3",
    razorpay_signature: sign(started.razorpayOrderId, "pay_3"),
  };
  const res = await call(controller.verifyPartialCod, body);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, "BAG_CHANGED");
  assert.match(res.body.message, /refunded/);
  assert.equal(state.orders.length, 0);
  assert.equal(calls.refunds.length, 1);
  assert.equal(calls.refunds[0].amountRupees, 162);
  assert.equal(state.intents.get(started.razorpayOrderId).status, "refunded");

  const again = await call(controller.verifyPartialCod, body);
  assert.equal(again.statusCode, 409);
  assert.equal(again.body.code, "ADVANCE_REFUNDED");
  assert.equal(calls.refunds.length, 1, "never refunded twice");
});

test("sold out while paying: no order and the advance is refunded", async () => {
  const started = await partialCod.start({ userId: "u1", shippingAddress: address });
  state.inventory.v1 = 0;
  const res = await call(controller.verifyPartialCod, {
    razorpay_order_id: started.razorpayOrderId,
    razorpay_payment_id: "pay_4",
    razorpay_signature: sign(started.razorpayOrderId, "pay_4"),
  });
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, "OUT_OF_STOCK");
  assert.equal(state.orders.length, 0);
  assert.equal(calls.refunds.length, 1);
});

test("webhook: a wrong amount is never turned into an order; an unknown Razorpay order falls through", async () => {
  const started = await partialCod.start({ userId: "u1", shippingAddress: address });
  const wrong = await partialCod.settleWebhookPayment({ razorpayOrderId: started.razorpayOrderId, paymentId: "pay_5", amountPaise: 100 });
  assert.equal(wrong.reason, "amount_mismatch");
  const unknown = await partialCod.settleWebhookPayment({ razorpayOrderId: "order_other", paymentId: "pay_6", amountPaise: 100 });
  assert.equal(unknown.reason, "unknown_order");
  assert.equal(state.orders.length, 0);
});

test("someone else's advance cannot be confirmed", async () => {
  const started = await partialCod.start({ userId: "u1", shippingAddress: address });
  const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  await controller.verifyPartialCod(
    {
      user: { id: "u2" },
      body: { razorpay_order_id: started.razorpayOrderId, razorpay_payment_id: "pay_7", razorpay_signature: sign(started.razorpayOrderId, "pay_7") },
      headers: {},
    },
    res
  );
  assert.equal(res.statusCode, 404);
  assert.equal(state.orders.length, 0);
});

test("plain COD cannot skip the advance while partial COD is on", async () => {
  await assert.rejects(
    orderService.createOrder({ userId: "u1", paymentMethod: "cod", shippingAddress: address }),
    (error) => error.code === "PARTIAL_COD_REQUIRED"
  );
  assert.equal(state.orders.length, 0);
});

test("switched off: start is refused and plain COD works again", async () => {
  PARTIAL_COD.enabled = false;
  const res = await call(controller.startPartialCod, { shippingAddress: address });
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, "PARTIAL_COD_DISABLED");
  const order = await orderService.createOrder({ userId: "u1", paymentMethod: "cod", shippingAddress: address });
  assert.equal(order.paymentMethod, "cod");
});

// ---- after the order exists --------------------------------------------------------------

const placeOne = async (paymentId) => {
  const started = await partialCod.start({ userId: "u1", shippingAddress: address });
  await partialCod.confirm({
    userId: "u1",
    razorpayOrderId: started.razorpayOrderId,
    razorpayPaymentId: paymentId,
    signature: sign(started.razorpayOrderId, paymentId),
  });
  return state.orders[0];
};

test("cancel before shipping: the ADVANCE (not the total) is refunded, stock returns, nothing left to collect", async () => {
  const order = await placeOne("pay_c1");
  const result = await orderService.cancelOrderById(order.id, { userId: "u1", reason: "Changed my mind" });
  assert.equal(calls.refunds.length, 1);
  assert.equal(calls.refunds[0].paymentId, "pay_c1");
  assert.equal(calls.refunds[0].amountRupees, 162);
  assert.equal(result.refundAmount, 162);
  assert.equal(order.status, "Cancelled");
  assert.equal(order.payment_status, "Refunded");
  assert.equal(order.balance_due, 0);
  assert.equal(state.inventory.v1, 10);

  // the customer sees "Cancelled", never the internal refund state
  assert.equal(orderService.customerView(order).payment_status, "Cancelled");
});

test("admin cancel works the same, and a shipped order cannot be cancelled", async () => {
  const order = await placeOne("pay_c2");
  order.status = "Shipped";
  await assert.rejects(orderService.cancelOrderById(order.id, { userId: "u1" }), (e) => e.code === "NOT_CANCELLABLE");
  order.status = "Packed";
  await orderService.cancelOrderById(order.id, { actorId: "admin1" });
  assert.equal(order.payment_status, "Refunded");
  assert.equal(calls.refunds[0].amountRupees, 162);
});

test("delivered: payment becomes Paid and the balance due drops to 0", async () => {
  const order = await placeOne("pay_d1");
  order.status = "Shipped";
  const result = await orderService.updateOrderStatus(order.id, "Delivered", "admin1");
  assert.equal(result.status, "Delivered");
  assert.equal(order.payment_status, "Paid");
  assert.equal(order.balance_due, 0);
  assert.equal(order.advance_amount, 162, "the advance stays on record");
});
