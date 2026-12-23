// These tests cover plain cash on delivery (the path used when partial COD is switched off).
require("../config/partial-cod").PARTIAL_COD.enabled = false;
// Checkout hardening: price/stock changes are announced (never silent), a repeated "place order" is safe,
// addresses are validated on the server, and nobody can order to someone else's saved address.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const sqlModule = path.resolve(__dirname, "../config/sql.js");

let cart = { price: 1000, quantity: 1, inventory: 50 };
const inserts = [];
// Saved member/coupon discount split per order (UPDATE orders SET member_discount, coupon_discount).
const splits = [];

const makeConnection = () => ({
  beginTransaction: async () => {},
  commit: async () => {},
  rollback: async () => {},
  release: () => {},
  execute: async (sql, params) => {
    const q = sql.replace(/\s+/g, " ").trim().toLowerCase();
    if (q.startsWith("select id, coupon_code from carts")) return [[{ id: "cart1", coupon_code: cart.coupon || null }]];
    if (q.includes("from coupons where code = ?")) {
      return [[{ code: "SAVE10", discount_type: "percentage", discount_value: 10, min_order: 0, max_discount: null, expiry: null, active: 1 }]];
    }
    if (q.startsWith("update orders set member_discount")) splits.push({ member: params[0], coupon: params[1] });
    if (q.includes("left join featured_drops")) return [[]]; // no members-only drops in these carts
    if (q.includes("from cart_items ci")) {
      return [[{ id: "ci1", variant_id: "v1", quantity: cart.quantity, price_snapshot: cart.price, product_id: "p1", product_name: "Black Tee", product_mrp: cart.price, product_image: null, size: "M", color: "Black", inventory: cart.inventory }]];
    }
    if (q.startsWith("insert into orders")) inserts.push({ params });
    return [{ affectedRows: 1 }];
  },
});

const addresses = {
  mine: { id: "mine", user_id: "u1", name: "Asha Rao", phone: "+91 98765 43210", pincode: "411001", address: "12 Park Street", city: "Pune", state: "Maharashtra" },
};

require.cache[sqlModule] = {
  id: sqlModule, filename: sqlModule, loaded: true,
  exports: {
    poolPromise: Promise.resolve({
      getConnection: async () => makeConnection(),
      execute: async (sql, params) => {
        const q = String(sql).replace(/\s+/g, " ").toLowerCase();
        if (q.includes("information_schema.columns")) return [[]];
        if (q.includes("from addresses") && q.includes("where id = ? and user_id = ?") || (q.includes("from addresses") && q.includes("id = ?") && q.includes("user_id = ?"))) {
          const row = addresses[params[0]];
          return [row && row.user_id === params[1] ? [row] : []];
        }
        return [[]];
      },
    }),
  },
};

const membership = require("../services/membership.service");
// cart.member: the customer is an active member (15% off the selling price).
membership.priceLines = async (_c, _u, lines) =>
  cart.member
    ? { member: { planName: "KOVENIK MEMBER", freeDelivery: true }, unitPrices: lines.map((l) => Number(l.price) * 0.85), maxTotalDiscountPercent: 60 }
    : { member: null, unitPrices: lines.map((l) => Number(l.price)), maxTotalDiscountPercent: null };
require("../services/inventory-history.service").recordVariantDelta = async () => {};
const orderService = require("../services/order.service");
const orderEmail = require("../services/order-email.service");
orderEmail.sendOrderConfirmation = async () => ({ sent: true });
const idempotency = require("../services/idempotency.service");
const controller = require("../controller/order.controller");

const goodAddress = { name: "Asha Rao", phone: "9876543210", pincode: "411001", address: "12 Park Street", city: "Pune", state: "Maharashtra" };
const place = (extra = {}) =>
  orderService.createOrder({ userId: "u1", paymentMethod: "cod", shippingAddress: goodAddress, ...extra });

const call = async (body, headers = {}) => {
  const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  await controller.createOrder({ user: { id: "u1" }, body, headers, ip: "1.1.1.1" }, res);
  return res;
};

test.beforeEach(() => {
  cart = { price: 1000, quantity: 1, inventory: 50 };
  inserts.length = 0;
  splits.length = 0;
  idempotency.clear();
});

// ---- membership and coupons never combine ----------------------------------------------

test("an active member with a coupon on the cart is refused at place-order; nothing is created", async () => {
  cart = { price: 1000, quantity: 1, inventory: 50, member: true, coupon: "SAVE10" };
  await assert.rejects(() => place(), (error) => {
    assert.equal(error.code, "MEMBER_COUPON_NOT_ALLOWED");
    assert.equal(error.statusCode, 400);
    assert.match(error.message, /Coupons can't be combined with membership discount\./);
    return true;
  });
  assert.equal(inserts.length, 0);
  const res = await call({ paymentMethod: "cod", shippingAddress: goodAddress });
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, "MEMBER_COUPON_NOT_ALLOWED");
});

test("member and coupon discounts are saved separately; a member's coupon_discount is always 0", async () => {
  cart = { price: 1000, quantity: 2, inventory: 50, member: true };
  const memberOrder = await place();
  assert.deepEqual(splits[0], { member: 300, coupon: 0 }); // 2 x (1000 - 850)
  assert.equal(memberOrder.totalAmount, 1700 + 29); // free member shipping + COD fee
  assert.ok(memberOrder.totalAmount >= 0);

  cart = { price: 1000, quantity: 2, inventory: 50, coupon: "SAVE10" };
  const couponOrder = await place();
  assert.deepEqual(splits[1], { member: 0, coupon: 200 });
  assert.equal(couponOrder.totalAmount, 1800 + 49 + 29);
});

