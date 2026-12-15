const paymentService = require("../services/payment.service");
const razorpay = require("../services/razorpay.service");
const refundRunner = require("../services/refund-runner.service");
const returnService = require("../services/return.service");
const cancellationService = require("../services/cancellation.service");
const { publicMessage } = require("../utils/public-error");
const { describeError } = require("../utils/safe-log");
const { captureException } = require("../utils/monitor");
const partialCod = require("../services/partial-cod.service");
const { publicConfig } = require("../config/partial-cod");
const addressService = require("../services/address.service");
const idempotency = require("../services/idempotency.service");
const { validateAddress, firstError } = require("../utils/address-validation");

const isText = (value) => typeof value === "string" && value.length > 0 && value.length <= 200;

const fail = (res, status, error, fallback) => {
  console.error("Payment error:", describeError(error));

  return res.status(status).json({
    success: false,
    message: publicMessage(error, fallback),
  });
};

const createRazorpayOrder = async (req, res) => {
  try {
    const { orderId } = req.body || {};

    if (!isText(orderId)) {
      return res.status(400).json({ success: false, message: "orderId is required." });
    }

    const payment = await paymentService.createPaymentOrder({
      userId: req.user.id,
      orderId,
    });

    return res.status(201).json({ success: true, payment });
  } catch (error) {
    return fail(res, 400, error, "Unable to start payment.");
  }
};

const verifyRazorpayPayment = async (req, res) => {
  try {
    const {
      orderId,
      razorpay_order_id: razorpayOrderId,
      razorpay_payment_id: razorpayPaymentId,
      razorpay_signature: signature,
    } = req.body || {};

    if (
      ![orderId, razorpayOrderId, razorpayPaymentId, signature].every(isText)
    ) {
      return res.status(400).json({
        success: false,
        message: "Incomplete payment details.",
      });
    }

    const result = await paymentService.verifyPayment({
      userId: req.user.id,
      orderId,
      razorpayOrderId,
      razorpayPaymentId,
      signature,
    });

    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    return fail(res, 400, error, "Payment verification failed.");
  }
};

const reportPaymentFailure = async (req, res) => {
  try {
    const { orderId } = req.body || {};

    if (!isText(orderId)) {
      return res.status(400).json({ success: false, message: "orderId is required." });
    }

    const result = await paymentService.markFailed({
      userId: req.user.id,
      orderId,
    });

    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    return fail(res, 400, error, "Unable to record payment result.");
  }
};

const syncRazorpayPayment = async (req, res) => {
  try {
    const { orderId } = req.body || {};

    if (!isText(orderId)) {
      return res.status(400).json({ success: false, message: "orderId is required." });
    }

    const result = await paymentService.syncPayment({
      userId: req.user.id,
      orderId,
    });

    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    return fail(res, 400, error, "Unable to check payment status.");
  }
};

// ==========================================
// PARTIAL COD (advance online, balance in cash)
// ==========================================

// Deliberate, customer-safe answers (price changed, out of stock, advance refunded...)
// keep their status, machine code and details so the checkout can act on them.
const failPartial = (res, error, fallback) => {
  if (error && typeof error.code === "string" && /^[A-Z_]+$/.test(error.code) && error.statusCode >= 400 && error.statusCode < 600) {
    if (error.statusCode >= 500) console.error("Partial COD:", describeError(error));
    return res.status(error.statusCode).json({
      success: false,
      code: error.code,
      message: publicMessage(error, fallback),
      ...(error.currentTotal != null ? { currentTotal: error.currentTotal } : {}),
      ...(Array.isArray(error.items) ? { items: error.items } : {}),
    });
  }
  return fail(res, 400, error, fallback);
};

// GET /api/payments/partial-cod/config - the advance rules the checkout card shows.
const partialCodConfig = (_req, res) => res.status(200).json({ success: true, config: publicConfig() });

