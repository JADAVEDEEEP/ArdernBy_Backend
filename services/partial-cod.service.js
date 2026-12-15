const crypto = require("crypto");
const { poolPromise } = require("../config/sql");
const razorpay = require("./razorpay.service");
const orderService = require("./order.service");
const orderEmail = require("./order-email.service");
const audit = require("./audit.service");
const { PARTIAL_COD, getAdvanceAmount } = require("../config/partial-cod");

// ==========================================
// PARTIAL COD (advance payment, rest in cash on delivery)
//
//   1. start     The server prices the customer's cart itself, works out the
//                advance (config/partial-cod.js) and opens a Razorpay order for
//                the ADVANCE ONLY. One row in cod_advance_payments remembers the
//                total, the advance and the address. No order exists yet.
//   2. confirm   The browser sends Razorpay's answer. The signature is checked
//                on the server; only then is the order created (finalize).
//   3. finalize  One transaction: lock the advance row, price the cart again,
//                insert the order (cod_partial / partial_paid), take stock,
//                clear the cart. Called by the browser, the webhook and the
//                background check; whichever comes first creates the order and
//                the others get the same order back. The UNIQUE key on
//                orders.advance_payment_id makes a second order impossible.
//
// If the payment went through but the order can no longer be created (the bag
// changed, an item sold out), the advance is refunded and no order is created.
// A failed or closed payment creates nothing; the customer can simply try again.
// ==========================================

const METHOD = "cod_partial";
const PARTIAL_PAID = "partial_paid";

const toPaise = (rupees) => Math.round(Number(rupees) * 100);
const fromPaise = (paise) => Math.round(paise) / 100;
const rupeeText = (rupees) => "₹" + Number(rupees).toLocaleString("en-IN", { maximumFractionDigits: 2 });

const httpError = (statusCode, message, code, extra = {}) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  if (code) error.code = code;
  Object.assign(error, extra);
  return error;
};

const isMissingSchema = (error) =>
  Boolean(error) &&
  (error.code === "ER_NO_SUCH_TABLE" || error.errno === 1146 || error.code === "ER_BAD_FIELD_ERROR" || error.errno === 1054);

const NOT_READY = () =>
  httpError(503, "Cash on delivery with advance is not available yet. Please pay online.", "DB_UPDATE_REQUIRED");

// A failure that means "this order cannot be created from this payment" (the bag
// changed, sold out, empty cart, coupon limit...). Anything else (database down,
// timeouts) is temporary: the payment is kept and finalize is tried again later.
const isBusinessFailure = (error) =>
  Boolean(error) &&
  ((error.statusCode >= 400 && error.statusCode < 500) ||
    /^(Cart not found|Cart is empty|Unable to update inventory)/.test(error.message || "") ||
    /coupon/i.test(error.message || ""));

const quoteFor = async (connection, userId) => orderService.quoteCart(connection, userId, { isOnline: false });

const publicSummary = (totalAmount, advanceAmount) => ({
  totalAmount: Number(totalAmount),
  advanceAmount: Number(advanceAmount),
  balanceDue: fromPaise(toPaise(totalAmount) - toPaise(advanceAmount)),
});

// ------------------------------------------
// 1. START: price the cart, open a Razorpay order for the advance
// ------------------------------------------

