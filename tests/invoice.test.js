const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const sqlModule = path.resolve(__dirname, "../config/sql.js");
require.cache[sqlModule] = { id: sqlModule, filename: sqlModule, loaded: true, exports: { poolPromise: Promise.resolve({ execute: async () => [[]] }) } };

const invoice = require("../services/invoice.service");
const sellerConfig = require("../config/seller");
const { calculateOrderTotals } = require("../utils/pricing");

const seller = { legalName: "Kovenik Test Pvt Ltd", gstin: "24ABCDE1234F1Z5", address: "1 Test Road, Ahmedabad", state: "Gujarat", stateCode: "24", invoicePrefix: "KVN" };

const lines = [
  { product_name: "Oversized Black Tee", size: "M", color: "Black", quantity: 2, unit_price: 679 },
  { product_name: "Relaxed Joggers", size: "L", color: "Plum", quantity: 1, unit_price: 2999 },
];
const orderFrom = (mode, state = "Gujarat") => {
  const t = calculateOrderTotals(679 * 2 + 2999, 100, { mode, lines: lines.map((l) => ({ unitPrice: l.unit_price, quantity: l.quantity })) });
  return {
    id: "o1", order_number: "ARD-1", created_at: "2026-12-04T10:00:00Z", shipping_name: "Asha Rao", shipping_address: "12 Park St",
    shipping_city: "Surat", shipping_state: state, shipping_pincode: "395001",
    subtotal: t.subtotal, discount_amount: t.discountAmount, tax_amount: t.taxAmount, shipping_amount: t.shippingAmount,
    cod_fee: t.codFee, cod_fee_tax: t.codFeeTax, total_amount: t.totalAmount,
  };
};

test("intra-state sale splits GST into CGST + SGST; inter-state uses IGST", () => {
  const intra = invoice.buildInvoice({ order: orderFrom("inclusive", "Gujarat"), items: lines, seller, invoiceNumber: "KVN/2026-27/000001" });
  assert.ok(intra.lines.every((l) => l.igst === 0 && l.cgst > 0 && l.cgst + l.sgst > 0));
  assert.match(intra.supplyType, /CGST/);
  const inter = invoice.buildInvoice({ order: orderFrom("inclusive", "Maharashtra"), items: lines, seller, invoiceNumber: "x" });
  assert.ok(inter.lines.every((l) => l.cgst === 0 && l.sgst === 0 && l.igst > 0));
  assert.match(inter.supplyType, /IGST/);
});

test("each line carries HSN and the slab rate (5% under 2500 per piece, 18% above)", () => {
  const inv = invoice.buildInvoice({ order: orderFrom("inclusive"), items: lines, seller, invoiceNumber: "x" });
  assert.equal(inv.lines[0].hsn, "6109");
  assert.equal(inv.lines[1].hsn, "6103");
  assert.equal(inv.lines[0].ratePct, 5);
  assert.equal(inv.lines[1].ratePct, 18);
});

test("inclusive order: taxable value + GST adds back to the line price paid, and totals match the order", () => {
  const order = orderFrom("inclusive");
  const inv = invoice.buildInvoice({ order, items: lines, seller, invoiceNumber: "x" });
  const goodsPaid = Math.round((order.subtotal - order.discount_amount) * 100);
  const lineSum = Math.round(inv.lines.reduce((a, l) => a + l.total, 0) * 100);
  assert.equal(lineSum, goodsPaid);
  assert.equal(inv.totals.invoiceTotal, order.total_amount);
  assert.equal(Math.round(inv.totals.totalGst * 100), Math.round(order.tax_amount * 100));
});

test("an older order (GST added on top) is invoiced with its GST on top", () => {
  const order = orderFrom("exclusive");
  const inv = invoice.buildInvoice({ order, items: lines, seller, invoiceNumber: "x" });
  assert.equal(Math.round(inv.totals.totalGst * 100), Math.round(order.tax_amount * 100));
  const lineSum = Math.round(inv.lines.reduce((a, l) => a + l.total, 0) * 100);
  assert.equal(lineSum, Math.round((order.subtotal - order.discount_amount + order.tax_amount) * 100));
});

test("financial year runs April to March", () => {
  assert.equal(invoice.financialYear("2026-04-01T00:00:00Z"), "2026-27");
  assert.equal(invoice.financialYear("2027-03-31T10:00:00Z"), "2026-27");
  assert.equal(invoice.financialYear("2026-03-31T10:00:00Z"), "2025-26");
});

const fakeExecutor = (state) => ({
  async execute(sql, params) {
    const q = sql.replace(/\s+/g, " ").toLowerCase();
    if (q.startsWith("select invoice_number from orders")) return [[{ invoice_number: state.number }]];
    if (q.startsWith("insert into invoice_counters")) { state.counter += 1; return [{ affectedRows: 1 }]; }
    if (q.startsWith("select last_insert_id()")) return [[{ n: state.counter }]];
    if (q.startsWith("update orders set invoice_number")) { if (state.number) return [{ affectedRows: 0 }]; state.number = params[0]; return [{ affectedRows: 1 }]; }
    throw new Error("unexpected " + q);
  },
});

test("invoice numbers are consecutive per year and an order keeps the number it was given", async () => {
  const state = { number: null, counter: 6 };
  const ex = fakeExecutor(state);
  const first = await invoice.ensureInvoiceNumber(ex, { id: "o1", order_number: "ARD-1", created_at: "2026-12-04T10:00:00Z" }, seller);
  assert.equal(first.invoiceNumber, "KVN/2026-27/000007");
  assert.equal(first.provisional, false);
  const again = await invoice.ensureInvoiceNumber(ex, { id: "o1", order_number: "ARD-1", created_at: "2026-12-04T10:00:00Z" }, seller);
  assert.equal(again.invoiceNumber, "KVN/2026-27/000007");
  assert.equal(state.counter, 7); // the counter did not move for a repeat
});

test("until the invoice-series migration is applied the number is provisional (never a fake legal series)", async () => {
  const missing = { async execute() { const e = new Error("no table"); e.code = "ER_BAD_FIELD_ERROR"; throw e; } };
  const res = await invoice.ensureInvoiceNumber(missing, { id: "o1", order_number: "ARD-9", created_at: "2026-12-04T10:00:00Z" }, seller);
  assert.equal(res.provisional, true);
  assert.match(res.invoiceNumber, /PROV/);
});

test("seller config refuses to issue invoices without a valid GSTIN and the other required fields", () => {
  assert.deepEqual(sellerConfig.missingFields({ legalName: "", gstin: "", address: "", state: "", stateCode: "" }).length, 5);
  assert.deepEqual(sellerConfig.missingFields(seller), []);
  assert.ok(sellerConfig.missingFields({ ...seller, gstin: "NOTAGSTIN" }).includes("SELLER_GSTIN"));
});