// ---- price / stock changed mid-checkout -----------------------------------------------

test("a total that differs from what the customer was shown is refused with PRICE_CHANGED, nothing is created", async () => {
  cart.price = 1100; // the price went up after the page loaded
  await assert.rejects(() => place({ expectedTotal: 1000 + 49 + 29 }), (error) => {
    assert.equal(error.code, "PRICE_CHANGED");
    assert.equal(error.statusCode, 409);
    assert.equal(error.currentTotal, 1100 + 49 + 29);
    return true;
  });
  assert.equal(inserts.length, 0);
});

test("a matching expected total goes through; no expected total is also fine (server prices it either way)", async () => {
  const withExpected = await place({ expectedTotal: 1000 + 49 + 29 });
  assert.equal(withExpected.totalAmount, 1078);
  const without = await place();
  assert.equal(without.totalAmount, 1078);
  assert.equal(inserts.length, 2);
});

test("the client can never lower the price: a smaller expected total changes nothing server-side", async () => {
  await assert.rejects(() => place({ expectedTotal: 1 }), (error) => error.code === "PRICE_CHANGED");
  const order = await place();
  assert.equal(order.totalAmount, 1078);
});

test("out of stock is a clear 409 with the affected item and how many are left", async () => {
  cart = { price: 1000, quantity: 3, inventory: 1 };
  await assert.rejects(() => place(), (error) => {
    assert.equal(error.code, "OUT_OF_STOCK");
    assert.equal(error.statusCode, 409);
    assert.deepEqual(error.items, [{ name: "Black Tee", size: "M", color: "Black", requested: 3, available: 1 }]);
    assert.match(error.message, /no longer available/);
    return true;
  });
  assert.equal(inserts.length, 0);
});

// ---- controller: idempotency, address rules, ownership -------------------------------

test("the same Idempotency-Key places ONE order, however many times it is sent", async () => {
  const headers = { "idempotency-key": "key-12345678" };
  const first = await call({ paymentMethod: "cod", shippingAddress: goodAddress }, headers);
  const [second, third] = await Promise.all([
    call({ paymentMethod: "cod", shippingAddress: goodAddress }, headers),
    call({ paymentMethod: "cod", shippingAddress: goodAddress }, headers),
  ]);
  assert.equal(first.statusCode, 201);
  assert.equal(second.body.replayed, true);
  assert.equal(third.body.replayed, true);
  assert.equal(second.body.order.id, first.body.order.id);
  assert.equal(inserts.length, 1);
});

test("different keys are different orders; a failed attempt does not burn its key", async () => {
  cart.inventory = 0;
  const failed = await call({ paymentMethod: "cod", shippingAddress: goodAddress }, { "idempotency-key": "retry-key-1" });
  assert.equal(failed.statusCode, 409);
  assert.equal(failed.body.code, "OUT_OF_STOCK");
  assert.equal(failed.body.items[0].available, 0);
  cart.inventory = 10;
  const retried = await call({ paymentMethod: "cod", shippingAddress: goodAddress }, { "idempotency-key": "retry-key-1" });
  assert.equal(retried.statusCode, 201);
});

test("a malformed idempotency key is rejected", async () => {
  const res = await call({ paymentMethod: "cod", shippingAddress: goodAddress }, { "idempotency-key": "x" });
  assert.equal(res.statusCode, 400);
});

test("price change comes back to the browser as 409 + PRICE_CHANGED + the new total", async () => {
  cart.price = 1200;
  const res = await call({ paymentMethod: "cod", shippingAddress: goodAddress, expectedTotal: 1078 });
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, "PRICE_CHANGED");
  assert.equal(res.body.currentTotal, 1200 + 49 + 29);
});

test("server-side address rules: 10-digit Indian mobile, 6-digit pincode, real name, no junk", async () => {
  const bad = [
    [{ ...goodAddress, phone: "12345" }, /10-digit/],
    [{ ...goodAddress, phone: "5876543210" }, /10-digit/], // Indian mobiles start 6-9
    [{ ...goodAddress, pincode: "0123" }, /pincode/i],
    [{ ...goodAddress, name: "A" }, /name/i],
    [{ ...goodAddress, name: "<script>alert(1)</script>" }, /name/i],
    [{ ...goodAddress, address: "x" }, /house no|street/i],
    [{ ...goodAddress, city: "" }, /city/i],
  ];
  for (const [address, message] of bad) {
    const res = await call({ paymentMethod: "cod", shippingAddress: address });
    assert.equal(res.statusCode, 400, JSON.stringify(address));
    assert.match(res.body.message, message);
  }
  assert.equal(inserts.length, 0);
});

test("phone formats are normalised before they are stored", async () => {
  const res = await call({ paymentMethod: "cod", shippingAddress: { ...goodAddress, phone: "+91 98765-43210" } });
  assert.equal(res.statusCode, 201);
  assert.ok(inserts[0].params.includes("9876543210"));
});

test("addressId must belong to the signed-in customer (no IDOR)", async () => {
  const mine = await call({ paymentMethod: "cod", addressId: "mine" });
  assert.equal(mine.statusCode, 201, JSON.stringify(mine.body));
  const stranger = await call({ paymentMethod: "cod", addressId: "someone-elses" });
  assert.equal(stranger.statusCode, 404);
  assert.equal(inserts.length, 1);
});
