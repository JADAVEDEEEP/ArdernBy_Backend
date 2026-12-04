const orderService = require("../services/order.service");
const { publicMessage } = require("../utils/public-error");
const audit = require("../services/audit.service");
const cancellationController = require("./cancellation.controller");
const cancellationService = require("../services/cancellation.service");
const orderEmail = require("../services/order-email.service");
const { describeError } = require("../utils/safe-log");
const addressService = require("../services/address.service");
const idempotency = require("../services/idempotency.service");
const { validateAddress, firstError } = require("../utils/address-validation");


// ==========================================
// CREATE ORDER
// ==========================================

const createOrder = async (req, res) => {
  try {
    const { paymentMethod, shippingAddress, addressId } = req.body;

    if (!paymentMethod) {
      return res.status(400).json({
        success: false,
        message: "Payment method is required.",
      });
    }

    if (!["cod", "online"].includes(String(paymentMethod).toLowerCase())) {
      return res.status(400).json({
        success: false,
        message: "Unsupported payment method.",
      });
    }

    if (
      String(paymentMethod).toLowerCase() === "online" &&
      !require("../services/razorpay.service").isConfigured()
    ) {
      return res.status(503).json({
        success: false,
        message: "Online payment is temporarily unavailable.",
      });
    }

    // The address is either a SAVED one (addressId: checked to belong to this customer) or typed
    // details. Either way it is validated and normalised on the server before an order exists.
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

    const { value: cleanAddress, errors: addressErrors } = validateAddress(rawAddress);
    if (firstError(addressErrors)) {
      return res.status(400).json({
        success: false,
        code: "ADDRESS_INVALID",
        message: firstError(addressErrors),
        fields: addressErrors,
      });
    }

    const key = req.headers?.["idempotency-key"] || req.body?.idempotencyKey || null;
    if (key != null && !idempotency.isValidKey(key)) {
      return res.status(400).json({ success: false, message: "Invalid idempotency key." });
    }

    const placeOrder = () =>
      orderService.createOrder({
        userId: req.user.id,
        paymentMethod,
        shippingAddress: cleanAddress,
        expectedTotal: req.body?.expectedTotal ?? null,
      });

    const { result, replayed } = key
      ? await idempotency.once(req.user.id, key, placeOrder)
      : { result: await placeOrder(), replayed: false };

    // A repeat of an order that already exists: same answer, and no second audit entry or e-mail.
    if (replayed) {
      return res.status(200).json({ success: true, message: "Order already created.", replayed: true, order: result });
    }

    // Every order placed by a customer goes in the audit trail (record() never throws).
    await audit.record({
      req,
      action: "order.place",
      resourceType: "order",
      resourceId: result.id,
      after: {
        orderNumber: result.orderNumber,
        paymentMethod: result.paymentMethod,
        status: result.status,
        paymentStatus: result.paymentStatus,
        totalAmount: result.totalAmount,
        couponCode: result.couponCode,
      },
      dedupeKey: `order_place:${result.id}`,
    });

    // A cash-on-delivery order is final once placed: confirm it by e-mail. Online
    // orders are confirmed by payment.service after the payment is verified.
    // Not awaited and never throws, so e-mail can never fail the order.
    if (String(paymentMethod).toLowerCase() === "cod") {
      try {
        Promise.resolve(orderEmail.sendOrderConfirmation(result.id)).catch(() => {});
      } catch (_reason) {
        // never let an e-mail problem reach the order response
      }
    }

    return res.status(201).json({
      success: true,
      message: "Order created successfully.",
      order: result,
    });
  } catch (error) {
    console.error("Create Order Error:", describeError(error));

    // Deliberate, customer-safe conflicts (price changed, out of stock, COD limit) say exactly what
    // happened and carry a code the storefront can act on.
    if (error && error.code && error.statusCode >= 400 && error.statusCode < 500 && typeof error.code === "string" && /^[A-Z_]+$/.test(error.code)) {
      return res.status(error.statusCode).json({
        success: false,
        code: error.code,
        message: publicMessage(error),
        ...(error.currentTotal != null ? { currentTotal: error.currentTotal } : {}),
        ...(error.items ? { items: error.items } : {}),
      });
    }

    return res.status(400).json({
      success: false,
      message: publicMessage(error),
    });
  }
};


// ==========================================
// INVOICE (data; the storefront renders the printable page, because this API's CSP forbids inline styles)
// ==========================================

const getInvoice = async (req, res) => {
  try {
    const invoice = await require("../services/invoice.service").getInvoiceForCustomer(req.user.id, req.params.orderId);
    return res.status(200).json({ success: true, invoice });
  } catch (error) {
    const status = error.statusCode || 400;
    return res.status(status).json({ success: false, code: error.code, message: publicMessage(error) });
  }
};

// ==========================================
// GET MY ORDERS
// ==========================================

