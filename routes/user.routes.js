const express = require("express");

const {
  getMe,
  updateProfile,
  changePassword,
  deleteAccount,
} = require("../controller/user.controller");

const {
  authenticateToken,
} = require("../middleware/auth.middleware");

const { rateLimit, perUser } = require("../middleware/security.middleware");

const userRouter = express.Router();

// These two check the current password, so a stolen token must not be able to
// guess it at full speed.
const passwordGuessLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyFn: perUser,
  message: "Too many attempts. Please wait a few minutes and try again.",
});

// Get logged-in user
userRouter.get(
  "/me",
  authenticateToken,
  getMe
);

// Update logged-in user profile
userRouter.put(
  "/me",
  authenticateToken,
  updateProfile
);

// Change password
userRouter.put(
  "/me/password",
  authenticateToken,
  passwordGuessLimiter,
  changePassword
);

// Delete account
userRouter.delete(
  "/me",
  authenticateToken,
  passwordGuessLimiter,
  deleteAccount
);

module.exports = userRouter;