// POST /api/payments/partial-cod/start  { addressId | shippingAddress, expectedTotal }
// Opens a Razorpay order for the ADVANCE ONLY. The server prices the cart itself;
// expectedTotal is only compared, never used.
const startPartialCod = async (req, res) => {
  try {
    const { addressId, shippingAddress, expectedTotal } = req.body || {};

    let rawAddress = shippingAddress;
    if (addressId != null) {
      if (typeof addressId !== "string" || addressId.length > 100) {
        return res.status(400).json({ success: false, message: "Shipping address is invalid." });
      }
      try {
        rawAddress = await addressService.getAddressById(req.user.id, addressId);
      } catch (_error) {
        return res.status(404).json({ success: false, message: "That address was not found. Please choose another." });
      }
    }
    if (!rawAddress || typeof rawAddress !== "object" || Array.isArray(rawAddress)) {
      return res.status(400).json({ success: false, message: "Shipping address is required." });
    }
    const { value: cleanAddress, errors } = validateAddress(rawAddress);
    if (firstError(errors)) {
      return res.status(400).json({ success: false, code: "ADDRESS_INVALID", message: firstError(errors), fields: errors });
    }

    if (expectedTotal != null && !Number.isFinite(Number(expectedTotal))) {
      return res.status(400).json({ success: false, message: "expectedTotal must be a number." });
    }

    const key = req.headers?.["idempotency-key"] || null;
    if (key != null && !idempotency.isValidKey(key)) {
      return res.status(400).json({ success: false, message: "Invalid idempotency key." });
    }
    const run = () => partialCod.start({ userId: req.user.id, shippingAddress: cleanAddress, expectedTotal: expectedTotal ?? null });
    // A double click or resend of the same attempt reuses the same Razorpay order.
    const { result } = key ? await idempotency.once(req.user.id, `advance:${key}`, run) : { result: await run() };

    return res.status(201).json({ success: true, payment: result });
  } catch (error) {
    return failPartial(res, error, "Unable to start the advance payment.");
  }
};

// POST /api/payments/partial-cod/verify  { razorpay_order_id, razorpay_payment_id, razorpay_signature }
// The order is created here, and only after the signature checks out.
const verifyPartialCod = async (req, res) => {
  try {
    const {
      razorpay_order_id: razorpayOrderId,
      razorpay_payment_id: razorpayPaymentId,
      razorpay_signature: signature,
    } = req.body || {};

    if (![razorpayOrderId, razorpayPaymentId, signature].every(isText)) {
      return res.status(400).json({ success: false, message: "Incomplete payment details." });
    }

    const { order, replayed } = await partialCod.confirm({ userId: req.user.id, razorpayOrderId, razorpayPaymentId, signature });
    return res.status(replayed ? 200 : 201).json({ success: true, replayed, order });
  } catch (error) {
    return failPartial(res, error, "Payment verification failed.");
  }
};

// POST /api/payments/partial-cod/failed  { razorpay_order_id }
const failPartialCod = async (req, res) => {
  try {
    const { razorpay_order_id: razorpayOrderId } = req.body || {};
    if (!isText(razorpayOrderId)) {
      return res.status(400).json({ success: false, message: "razorpay_order_id is required." });
    }
    const result = await partialCod.markFailed({ userId: req.user.id, razorpayOrderId });
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    return fail(res, 400, error, "Unable to record payment result.");
  }
};

