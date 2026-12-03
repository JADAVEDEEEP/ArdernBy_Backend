const express = require("express");

const {
  createCoupon,
  getCoupons,
  getCouponByCode,
  updateCoupon,
  deleteCoupon,
  validateCoupon,
  getAvailableCoupons,
} = require("../controller/coupon.controller");

const { authenticateToken } = require("../middleware/auth.middleware");
const { authorizeRoles } = require("../middleware/role.middleware");

const { rateLimit, perUser } = require("../middleware/security.middleware");

const couponRouter = express.Router();

// Coupon codes are short: stop a signed-in account from guessing them at full speed.
const codeGuessLimiter = rateLimit({
  name: "coupon-validate",
  windowMs: 10 * 60 * 1000,
  max: 40,
  keyFn: perUser,
  message: "Too many coupon attempts. Please wait a few minutes and try again.",
});


// Admin + Superadmin
couponRouter.post(
  "/",
  authenticateToken,
  authorizeRoles("admin", "superadmin"),
  createCoupon
);


couponRouter.get(
  "/",
  authenticateToken,
  authorizeRoles("admin", "superadmin"),
  getCoupons
);

couponRouter.get(
  "/available",
  authenticateToken,
  authorizeRoles("customer", "admin", "superadmin"),
  getAvailableCoupons
);

couponRouter.get(
  "/:code",
  authenticateToken,
  authorizeRoles("admin", "superadmin"),
  getCouponByCode
);


couponRouter.put(
  "/:id",
  authenticateToken,
  authorizeRoles("admin", "superadmin"),
  updateCoupon
);


couponRouter.delete(
  "/:id",
  authenticateToken,
  authorizeRoles("admin", "superadmin"),
  deleteCoupon
);


// Customer + Admin + Superadmin can validate
couponRouter.post(
  "/validate",
  authenticateToken,
  authorizeRoles("customer", "admin", "superadmin"),
  codeGuessLimiter,
  validateCoupon
);


module.exports = couponRouter;