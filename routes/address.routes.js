const express = require("express");

const {
  getAddresses,
  getAddressById,
  createAddress,
  updateAddress,
  deleteAddress,
  setDefaultAddress,
} = require("../controller/address.controller");
const { authorizeRoles } = require("../middleware/role.middleware");
const {
  authenticateToken,
} = require("../middleware/auth.middleware");

const { rateLimit, perUser } = require("../middleware/security.middleware");

const addressRouter = express.Router();

// Writes are throttled per account (address spam, scripted edits). Reads use the general API ceiling.
const addressWriteLimiter = rateLimit({
  name: "address-write",
  windowMs: 60 * 1000,
  max: 20,
  keyFn: perUser,
  message: "Too many address changes. Please wait a moment and try again.",
});

// ==========================================
// CUSTOMER ADDRESS ROUTES
// ==========================================

// Get all addresses
addressRouter.get(
  "/",
  authenticateToken,
  authorizeRoles("customer"),
  getAddresses
);

// Get single address
addressRouter.get(
  "/:addressId",
  authenticateToken,
  authorizeRoles("customer"),
  getAddressById
);

// Add new address
addressRouter.post(
  "/",
  authenticateToken,
  authorizeRoles("customer"),
  addressWriteLimiter,
  createAddress
);

// Update address
addressRouter.put(
  "/:addressId",
  authenticateToken,
  authorizeRoles("customer"),
  addressWriteLimiter,
  updateAddress
);

// Set default address
addressRouter.patch(
  "/:addressId/default",
  authenticateToken,
  authorizeRoles("customer"),
  addressWriteLimiter,
  setDefaultAddress
);

// Delete address
addressRouter.delete(
  "/:addressId",
  authenticateToken,
  authorizeRoles("customer"),
  addressWriteLimiter,
  deleteAddress
);

module.exports = addressRouter;