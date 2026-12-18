// Single source of truth for order pricing.
// Mirrors ArdenBy/lib/pricing.ts — keep both in sync.

// TEMPORARY shipping rule (until the Shiprocket integration): a flat fee per order for
// everyone, free for an ACTIVE KOVENIK member (old Gold terms included). No minimum order
// value and no free-shipping threshold. Membership is decided by the backend only.
const SHIPPING_FEE = 49;
const { GST_MODE, COD_FEE_GST_PCT, rateForUnitPaise } = require("../config/tax");
// Legacy: the base apparel rate, only for old read-outs (settings). Per-line rates come from config/tax.js.
const GST_RATE = 0.05;

// Cash on delivery: a flat handling fee (plus GST) on COD orders only, and COD is
// offered only while the goods value (after any coupon, before GST / shipping / this
// fee) is at most COD_MAX_ORDER_VALUE. The fee is never refunded on a return.
const COD_FEE = 29;
const COD_MAX_ORDER_VALUE = 3000;
const COD_LIMIT_MESSAGE =
  "COD is available only for orders up to ₹3,000. Please choose online payment.";

const roundMoney = (value) =>
  Math.round((Number.isFinite(value) ? value : 0) * 100) / 100;

// The ONE rounding rule for customer-facing rupee amounts (member unit prices, coupon
// discounts, GST): whole rupees, half rounds up. Mirrored by roundRupee in
// ArdenBy/lib/pricing.ts so the cart, the summary and the order always agree.
const roundRupee = (value) => Math.round(Number.isFinite(value) ? value : 0);

// Coupon discount for a given subtotal. Assumes the coupon is already
// verified as active / unexpired / min_order satisfied.
const calculateCouponDiscount = (coupon, subtotal) => {
  const type = String(coupon.discount_type || "").toLowerCase();
  let discount = 0;

  if (type === "percentage") {
    discount = (subtotal * Number(coupon.discount_value)) / 100;

    // The column defaults to 0, which means "no cap" (same as NULL).
    const cap = Number(coupon.max_discount);
    if (coupon.max_discount != null && Number.isFinite(cap) && cap > 0) {
      discount = Math.min(discount, cap);
    }
  } else if (type === "flat") {
    discount = Number(coupon.discount_value);
  } else {
    throw new Error("Invalid discount type.");
  }

  return roundRupee(Math.max(0, Math.min(discount, subtotal)));
};

// COD is allowed while the goods value (taxable amount) is within the limit.
const isCodAllowed = (taxableAmount) => roundMoney(taxableAmount) <= COD_MAX_ORDER_VALUE;

// ---------------------------------------------------------------------------
// MONEY RULES (all amounts are integer PAISE inside; the public numbers are rupees)
//
//   rounding: every amount is rounded ONCE, at the line where it arises, half rounds up
//             (Math.round on non-negative paise). Order totals are plain sums of those
//             rounded parts, so nothing is rounded twice and nothing is a paisa out.
//   coupon:   the order discount is shared across lines in proportion to their gross
//             value (largest remainder: the shares always add up to the discount).
//   GST:      per line, by the slab of that piece's selling price (config/tax.js).
//             inclusive: gst = net * r / (100 + r)      (already inside the price)
//             exclusive: gst = net * r / 100            (added on top)
//   total:    inclusive = goods(net) + shipping + COD fee
//             exclusive = goods(net) + GST + shipping + COD fee + GST on the COD fee
//
// `lines` = [{ unitPrice (rupees), quantity }]. Without lines the cart is treated as one
// piece per rupee amount at the lowest slab (only the legacy callers without line data).
// ---------------------------------------------------------------------------

const toPaise = (rupees) => Math.round((Number.isFinite(Number(rupees)) ? Number(rupees) : 0) * 100);
const fromPaise = (paise) => paise / 100;

// Splits `total` paise over `weights` so the parts add up exactly (largest remainder).
const splitPaise = (total, weights) => {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum <= 0 || total <= 0) return weights.map(() => 0);
  const exact = weights.map((w) => (total * w) / sum);
  const parts = exact.map(Math.floor);
  let left = total - parts.reduce((a, b) => a + b, 0);
  exact
    .map((value, index) => ({ index, rest: value - Math.floor(value) }))
    .sort((a, b) => b.rest - a.rest || a.index - b.index)
    .forEach(({ index }) => {
      if (left > 0) {
        parts[index] += 1;
        left -= 1;
      }
    });
  return parts;
};

