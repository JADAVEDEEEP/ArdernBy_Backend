// Partial COD: cash on delivery with a small advance paid online first.
//
// The ONE place the advance rules live. The storefront reads them from
// GET /api/payments/partial-cod/config, and the server recomputes the advance
// from the cart for every payment, so changing a rule here changes both.
//
// Rules are checked in order; the first rule whose `max` is >= the order total wins.
//   flat:    advance = value rupees
//   percent: advance = value % of the order total
// The advance is rounded UP to a whole rupee and is never more than the total.
//
// When `enabled` is false, cash on delivery works as before (no advance, ₹3,000 limit).
// When it is true, every cash-on-delivery order needs the advance, and the ₹3,000 COD
// limit does not apply (the last rule covers any total).

const PARTIAL_COD = {
  enabled: true,
  rules: [
    { max: 999, type: "flat", value: 99 },
    { max: 2999, type: "percent", value: 15 },
    { max: Infinity, type: "percent", value: 25 },
  ],
};

const toPaise = (rupees) => Math.round(Number(rupees) * 100);

// Advance (in rupees) for an order total (in rupees).
const getAdvanceAmount = (total, config = PARTIAL_COD) => {
  const totalPaise = toPaise(total);
  if (!Number.isFinite(totalPaise) || totalPaise <= 0) return 0;

  const rule = config.rules.find((r) => total <= Number(r.max)) || config.rules[config.rules.length - 1];
  if (!rule) return 0;

  const rawPaise = rule.type === "percent" ? (totalPaise * Number(rule.value)) / 100 : toPaise(rule.value);
  // Round up to a whole rupee (100 paise), then never ask for more than the order total.
  const advancePaise = Math.min(Math.ceil(rawPaise / 100) * 100, totalPaise);
  return advancePaise / 100;
};

// What the storefront needs to draw the card. JSON has no Infinity, so "no upper limit" is null.
const publicConfig = (config = PARTIAL_COD) => ({
  enabled: Boolean(config.enabled),
  rules: config.rules.map((r) => ({
    max: Number.isFinite(Number(r.max)) ? Number(r.max) : null,
    type: r.type,
    value: Number(r.value),
  })),
});

module.exports = { PARTIAL_COD, getAdvanceAmount, publicConfig };