const start = async ({ userId, shippingAddress, expectedTotal = null }) => {
  if (!PARTIAL_COD.enabled) {
    throw httpError(400, "Cash on delivery with advance is switched off.", "PARTIAL_COD_DISABLED");
  }
  if (!razorpay.isConfigured()) {
    throw httpError(503, "Online payment is temporarily unavailable, so the advance cannot be paid right now.", "PAYMENTS_UNAVAILABLE");
  }

  const pool = await poolPromise;

  // Price the cart in a short read-only transaction (quoteCart locks the cart row).
  const connection = await pool.getConnection();
  let quote;
  try {
    await connection.beginTransaction();
    quote = await quoteFor(connection, userId);
  } finally {
    try {
      await connection.rollback();
    } catch (_) {}
    connection.release();
  }

  const totalAmount = Number(quote.totalAmount);

  // Same "you were shown something else" rule as a normal order.
  if (expectedTotal != null && Number.isFinite(Number(expectedTotal)) && toPaise(expectedTotal) !== toPaise(totalAmount)) {
    throw httpError(
      409,
      "Prices in your bag changed while you were checking out. Please review the updated total and place your order again.",
      "PRICE_CHANGED",
      { currentTotal: totalAmount }
    );
  }

  const advanceAmount = getAdvanceAmount(totalAmount);
  if (!(advanceAmount >= 1)) {
    throw httpError(400, "This order total is too small for cash on delivery with advance.", "ADVANCE_TOO_SMALL");
  }

  // Fail early (and cheaply) before the migration is applied.
  try {
    await pool.execute("SELECT 1 FROM cod_advance_payments LIMIT 1");
  } catch (error) {
    if (isMissingSchema(error)) throw NOT_READY();
    throw error;
  }

  const rzpOrder = await razorpay.createOrder({
    amountRupees: advanceAmount,
    receipt: `adv_${crypto.randomBytes(8).toString("hex")}`,
    notes: { kind: "cod_advance", user_id: userId, order_total: String(totalAmount) },
  });

  if (Number(rzpOrder.amount) !== toPaise(advanceAmount)) {
    throw httpError(502, "The payment could not be prepared. Please try again.", "ADVANCE_AMOUNT_MISMATCH");
  }

  await pool.execute(
    `
      INSERT INTO cod_advance_payments
        (razorpay_order_id, user_id, status, total_amount, advance_amount, shipping_address, created_at, updated_at)
      VALUES (?, ?, 'created', ?, ?, ?, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6))
    `,
    [rzpOrder.id, userId, totalAmount, advanceAmount, JSON.stringify(shippingAddress)]
  );

  return {
    keyId: razorpay.getCredentials().keyId,
    razorpayOrderId: rzpOrder.id,
    amount: rzpOrder.amount,
    currency: rzpOrder.currency,
    ...publicSummary(totalAmount, advanceAmount),
  };
};

// ------------------------------------------
// REFUND an advance that could not become an order
// ------------------------------------------

// Idempotent: the refund carries a receipt unique to this advance, so a retry
// (or the webhook and the browser both failing the same payment) adopts the
// refund that already exists instead of making a second one.
const refundAdvance = async (intent, paymentId, reason) => {
  const pool = await poolPromise;
  const key = `advref_${intent.razorpay_order_id}`.slice(0, 40);
  let status = "refund_failed";
  let refundId = null;

  try {
    const existing = await razorpay.fetchPaymentRefunds(paymentId);
    const mine = (existing || []).find(
      (r) => (r.receipt === key || r.notes?.ref === key) && String(r.status).toLowerCase() !== "failed"
    );
    const refund = mine || (await razorpay.refundPayment(paymentId, intent.advance_amount, { receipt: key, notes: { ref: key } }));
    refundId = refund?.id || null;
    const state = String(refund?.status || "").toLowerCase();
    status = state === "processed" ? "refunded" : state === "failed" ? "refund_failed" : "refund_pending";
  } catch (error) {
    console.error(
      "ADVANCE REFUND FAILED - refund it by hand in the Razorpay dashboard | razorpay order:",
      intent.razorpay_order_id,
      "| payment:",
      paymentId,
      "|",
      razorpay.describeError(error)
    );
  }

  await pool.execute(
    `
      UPDATE cod_advance_payments
      SET status = ?, payment_id = ?, refund_id = COALESCE(?, refund_id), last_error = ?, updated_at = UTC_TIMESTAMP(6)
      WHERE razorpay_order_id = ?
        AND status <> 'completed'
    `,
    [status, paymentId, refundId, String(reason || "").slice(0, 255), intent.razorpay_order_id]
  );

  return status;
};

const refundedMessage = (reason, intent, refundStatus) =>
  refundStatus === "refund_failed"
    ? `${reason} No order was placed. Your advance of ${rupeeText(intent.advance_amount)} will be refunded; our team has been alerted.`
    : `${reason} No order was placed and your advance of ${rupeeText(intent.advance_amount)} has been refunded (it can take 5-7 working days to show).`;

// ------------------------------------------
// 3. FINALIZE: verified payment -> order (exactly once)
// ------------------------------------------