// POST /api/payments/razorpay/webhook (public: authenticated by signature only).
const razorpayWebhook = async (req, res) => {
  if (!razorpay.isWebhookConfigured()) {
    console.error("Razorpay webhook received but RAZORPAY_WEBHOOK_SECRET is not set.");
    return res.status(503).json({ success: false, message: "Webhook is not configured." });
  }

  const signature = req.get("x-razorpay-signature");

  if (!razorpay.verifyWebhookSignature(req.rawBody, signature)) {
    console.warn("Razorpay webhook rejected: bad signature.");
    return res.status(400).json({ success: false, message: "Invalid signature." });
  }

  const event = req.body || {};
  const eventId = req.get("x-razorpay-event-id") || "n/a";

  // Refund results from Razorpay. Matched to OUR refunds by receipt key / refund id,
  // moved forward only (a completed refund never goes back), and repeated deliveries
  // change nothing (the e-mails are deduplicated too).
  if (event.event === "refund.processed" || event.event === "refund.failed") {
    const refund = event.payload?.refund?.entity;
    try {
      const outcome = await refundRunner.applyRefundEvent({
        refundId: refund?.id,
        receipt: refund?.receipt,
        status: event.event === "refund.failed" ? "failed" : refund?.status || "processed",
      });
      if (outcome.matched && outcome.changed) {
        if (outcome.table === "order_cancellations") await cancellationService.afterRefundChange(outcome.id);
        if (outcome.table === "return_requests") await returnService.afterRefundChange(outcome.id);
      }
      console.log("Razorpay webhook | event:", eventId, "|", event.event, "| refund:", refund?.id, "|", outcome.matched ? (outcome.changed ? "updated" : "already up to date") : outcome.reason);
      return res.status(200).json({ success: true, matched: Boolean(outcome.matched), changed: Boolean(outcome.changed) });
    } catch (error) {
      console.error("Razorpay refund webhook failed | event:", eventId, "|", error.message);
      return res.status(500).json({ success: false, message: "Could not process the event." });
    }
  }

  if (event.event === "payment.failed") {
    const failed = event.payload?.payment?.entity;
    try {
      const result = await paymentService.settleWebhookFailure({ razorpayOrderId: failed?.order_id, paymentId: failed?.id });
      console.log("Razorpay webhook | event:", eventId, "| payment.failed | order:", failed?.order_id, "|", result.outcome || result.reason);
      return res.status(200).json({ success: true, ...result });
    } catch (error) {
      console.error("Razorpay webhook failed | event:", eventId, "|", error.message);
    captureException(error, { where: "razorpay-webhook", requestId: req.id });
      return res.status(500).json({ success: false, message: "Could not process the event." });
    }
  }

  if (event.event !== "payment.captured" && event.event !== "order.paid") {
    // Valid and signed, just not something that changes an order here.
    return res.status(200).json({ success: true, ignored: event.event || null });
  }

  const payment = event.payload?.payment?.entity;

  try {
    const args = {
      razorpayOrderId: payment?.order_id,
      paymentId: payment?.id,
      amountPaise: payment?.amount,
    };
    let result = await paymentService.settleWebhookPayment(args);

    // Not a shop order: it may be a partial-COD advance (the order is created from it now).
    if (result.reason === "unknown_order") {
      result = await partialCod.settleWebhookPayment(args);
    }

    // Still unknown: it may be a membership purchase (same Razorpay account and webhook).
    if (result.reason === "unknown_order") {
      result = await require("../services/membership.service").settleWebhookPayment(args);
    }

    console.log(
      "Razorpay webhook | event:", eventId,
      "|", event.event,
      "| order:", payment?.order_id,
      "|", result.outcome || result.reason
    );

    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    // A 5xx makes Razorpay retry; settling is idempotent, so that is safe.
    console.error("Razorpay webhook failed | event:", eventId, "|", error.message);
    captureException(error, { where: "razorpay-webhook", requestId: req.id });
    return res.status(500).json({ success: false, message: "Could not process the event." });
  }
};

// RazorpayX payout results for COD refunds. Signed over the raw body with
// RAZORPAYX_WEBHOOK_SECRET; 503 until that is set, 400 on a bad signature. Only a
// "processed" payout ever marks a refund Refunded; repeats change nothing.
const PAYOUT_EVENTS = new Set([
  "payout.initiated",
  "payout.queued",
  "payout.pending",
  "payout.processed",
  "payout.updated",
  "payout.failed",
  "payout.reversed",
  "payout.rejected",
  "payout.creation_failed",
]);

const razorpayxWebhook = async (req, res) => {
  const razorpayx = require("../services/razorpayx.service");
  const codPayout = require("../services/cod-payout.service");

  if (!razorpayx.isWebhookConfigured()) {
    console.error("RazorpayX webhook received but RAZORPAYX_WEBHOOK_SECRET is not set.");
    return res.status(503).json({ success: false, message: "Webhook is not configured." });
  }
  if (!razorpayx.verifyWebhookSignature(req.rawBody, req.get("x-razorpay-signature"))) {
    console.warn("RazorpayX webhook rejected: bad signature.");
    return res.status(400).json({ success: false, message: "Invalid signature." });
  }

  const event = req.body || {};
  const eventId = req.get("x-razorpay-event-id") || "n/a";
  if (!PAYOUT_EVENTS.has(event.event)) {
    return res.status(200).json({ success: true, ignored: event.event || null });
  }

  try {
    const outcome = await codPayout.applyWebhookEvent(event);
    if (outcome.matched && outcome.changed) await returnService.afterRefundChange(outcome.id);
    console.log("RazorpayX webhook | event:", eventId, "|", event.event, "|", outcome.matched ? (outcome.changed ? "updated" : "already up to date") : outcome.reason);
    return res.status(200).json({ success: true, matched: Boolean(outcome.matched), changed: Boolean(outcome.changed) });
  } catch (error) {
    console.error("RazorpayX webhook failed | event:", eventId, "|", error.message);
    return res.status(500).json({ success: false, message: "Could not process the event." });
  }
};

module.exports = {
  partialCodConfig,
  startPartialCod,
  verifyPartialCod,
  failPartialCod,
  razorpayxWebhook,
  razorpayWebhook,
  createRazorpayOrder,
  verifyRazorpayPayment,
  reportPaymentFailure,
  syncRazorpayPayment,
};
