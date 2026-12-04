// Pricing and GST: integer paise, one rounding rule, GST per line by price slab, inclusive/exclusive switch.
const test = require("node:test");
const assert = require("node:assert/strict");

const {
  calculateOrderTotals,
  calculateCouponDiscount,
  splitPaise,
  gstOnPaise,
  toPaise,
  SHIPPING_FEE,
  COD_FEE,
} = require("../utils/pricing");
const { memberUnitPrice, capCouponDiscount } = require("../utils/membership-pricing");
const tax = require("../config/tax");
const refundCalc = require("../services/refund-calc.service");

const lines = (...pairs) => pairs.map(([unitPrice, quantity]) => ({ unitPrice, quantity }));
const sumRupees = (rows, key) => rows.reduce((a, r) => a + r[key], 0);

test("inclusive (default): GST is extracted, never added; total = goods + shipping", () => {
  const t = calculateOrderTotals(3312, 0, { lines: lines([679, 2], [849, 1], [1105, 1]) });
  assert.equal(t.gstMode, "inclusive");
  assert.equal(t.totalAmount, 3312 + SHIPPING_FEE);
  // 5% of each line, extracted: 1358 -> 64.67, 849 -> 40.43, 1105 -> 52.62
  assert.equal(t.taxAmount, 157.72);
  assert.equal(t.taxableValue, 3312 - 157.72);
  assert.equal(t.lines.length, 3);
});

test("exclusive: GST is added on top of the goods", () => {
  const t = calculateOrderTotals(1000, 0, { mode: "exclusive", lines: lines([1000, 1]) });
  assert.equal(t.taxAmount, 50);
  assert.equal(t.totalAmount, 1000 + 50 + SHIPPING_FEE);
  assert.equal(t.taxIncluded, false);
});

test("quantity above 1 multiplies the line, GST is computed on the line, not per unit", () => {
  const t = calculateOrderTotals(1999 * 3, 0, { lines: lines([1999, 3]) });
  assert.equal(t.subtotal, 5997);
  assert.equal(t.lines[0].grossPaise, 599700);
  assert.equal(t.lines[0].gstPaise, Math.round((599700 * 5) / 105));
});

test("slab boundary: the price of ONE piece picks the rate (<= 2500 -> 5%, above -> 18%)", () => {
  assert.equal(tax.rateForUnitPaise(toPaise(2500)), 5);
  assert.equal(tax.rateForUnitPaise(toPaise(2500.01)), 18);
  // two pieces at 2000 are still 5% each even though the line is 4000
  const cheap = calculateOrderTotals(4000, 0, { lines: lines([2000, 2]) });
  assert.equal(cheap.lines[0].ratePct, 5);
  const dear = calculateOrderTotals(2600, 0, { lines: lines([2600, 1]) });
  assert.equal(dear.lines[0].ratePct, 18);
  assert.equal(dear.taxAmount, Math.round((260000 * 18) / 118) / 100);
});

test("mixed rates in one cart are applied per line and added up", () => {
  const t = calculateOrderTotals(1000 + 3000, 0, { lines: lines([1000, 1], [3000, 1]) });
  const expected = Math.round((100000 * 5) / 105) + Math.round((300000 * 18) / 118);
  assert.equal(toPaise(t.taxAmount), expected);
});

test("coupon is shared over the lines to the paisa and GST follows the discounted value", () => {
  const t = calculateOrderTotals(2000, 333, { lines: lines([1000, 1], [1000, 1]) });
  assert.equal(sumRupees(t.lines.map((l) => ({ v: l.discountPaise })), "v"), 33300);
  assert.equal(t.discountAmount, 333);
  assert.equal(t.taxableAmount, 1667);
  assert.equal(t.totalAmount, 1667 + SHIPPING_FEE);
  // every line's net adds up to the order's goods value
  assert.equal(t.lines.reduce((a, l) => a + l.netPaise, 0), 166700);
});

test("a discount can never exceed the subtotal and never goes negative", () => {
  assert.equal(calculateOrderTotals(500, 900, { lines: lines([500, 1]) }).totalAmount, 0 + SHIPPING_FEE);
  assert.equal(calculateOrderTotals(500, -50, { lines: lines([500, 1]) }).discountAmount, 0);
});

test("member price + coupon stack, and the combined discount is capped against the list price", () => {
  const member = memberUnitPrice({ price: 1000, mrp: 1500, discountPercent: 15, maxTotalDiscountPercent: 60 });
  assert.equal(member, 850);
  const raw = calculateCouponDiscount({ discount_type: "percentage", discount_value: 50, max_discount: 0 }, 850 * 2);
  assert.equal(raw, 850);
  const capped = capCouponDiscount({ couponDiscount: raw, listSubtotal: 3000, payableSubtotal: 1700, maxTotalDiscountPercent: 60 });
  // list 3000, at most 60% off = 1800 total discount; 1300 already given, so only 500 more
  assert.equal(capped, 500);
  const t = calculateOrderTotals(1700, capped, { freeShipping: true, lines: lines([850, 2]) });
  assert.equal(t.totalAmount, 1200);
  assert.equal(t.shippingAmount, 0);
});