const loadOrderSummary = async (executor, orderId) => {
  const [rows] = await executor.execute(
    `SELECT id, order_number, status, payment_method, payment_status, total_amount, advance_amount, balance_due
     FROM orders WHERE id = ? LIMIT 1`,
    [orderId]
  );
  const o = rows[0];
  if (!o) return null;
  return {
    id: o.id,
    orderNumber: o.order_number,
    status: o.status,
    paymentMethod: o.payment_method,
    paymentStatus: o.payment_status,
    totalAmount: Number(o.total_amount),
    advanceAmount: Number(o.advance_amount),
    balanceDue: Number(o.balance_due),
  };
};

// Returns { outcome: "placed" | "already_placed", order }.
// Throws a 409 (advance refunded) or a 503 (temporary: will be retried).
// `amountPaise` is checked when known (webhook / background check).
const finalize = async ({ razorpayOrderId, paymentId, amountPaise = null }) => {
  const pool = await poolPromise;
  const connection = await pool.getConnection();
  let intent = null;
  let created = null;

  try {
    await connection.beginTransaction();

    const [rows] = await connection.execute(
      "SELECT * FROM cod_advance_payments WHERE razorpay_order_id = ? LIMIT 1 FOR UPDATE",
      [razorpayOrderId]
    );
    intent = rows[0] || null;

    if (!intent) {
      await connection.rollback();
      return { outcome: "unknown" };
    }

    if (amountPaise != null && Number(amountPaise) !== toPaise(intent.advance_amount)) {
      await connection.rollback();
      console.warn("Advance amount mismatch | razorpay order:", razorpayOrderId, "| paid:", amountPaise);
      return { outcome: "amount_mismatch" };
    }

    if (intent.status === "completed") {
      await connection.rollback();
      if (intent.payment_id !== paymentId) {
        console.warn("SECOND PAYMENT on a completed advance needs a manual refund | razorpay order:", razorpayOrderId, "| extra payment:", paymentId);
      }
      return { outcome: "already_placed", order: await loadOrderSummary(pool, intent.order_id) };
    }

    if (["refunded", "refund_pending", "refund_failed"].includes(intent.status)) {
      await connection.rollback();
      throw httpError(409, refundedMessage(intent.last_error || "This payment could not be turned into an order.", intent, intent.status), "ADVANCE_REFUNDED");
    }

    const quote = await quoteFor(connection, intent.user_id);

    // The bag must still be exactly what the advance was worked out from.
    if (toPaise(quote.totalAmount) !== toPaise(intent.total_amount)) {
      throw httpError(409, "Your bag changed while you were paying.", "BAG_CHANGED", { currentTotal: Number(quote.totalAmount) });
    }

    const totalAmount = Number(intent.total_amount);
    const advanceAmount = Number(intent.advance_amount);
    const balanceDue = fromPaise(toPaise(totalAmount) - toPaise(advanceAmount));

    const { orderId, orderNumber } = await orderService.writeOrder(connection, {
      userId: intent.user_id,
      method: METHOD,
      quote,
      shippingAddress: JSON.parse(intent.shipping_address),
      status: "Confirmed",
      paymentStatus: PARTIAL_PAID,
      takeStock: true,
      clearCart: true,
    });

    await connection.execute(
      `
        UPDATE orders
        SET advance_amount = ?, balance_due = ?, advance_payment_id = ?, payment_order_id = ?, payment_id = ?,
            updated_at = UTC_TIMESTAMP(6)
        WHERE id = ?
      `,
      [advanceAmount, balanceDue, paymentId, razorpayOrderId, paymentId, orderId]
    );

    await connection.execute(
      `
        UPDATE cod_advance_payments
        SET status = 'completed', payment_id = ?, order_id = ?, last_error = NULL, updated_at = UTC_TIMESTAMP(6)
        WHERE razorpay_order_id = ?
      `,
      [paymentId, orderId, razorpayOrderId]
    );

    await connection.commit();
    created = { id: orderId, orderNumber, totalAmount, advanceAmount, balanceDue };
  } catch (error) {
    try {
      await connection.rollback();
    } catch (_) {}

    if (error.code === "ADVANCE_REFUNDED") throw error;

    // The same payment already made an order (another request won the race).
    if (error.code === "ER_DUP_ENTRY" || error.errno === 1062) {
      const [rows] = await pool.execute("SELECT id FROM orders WHERE advance_payment_id = ? LIMIT 1", [paymentId]);
      if (rows[0]) return { outcome: "already_placed", order: await loadOrderSummary(pool, rows[0].id) };
    }

    if (intent && isBusinessFailure(error)) {
      const reason = error.code === "BAG_CHANGED" ? "Your bag changed while you were paying." : error.message;
      const refundStatus = await refundAdvance(intent, paymentId, reason);
      throw httpError(409, refundedMessage(reason, intent, refundStatus), error.code || "ORDER_NOT_CREATED", {
        ...(error.items ? { items: error.items } : {}),
      });
    }

    if (isMissingSchema(error)) {
      console.error("Partial COD payment received but the database update is missing | razorpay order:", razorpayOrderId, "| payment:", paymentId);
    } else {
      console.error("Partial COD finalize failed (will retry) | razorpay order:", razorpayOrderId, "|", error.message);
    }
    // Temporary: the payment is safe and the background check finishes it (order or refund).
    throw httpError(
      503,
      "We received your advance but could not finish your order just yet. Please don't pay again: we'll confirm your order shortly, or refund the advance.",
      "ORDER_PENDING"
    );
  } finally {
    connection.release();
  }

  // After commit: never let these change the result.
  try {
    Promise.resolve(orderEmail.sendOrderConfirmation(created.id)).catch(() => {});
  } catch (_) {}
  try {
    await audit.record({
      actor: { id: intent.user_id, email: null, role: "customer", ip: null },
      action: "order.place",
      resourceType: "order",
      resourceId: created.id,
      after: {
        orderNumber: created.orderNumber,
        paymentMethod: METHOD,
        status: "Confirmed",
        paymentStatus: PARTIAL_PAID,
        totalAmount: created.totalAmount,
        advanceAmount: created.advanceAmount,
        balanceDue: created.balanceDue,
        advancePaymentId: paymentId,
      },
      dedupeKey: `order_place:${created.id}`,
    });
  } catch (_) {}

  return {
    outcome: "placed",
    order: {
      ...created,
      status: "Confirmed",
      paymentMethod: METHOD,
      paymentStatus: PARTIAL_PAID,
      estimatedDelivery: require("../utils/delivery-estimate").estimate(),
    },
  };
};