const gstOnPaise = (netPaise, ratePct, mode = GST_MODE) =>
  mode === "exclusive"
    ? Math.round((netPaise * ratePct) / 100)
    : Math.round((netPaise * ratePct) / (100 + ratePct));

// subtotal - couponDiscount = goods value the customer pays for (taxableAmount, kept for the COD limit rule).
// shipping is a flat fee unless options.freeShipping (active member) waives it.
// options.cod adds the COD handling fee (never on prepaid orders).
// options.mode overrides GST_MODE (tests only).
const calculateOrderTotals = (subtotal, couponDiscount = 0, options = {}) => {
  const mode = options.mode === "exclusive" || options.mode === "inclusive" ? options.mode : GST_MODE;

  const lineInputs =
    Array.isArray(options.lines) && options.lines.length > 0
      ? options.lines.map((l) => ({ unitPaise: toPaise(l.unitPrice), quantity: Math.max(0, Math.floor(Number(l.quantity) || 0)) }))
      : [{ unitPaise: toPaise(subtotal), quantity: 1 }];

  const grossLines = lineInputs.map((l) => l.unitPaise * l.quantity);
  const subtotalPaise = grossLines.reduce((a, b) => a + b, 0);
  const discountPaise = Math.max(0, Math.min(toPaise(couponDiscount), subtotalPaise));
  const shares = splitPaise(discountPaise, grossLines);

  const lines = lineInputs.map((l, i) => {
    const netPaise = grossLines[i] - shares[i];
    const ratePct = options.lines ? rateForUnitPaise(l.unitPaise) : rateForUnitPaise(0);
    const gstPaise = gstOnPaise(netPaise, ratePct, mode);
    return { grossPaise: grossLines[i], discountPaise: shares[i], netPaise, ratePct, gstPaise };
  });

  const netPaise = subtotalPaise - discountPaise;
  const taxPaise = lines.reduce((a, l) => a + l.gstPaise, 0);
  const shippingPaise = subtotalPaise === 0 || options.freeShipping === true ? 0 : toPaise(SHIPPING_FEE);
  const codFeePaise = options.cod === true && subtotalPaise > 0 ? toPaise(COD_FEE) : 0;
  // Exclusive: GST on the fee is added on top. Inclusive: the fee is all-in, so nothing is added.
  const codFeeTaxPaise = mode === "exclusive" ? Math.round((codFeePaise * COD_FEE_GST_PCT) / 100) : 0;
  const addedTaxPaise = mode === "exclusive" ? taxPaise : 0;
  // Never below zero, whatever the discounts.
  const totalPaise = Math.max(0, netPaise + addedTaxPaise + shippingPaise + codFeePaise + codFeeTaxPaise);

  return {
    gstMode: mode,
    taxIncluded: mode === "inclusive",
    subtotal: fromPaise(subtotalPaise),
    discountAmount: fromPaise(discountPaise),
    taxableAmount: fromPaise(netPaise),
    // Goods value without GST (what the invoice calls the taxable value).
    taxableValue: fromPaise(mode === "inclusive" ? netPaise - taxPaise : netPaise),
    shippingAmount: fromPaise(shippingPaise),
    taxAmount: fromPaise(taxPaise),
    codFee: fromPaise(codFeePaise),
    codFeeTax: fromPaise(codFeeTaxPaise),
    totalAmount: fromPaise(totalPaise),
    totalPaise,
    lines: lines.map((l) => ({ ...l, ratePct: l.ratePct })),
  };
};

module.exports = {
  GST_MODE,
  toPaise,
  fromPaise,
  splitPaise,
  gstOnPaise,
  SHIPPING_FEE,
  GST_RATE,
  COD_FEE,
  COD_MAX_ORDER_VALUE,
  COD_LIMIT_MESSAGE,
  isCodAllowed,
  roundMoney,
  roundRupee,
  calculateCouponDiscount,
  calculateOrderTotals,
};
