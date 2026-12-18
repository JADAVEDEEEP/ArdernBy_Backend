const couponService = require("../services/coupon.service");
const membershipService = require("../services/membership.service");
const { poolPromise } = require("../config/sql");
const { publicMessage } = require("../utils/public-error");
const audit = require("../services/audit.service");
const { describeError } = require("../utils/safe-log");


// CREATE COUPON
const createCoupon = async (req, res) => {
  try {
    const coupon = await couponService.createCoupon(req.body);

    await audit.record({
      req,
      action: "coupon.create",
      resourceType: "coupon",
      resourceId: coupon?.id,
      after: coupon,
    });

    return res.status(201).json({
      success: true,
      message: "Coupon created successfully.",
      coupon,
    });
  } catch (error) {
    console.error("Create coupon error:", describeError(error));

    return res.status(400).json({
      success: false,
      message: publicMessage(error),
    });
  }
};

const getAvailableCoupons = async (req, res) => {
  try {
    const coupons = await couponService.getAvailableCoupons({
      userId: req.user?.role === "customer" ? req.user.id : null,
    });

    return res.status(200).json({
      success: true,
      coupons,
    });
  } catch (error) {
    console.error("Get available coupons error:", describeError(error));

    return res.status(500).json({
      success: false,
      message: "Failed to fetch available coupons.",
    });
  }
};

// GET ALL COUPONS
const getCoupons = async (req, res) => {
  try {
    const coupons = await couponService.getCoupons();

    return res.status(200).json({
      success: true,
      coupons,
    });
  } catch (error) {
    console.error("Get coupons error:", describeError(error));

    return res.status(500).json({
      success: false,
      message: "Failed to fetch coupons.",
    });
  }
};


// GET COUPON BY CODE
const getCouponByCode = async (req, res) => {
  try {
    const coupon = await couponService.getCouponByCode(
      req.params.code
    );

    return res.status(200).json({
      success: true,
      coupon,
    });
  } catch (error) {
    console.error("Get coupon error:", describeError(error));

    return res.status(404).json({
      success: false,
      message: publicMessage(error),
    });
  }
};


// UPDATE COUPON
const updateCoupon = async (req, res) => {
  try {
    const before = await audit.snapshotRow("coupons", req.params.id);

    const coupon = await couponService.updateCoupon(
      req.params.id,
      req.body
    );

    await audit.record({
      req,
      action: "coupon.update",
      resourceType: "coupon",
      resourceId: req.params.id,
      before,
      after: coupon,
    });

    return res.status(200).json({
      success: true,
      message: "Coupon updated successfully.",
      coupon,
    });
  } catch (error) {
    console.error("Update coupon error:", describeError(error));

    return res.status(400).json({
      success: false,
      message: publicMessage(error),
    });
  }
};


// DELETE COUPON
const deleteCoupon = async (req, res) => {
  try {
    const before = await audit.snapshotRow("coupons", req.params.id);

    await couponService.deleteCoupon(req.params.id);

    await audit.record({
      req,
      action: "coupon.delete",
      resourceType: "coupon",
      resourceId: req.params.id,
      before,
    });

    return res.status(200).json({
      success: true,
      message: "Coupon deleted successfully.",
    });
  } catch (error) {
    console.error("Delete coupon error:", describeError(error));

    return res.status(400).json({
      success: false,
      message: publicMessage(error),
    });
  }
};


// VALIDATE COUPON
const validateCoupon = async (req, res) => {
  try {
    const { code, subtotal } = req.body;

    // Active members cannot use a coupon.
    if (req.user?.role === "customer") {
      await membershipService.assertCouponAllowed(await poolPromise, req.user.id, code);
    }

    const result = await couponService.validateCoupon(
      code,
      Number(subtotal),
      { userId: req.user?.role === "customer" ? req.user.id : null }
    );

    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (error) {
    console.error("Validate coupon error:", describeError(error));

    return res.status(400).json({
      success: false,
      message: publicMessage(error),
    });
  }
};


module.exports = {
  createCoupon,
  getCoupons,
  getCouponByCode,
  updateCoupon,
  deleteCoupon,
  validateCoupon,
  getAvailableCoupons,
};