// ------------------------------------------
// 2. CONFIRM (browser): check the signature, then finalize
// ------------------------------------------

const loadOwnIntent = async (userId, razorpayOrderId) => {
  const pool = await poolPromise;
  try {
    const [rows] = await pool.execute(
      "SELECT razorpay_order_id, status FROM cod_advance_payments WHERE razorpay_order_id = ? AND user_id = ? LIMIT 1",
      [razorpayOrderId, userId]
    );
    return rows[0] || null;
  } catch (error) {
    if (isMissingSchema(error)) throw NOT_READY();
    throw error;
  }
};

const confirm = async ({ userId, razorpayOrderId, razorpayPaymentId, signature }) => {
  const intent = await loadOwnIntent(userId, razorpayOrderId);
  if (!intent) throw httpError(404, "This payment was not found. Please start again from checkout.", "ADVANCE_NOT_FOUND");

  // The browser's word is never enough: Razorpay signs order id + payment id with our secret.
  if (!razorpay.verifySignature({ razorpayOrderId, razorpayPaymentId, signature })) {
    await markFailed({ userId, razorpayOrderId });
    throw httpError(400, "We could not verify this payment, so no order was placed.", "SIGNATURE_INVALID");
  }

  const result = await finalize({ razorpayOrderId, paymentId: razorpayPaymentId });
  if (result.outcome === "unknown" || !result.order) {
    throw httpError(404, "This payment was not found. Please start again from checkout.", "ADVANCE_NOT_FOUND");
  }
  return { replayed: result.outcome === "already_placed", order: result.order };
};

// Window closed or payment failed: nothing to undo (no order exists). Recorded for
// support; a later successful payment of the same Razorpay order still finalizes.
const markFailed = async ({ userId, razorpayOrderId }) => {
  const pool = await poolPromise;
  try {
    await pool.execute(
      `UPDATE cod_advance_payments SET status = 'failed', updated_at = UTC_TIMESTAMP(6)
       WHERE razorpay_order_id = ? AND user_id = ? AND status = 'created'`,
      [razorpayOrderId, userId]
    );
  } catch (error) {
    if (!isMissingSchema(error)) throw error;
  }
  return { razorpayOrderId, status: "failed" };
};

