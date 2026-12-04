// Seller identity printed on GST invoices. Everything comes from the environment: nothing is invented, and
// invoices are refused until the legally required fields are set.
//   SELLER_LEGAL_NAME, SELLER_GSTIN, SELLER_ADDRESS, SELLER_STATE (as on the GST certificate),
//   SELLER_STATE_CODE (2 digits, e.g. 24 for Gujarat), SELLER_PAN (optional), INVOICE_PREFIX (default KVN)
const clean = (v) => String(v || "").trim();

const GSTIN_RE = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

const seller = () => ({
  legalName: clean(process.env.SELLER_LEGAL_NAME),
  gstin: clean(process.env.SELLER_GSTIN).toUpperCase(),
  pan: clean(process.env.SELLER_PAN).toUpperCase(),
  address: clean(process.env.SELLER_ADDRESS),
  state: clean(process.env.SELLER_STATE),
  stateCode: clean(process.env.SELLER_STATE_CODE),
  invoicePrefix: clean(process.env.INVOICE_PREFIX) || "KVN",
});

// Which required fields are missing / malformed (empty list = ready to issue invoices).
const missingFields = (s = seller()) => {
  const missing = [];
  if (!s.legalName) missing.push("SELLER_LEGAL_NAME");
  if (!GSTIN_RE.test(s.gstin)) missing.push("SELLER_GSTIN");
  if (!s.address) missing.push("SELLER_ADDRESS");
  if (!s.state) missing.push("SELLER_STATE");
  if (!/^\d{2}$/.test(s.stateCode)) missing.push("SELLER_STATE_CODE");
  return missing;
};

module.exports = { seller, missingFields, GSTIN_RE };