test("rounding: each line is rounded once (half up) and the order GST is the sum of the rounded lines", () => {
  // 3 lines of 33.33 -> each GST 1.5871... rounds to 1.59; three times = 4.77 (not round(4.7614)=4.76)
  const t = calculateOrderTotals(99.99, 0, { lines: lines([33.33, 1], [33.33, 1], [33.33, 1]) });
  const one = gstOnPaise(3333, 5, "inclusive");
  assert.equal(one, 159);
  assert.equal(toPaise(t.taxAmount), one * 3);
  // half-paisa case rounds up
  assert.equal(gstOnPaise(21, 5, "exclusive"), 1); // 1.05 paise -> 1
  assert.equal(gstOnPaise(30, 5, "exclusive"), 2); // 1.5 paise -> 2
});

test("paise arithmetic never leaks float noise (0.1 + 0.2 style sums)", () => {
  const t = calculateOrderTotals(0.1 + 0.2, 0, { lines: lines([0.1, 1], [0.2, 1]) });
  assert.equal(t.subtotal, 0.3);
  assert.equal(Number.isInteger(t.totalPaise), true);
  assert.equal(t.totalPaise, 30 + toPaise(SHIPPING_FEE));
});

test("splitPaise always adds up exactly", () => {
  for (let i = 0; i < 200; i += 1) {
    const total = Math.floor(Math.random() * 100000);
    const weights = Array.from({ length: 1 + (i % 6) }, () => 1 + Math.floor(Math.random() * 90000));
    assert.equal(splitPaise(total, weights).reduce((a, b) => a + b, 0), total);
  }
  assert.deepEqual(splitPaise(5, [0, 0]), [0, 0]);
});

test("shipping: flat fee for everyone, free for members, none on an empty cart", () => {
  assert.equal(calculateOrderTotals(100, 0, { lines: lines([100, 1]) }).shippingAmount, SHIPPING_FEE);
  assert.equal(calculateOrderTotals(100000, 0, { lines: lines([100000, 1]) }).shippingAmount, SHIPPING_FEE);
  assert.equal(calculateOrderTotals(100, 0, { freeShipping: true, lines: lines([100, 1]) }).shippingAmount, 0);
  const empty = calculateOrderTotals(0, 0, { lines: [] });
  assert.equal(empty.shippingAmount, 0);
  assert.equal(empty.totalAmount, 0);
});

test("COD fee is all-in under inclusive GST and has its GST added under exclusive", () => {
  const inc = calculateOrderTotals(1000, 0, { cod: true, lines: lines([1000, 1]) });
  assert.equal(inc.codFee, COD_FEE);
  assert.equal(inc.codFeeTax, 0);
  assert.equal(inc.totalAmount, 1000 + SHIPPING_FEE + COD_FEE);
  const exc = calculateOrderTotals(1000, 0, { cod: true, mode: "exclusive", lines: lines([1000, 1]) });
  assert.equal(exc.codFeeTax, 1.45);
  assert.equal(exc.totalAmount, 1000 + 50 + SHIPPING_FEE + COD_FEE + 1.45);
});

test("HSN comes from config by product kind, with a safe default", () => {
  assert.equal(tax.hsnFor("Oversized Black Tee"), "6109");
  assert.equal(tax.hsnFor("Heavy Hoodie"), "6110");
  assert.equal(tax.hsnFor("Relaxed Joggers"), "6103");
  assert.equal(tax.hsnFor("Something else"), tax.DEFAULT_HSN);
});

test("refunds: an inclusive-GST order refunds exactly what was paid for the goods, no GST on top", () => {
  const t = calculateOrderTotals(2000, 200, { lines: lines([1000, 2]) });
  const order = {
    subtotal: t.subtotal, discount_amount: t.discountAmount, tax_amount: t.taxAmount,
    shipping_amount: t.shippingAmount, cod_fee: t.codFee, cod_fee_tax: t.codFeeTax, total_amount: t.totalAmount,
  };
  const orderLines = [{ id: "l1", product_name: "Tee", unit_price: 1000, quantity: 2 }];
  const refund = refundCalc.computeRefund({ order, lines: orderLines, picks: [{ orderItemId: "l1", quantity: 2, offset: 0 }], includeShipping: true });
  assert.equal(refund.finalPaise, toPaise(t.totalAmount));
});

test("refunds: an old order with GST added on top is still refunded with its GST", () => {
  const t = calculateOrderTotals(2000, 200, { mode: "exclusive", lines: lines([1000, 2]) });
  const order = {
    subtotal: t.subtotal, discount_amount: t.discountAmount, tax_amount: t.taxAmount,
    shipping_amount: t.shippingAmount, cod_fee: t.codFee, cod_fee_tax: t.codFeeTax, total_amount: t.totalAmount,
  };
  const orderLines = [{ id: "l1", product_name: "Tee", unit_price: 1000, quantity: 2 }];
  const refund = refundCalc.computeRefund({ order, lines: orderLines, picks: [{ orderItemId: "l1", quantity: 2, offset: 0 }], includeShipping: true });
  assert.equal(refund.finalPaise, toPaise(t.totalAmount));
});