const getMyOrders = async (req, res) => {
  try {
    const orders = await orderService.getMyOrders(req.user.id);

    return res.status(200).json({
      success: true,
      count: orders.length,
      orders,
    });
  } catch (error) {
    console.error("Get My Orders Error:", describeError(error));

    return res.status(400).json({
      success: false,
      message: publicMessage(error),
    });
  }
};


// ==========================================
// GET ORDER BY ID
// ==========================================

const getOrderById = async (req, res) => {
  try {
    const { orderId } = req.params;

    const order = await orderService.getOrderById(
      req.user.id,
      orderId
    );

    return res.status(200).json({
      success: true,
      order,
    });
  } catch (error) {
    console.error("Get Order Error:", describeError(error));

    return res.status(404).json({
      success: false,
      message: publicMessage(error),
    });
  }
};


// ==========================================
// CANCEL ORDER
// ==========================================

// Reason (and optional items) are now part of the request; see cancellation.controller.
const cancelOrder = (req, res) => cancellationController.cancelMine(req, res);


// ==========================================
// GET ALL ORDERS - ADMIN
// ==========================================

const getAllOrders = async (req, res) => {
  try {
    const orders = await orderService.getAllOrders();

    return res.status(200).json({
      success: true,
      count: orders.length,
      orders,
    });
  } catch (error) {
    console.error("Get All Orders Error:", describeError(error));

    return res.status(400).json({
      success: false,
      message: publicMessage(error),
    });
  }
};


// ==========================================
// UPDATE ORDER STATUS - ADMIN
// ==========================================

const updateOrderStatus = async (req, res) => {
  try {
    const { orderId } = req.params;
    const { status } = req.body;

    if (!status) {
      return res.status(400).json({
        success: false,
        message: "Order status is required.",
      });
    }

    // Cancelling needs a reason and may be partial: it has its own endpoint logic
    // (cancellation.service). The status box keeps working for it.
    if (status === "Cancelled") {
      return cancellationController.adminCancel(req, res);
    }

    const before = await orderService.getOrderStateSnapshot(orderId);

    const order = await orderService.updateOrderStatus(
      orderId,
      status,
      req.user?.id || null
    );

    // Cancelling a paid online order starts a Razorpay refund, so it is logged
    // as its own action for finance review.
    await audit.record({
      req,
      action: status === "Cancelled" ? "order.cancel" : "order.status_change",
      resourceType: "order",
      resourceId: orderId,
      before,
      after: {
        status: order?.status ?? status,
        paymentStatus: order?.paymentStatus ?? order?.payment_status,
        refundStatus: order?.refundStatus,
        refundAmount: order?.refundAmount,
      },
    });

    return res.status(200).json({
      success: true,
      message: "Order status updated successfully.",
      order,
    });
  } catch (error) {
    console.error("Update Order Status Error:", describeError(error));

    return res.status(error.statusCode || 400).json({
      success: false,
      message: publicMessage(error),
    });
  }
};


// ==========================================
// RETRY REFUND FOR A PENDING CANCELLATION - ADMIN
// ==========================================

const retryCancellationRefund = async (req, res) => {
  try {
    // Refunds made by the new cancellation engine are retried by that engine.
    const engine = await cancellationService.retryForOrder({
      orderId: req.params.orderId,
      actor: audit.actorFrom(req),
    });
    if (engine) {
      const processed = engine.every((r) => r.refundStatus === "completed");
      return res.status(200).json({
        success: true,
        message: processed
          ? "Refund processed by Razorpay and recorded."
          : "Refund sent to Razorpay but not confirmed yet; it stays in progress until Razorpay confirms.",
        order: { refunds: engine },
      });
    }

    const before = await orderService.getOrderStateSnapshot(req.params.orderId);

    const result = await orderService.retryCancellationRefund(
      req.params.orderId
    );

    await audit.record({
      req,
      action: "order.refund_retry",
      resourceType: "order",
      resourceId: req.params.orderId,
      before,
      after: {
        status: result?.status,
        paymentStatus: result?.paymentStatus,
        refundStatus: result?.refundStatus,
        refundAmount: result?.refundAmount,
      },
    });

    const message =
      result.refundStatus === "processed"
        ? "Refund processed by Razorpay and recorded."
        : "Refund accepted by Razorpay but not processed yet; it stays Refund Pending until Razorpay confirms.";

    return res.status(200).json({
      success: true,
      message,
      order: result,
    });
  } catch (error) {
    console.error("Retry Cancellation Refund Error:", describeError(error));

    return res.status(error.statusCode || 400).json({
      success: false,
      code: error.code || null,
      message: publicMessage(error),
    });
  }
};


module.exports = {
  getInvoice,
  createOrder,
  getMyOrders,
  getOrderById,
  cancelOrder,
  getAllOrders,
  updateOrderStatus,
  retryCancellationRefund,
};