// ------------------------------------------
// WEBHOOK (payment.captured / order.paid) and BACKGROUND CHECK
// ------------------------------------------

// The customer paid but never came back (closed the tab, lost signal).
const settleWebhookPayment = async ({ razorpayOrderId, paymentId, amountPaise }) => {
  if (!razorpayOrderId || !paymentId) return { handled: false, reason: "missing_ids" };
  try {
    const result = await finalize({ razorpayOrderId, paymentId, amountPaise });
    if (result.outcome === "unknown") return { handled: false, reason: "unknown_order" };
    if (result.outcome === "amount_mismatch") return { handled: false, reason: "amount_mismatch" };
    return { handled: true, outcome: result.outcome === "placed" ? "cod_partial_placed" : "already_placed" };
  } catch (error) {
    if (isMissingSchema(error)) return { handled: false, reason: "unknown_order" };
    if (error.statusCode === 409) return { handled: true, outcome: "advance_refunded" };
    throw error; // temporary: a 5xx makes Razorpay retry
  }
};

const PENDING_MIN_AGE_MINUTES = 3;
const GIVE_UP_HOURS = 24;

// Every few minutes: advances that were paid but never finalized (no browser
// verify, no webhook) are finished now - the order is created, or the advance is
// refunded. Old unpaid attempts are closed. Refunds that failed are retried.
const reconcile = async () => {
  const pool = await poolPromise;
  let rows;
  try {
    [rows] = await pool.execute(
      `
        SELECT razorpay_order_id, user_id, status, advance_amount, payment_id, created_at,
               (created_at < UTC_TIMESTAMP() - INTERVAL ? HOUR) AS too_old
        FROM cod_advance_payments
        WHERE status IN ('created', 'failed', 'refund_failed')
          AND created_at < UTC_TIMESTAMP() - INTERVAL ? MINUTE
          AND created_at > UTC_TIMESTAMP() - INTERVAL 7 DAY
        ORDER BY created_at ASC
        LIMIT 25
      `,
      [GIVE_UP_HOURS, PENDING_MIN_AGE_MINUTES]
    );
  } catch (error) {
    if (isMissingSchema(error)) return [];
    throw error;
  }

  const report = [];
  for (const row of rows) {
    try {
      if (row.status === "refund_failed") {
        const status = await refundAdvance(row, row.payment_id, "Refund retried by the background check.");
        report.push({ id: row.razorpay_order_id, outcome: status });
        continue;
      }

      const payments = await razorpay.fetchOrderPayments(row.razorpay_order_id);
      const captured = payments.find(
        (p) => p.status === "captured" && Number(p.amount) === toPaise(row.advance_amount)
      );

      if (captured) {
        try {
          const result = await finalize({ razorpayOrderId: row.razorpay_order_id, paymentId: captured.id, amountPaise: captured.amount });
          report.push({ id: row.razorpay_order_id, outcome: result.outcome });
        } catch (error) {
          // Still failing long after the payment: give the money back rather than hold it.
          if (error.code === "ORDER_PENDING" && Number(row.too_old)) {
            const [full] = await pool.execute("SELECT * FROM cod_advance_payments WHERE razorpay_order_id = ? LIMIT 1", [row.razorpay_order_id]);
            const status = await refundAdvance(full[0], captured.id, "We could not create your order in time.");
            report.push({ id: row.razorpay_order_id, outcome: status });
          } else {
            report.push({ id: row.razorpay_order_id, outcome: error.code || "error" });
          }
        }
        continue;
      }

      if (Number(row.too_old)) {
        await pool.execute(
          "UPDATE cod_advance_payments SET status = 'expired', updated_at = UTC_TIMESTAMP(6) WHERE razorpay_order_id = ? AND status IN ('created', 'failed')",
          [row.razorpay_order_id]
        );
        report.push({ id: row.razorpay_order_id, outcome: "expired" });
      }
    } catch (error) {
      console.error("Partial COD reconcile failed | razorpay order:", row.razorpay_order_id, "|", error.message);
    }
  }
  return report;
};

module.exports = {
  METHOD,
  PARTIAL_PAID,
  start,
  confirm,
  finalize,
  markFailed,
  settleWebhookPayment,
  reconcile,
  refundAdvance,
  isBusinessFailure,
};
