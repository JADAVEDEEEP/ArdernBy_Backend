// GST configuration: the ONLY place tax rules live. Nothing else hard-codes a rate or a mode.
// ArdenBy/lib/tax-config.ts mirrors this file for the storefront (keep both in sync; a test checks it).
//
// *** Rates and HSN codes below are a starting point and MUST be confirmed by the business's CA
// *** before launch. Apparel rates changed on 22 Sep 2025 (GST 2.0); verify the current notification.

// "inclusive": display prices already contain GST. total = goods + shipping (+ COD fee).
//              GST is extracted per line: net * rate / (100 + rate).
// "exclusive": display prices exclude GST. GST is added on top: net * rate / 100.
// Single switch. Set GST_MODE=exclusive in the environment to flip it (frontend: NEXT_PUBLIC_GST_MODE).
const GST_MODE = String(process.env.GST_MODE || "inclusive").toLowerCase() === "exclusive" ? "exclusive" : "inclusive";

// Apparel slabs by the selling price of ONE piece (before any coupon). First slab whose
// maxUnitPrice (rupees, inclusive) is not exceeded wins. Rates are whole percents.
const APPAREL_SLABS = [
  { maxUnitPrice: 2500, ratePct: 5 },
  { maxUnitPrice: Infinity, ratePct: 18 },
];

// HSN code per product kind (matched against the category / product name, first match wins).
// Printed on invoices. 6109 = T-shirts, 6110 = sweaters/hoodies, 6105 = men's shirts,
// 6103 = men's trousers, 6203 = men's suits/trousers (woven), 6101 = jackets (knit).
const HSN_RULES = [
  { match: /hood|sweat|pullover|jumper/i, hsn: "6110" },
  { match: /jogger|trouser|pant|cargo|short|lower/i, hsn: "6103" },
  { match: /polo|shirt/i, hsn: "6105" },
  { match: /jacket|coat/i, hsn: "6101" },
  { match: /tee|t-shirt|tshirt|top|vest/i, hsn: "6109" },
];
const DEFAULT_HSN = "6109";

// GST rate on the COD handling fee (percent). Kept at the rate used before this change; confirm with the CA
// (a fee that is part of the supply normally follows the goods' rate).
const COD_FEE_GST_PCT = 5;

const rateForUnitPaise = (unitPaise) => {
  const rupees = Number(unitPaise) / 100;
  const slab = APPAREL_SLABS.find((s) => rupees <= s.maxUnitPrice);
  return slab ? slab.ratePct : APPAREL_SLABS[APPAREL_SLABS.length - 1].ratePct;
};

const hsnFor = (text) => {
  const rule = HSN_RULES.find((r) => r.match.test(String(text || "")));
  return rule ? rule.hsn : DEFAULT_HSN;
};

module.exports = { GST_MODE, APPAREL_SLABS, HSN_RULES, DEFAULT_HSN, COD_FEE_GST_PCT, rateForUnitPaise, hsnFor };
