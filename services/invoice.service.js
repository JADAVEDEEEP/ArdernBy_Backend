// GST tax invoice for an order. Pure `buildInvoice` (tested) + number assignment + loading.
//
// What it prints (Rule 46, CGST Rules): supplier name/address/GSTIN, invoice number and date, buyer name and
// address, place of supply, per line: description, HSN, quantity, taxable value, rate, CGST+SGST (same state)
// or IGST (other state), and the invoice total. Every amount is integer paise from the SAME per-line maths the
// order used (utils/pricing.js), so the invoice always agrees with what was charged.
//
// Invoice NUMBERS must be a consecutive series per financial year. That needs one database counter
// (scripts/sql/invoice_series.sql, NOT applied automatically). Until it is applied the number is derived from the
// order number and the invoice is marked `provisional: true` (do not issue it as a legal invoice).

const { poolPromise } = require("../config/sql");
const { calculateOrderTotals, toPaise, fromPaise } = require("../utils/pricing");
const { hsnFor } = require("../config/tax");
const { taxIsAdditive } = require("./refund-calc.service");
const sellerConfig = require("../config/seller");

const isMissingTable = (e) => Boolean(e) && (e.code === "ER_NO_SUCH_TABLE" || e.errno === 1146 || e.code === "ER_BAD_FIELD_ERROR");

// Indian financial year of a date: "2026-27" for Apr 2026 - Mar 2027.
const financialYear = (date) => {
  const d = new Date(date);
  const y = d.getUTCFullYear();
  const start = d.getUTCMonth() >= 3 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, "0")}`;
};

const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z]/g, "");

const buildInvoice = ({ order, items, seller, invoiceNumber, provisional = false }) => {
  const additive = taxIsAdditive(order);
  const mode = additive ? "exclusive" : "inclusive";
  const totals = calculateOrderTotals(Number(order.subtotal), Number(order.discount_amount), {
    mode,
    cod: Number(order.cod_fee) > 0,
    freeShipping: Number(order.shipping_amount) === 0,
    lines: items.map((i) => ({ unitPrice: Number(i.unit_price), quantity: Number(i.quantity) })),
  });

  const sameState = seller.stateCode && norm(order.shipping_state) === norm(seller.state);

  const lines = items.map((item, index) => {
    const t = totals.lines[index];
    const gst = t.gstPaise;
    const taxable = additive ? t.netPaise : t.netPaise - gst;
    const half = Math.floor(gst / 2);
    return {
      description: `${item.product_name}${item.size ? ` (${[item.size, item.color].filter(Boolean).join(" / ")})` : ""}`,
      hsn: hsnFor(item.product_name),
      quantity: Number(item.quantity),
      taxableValue: fromPaise(taxable),
      ratePct: t.ratePct,
      cgst: sameState ? fromPaise(half) : 0,
      sgst: sameState ? fromPaise(gst - half) : 0,
      igst: sameState ? 0 : fromPaise(gst),
      total: fromPaise(taxable + gst),
    };
  });

  const sum = (key) => lines.reduce((a, l) => a + toPaise(l[key]), 0);

  return {
    provisional,
    invoiceNumber,
    invoiceDate: new Date(order.created_at).toISOString().slice(0, 10),
    orderNumber: order.order_number,
    seller: {
      legalName: seller.legalName, gstin: seller.gstin, address: seller.address, state: seller.state, stateCode: seller.stateCode,
    },
    buyer: {
      name: order.shipping_name,
      address: [order.shipping_address, order.shipping_city, order.shipping_state, order.shipping_pincode].filter(Boolean).join(", "),
    },
    placeOfSupply: order.shipping_state,
    supplyType: sameState ? "intra-state (CGST + SGST)" : "inter-state (IGST)",
    lines,
    totals: {
      taxableValue: fromPaise(sum("taxableValue")),
      cgst: fromPaise(sum("cgst")),
      sgst: fromPaise(sum("sgst")),
      igst: fromPaise(sum("igst")),
      totalGst: fromPaise(lines.reduce((a, l) => a + toPaise(l.cgst) + toPaise(l.sgst) + toPaise(l.igst), 0)),
      // Charges that are not in the goods lines. Their GST treatment is a CA decision (see README).
      shipping: Number(order.shipping_amount),
      codFee: Number(order.cod_fee || 0) + Number(order.cod_fee_tax || 0),
      invoiceTotal: Number(order.total_amount),
    },
  };
};

// Consecutive number per financial year, assigned once and kept on the order.
// Returns { invoiceNumber, provisional }.
const ensureInvoiceNumber = async (executor, order, seller) => {
  const fallback = { invoiceNumber: `${seller.invoicePrefix}/PROV/${order.order_number}`, provisional: true };
  try {
    const [[existing]] = await executor.execute("SELECT invoice_number FROM orders WHERE id = ? LIMIT 1", [order.id]);
    if (existing && existing.invoice_number) return { invoiceNumber: existing.invoice_number, provisional: false };

    const fy = financialYear(order.created_at);
    await executor.execute(
      "INSERT INTO invoice_counters (financial_year, last_number) VALUES (?, LAST_INSERT_ID(1)) ON DUPLICATE KEY UPDATE last_number = LAST_INSERT_ID(last_number + 1)",
      [fy]
    );
    const [[{ n }]] = await executor.execute("SELECT LAST_INSERT_ID() AS n");
    const number = `${seller.invoicePrefix}/${fy}/${String(n).padStart(6, "0")}`;
    const [done] = await executor.execute("UPDATE orders SET invoice_number = ? WHERE id = ? AND invoice_number IS NULL", [number, order.id]);
    if (done.affectedRows === 0) {
      const [[again]] = await executor.execute("SELECT invoice_number FROM orders WHERE id = ? LIMIT 1", [order.id]);
      return { invoiceNumber: again.invoice_number, provisional: false };
    }
    return { invoiceNumber: number, provisional: false };
  } catch (error) {
    if (isMissingTable(error)) return fallback;
    throw error;
  }
};

const invoiceError = (message, statusCode, code) => Object.assign(new Error(message), { statusCode, code });

const getInvoiceForCustomer = async (userId, orderId) => {
  const s = sellerConfig.seller();
  const missing = sellerConfig.missingFields(s);
  if (missing.length) {
    throw invoiceError("Invoices are not available yet.", 503, "INVOICE_NOT_CONFIGURED");
  }

  const pool = await poolPromise;
  const [orders] = await pool.execute(
    `SELECT id, user_id, order_number, status, payment_method, payment_status, subtotal, shipping_amount, discount_amount,
            tax_amount, cod_fee, cod_fee_tax, total_amount, created_at, shipping_name, shipping_address, shipping_city,
            shipping_state, shipping_pincode
     FROM orders WHERE id = ? AND user_id = ? LIMIT 1`,
    [orderId, userId]
  );
  const order = orders[0];
  if (!order) throw invoiceError("Order not found.", 404, "NOT_FOUND");

  const collected = ["paid", "partially refunded", "refunded", "refund pending"].includes(String(order.payment_status).toLowerCase());
  const delivered = ["cod", "cod_partial"].includes(String(order.payment_method).toLowerCase()) && !["cancelled"].includes(String(order.status).toLowerCase());
  if (!collected && !delivered) throw invoiceError("An invoice is issued once the order is confirmed.", 409, "NOT_INVOICEABLE");
  if (String(order.status).toLowerCase() === "cancelled" && !collected) throw invoiceError("This order was cancelled.", 409, "CANCELLED");

  const [items] = await pool.execute(
    "SELECT product_name, size, color, quantity, unit_price FROM order_items WHERE order_id = ? ORDER BY created_at, id",
    [orderId]
  );

  const { invoiceNumber, provisional } = await ensureInvoiceNumber(pool, order, s);
  return buildInvoice({ order, items, seller: s, invoiceNumber, provisional });
};

module.exports = { buildInvoice, financialYear, ensureInvoiceNumber, getInvoiceForCustomer };
