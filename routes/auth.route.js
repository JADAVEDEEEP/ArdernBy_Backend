const express = require("express");

const {
  authenticate,
  verifyOTP,
  forgotPassword,
  resetPassword,
  resendOTP,
  googleLogin,
  refresh,
  logout,
  logoutAll,
} = require("../controller/auth.controller");

const { authenticateToken } = require("../middleware/auth.middleware");
const {
  rateLimit,
  perEmail,
  perEmailOnly,
} = require("../middleware/security.middleware");

const authRouter = express.Router();

// ---------------------------------------------------------------------------
// Limits, one set per kind of request. Counters live in Redis when REDIS_URL is set
// (shared by every server instance), in process memory otherwise. Every limiter has a
// stable `name`, so all instances count the same budget.
//
// Three keys per sensitive action, because each stops a different attack:
//   email + IP : one client cannot hammer one account (and cannot lock a victim out,
//                because the IP is part of the key)
//   IP only    : one client cannot spray many accounts
//   email only : a loose ceiling against a botnet flooding ONE mailbox with codes
// ---------------------------------------------------------------------------
const MINUTES = 60 * 1000;
const WINDOW = 15 * MINUTES;
const HOUR = 60 * MINUTES;
const tryLater = "Too many attempts. Please wait a few minutes and try again.";

// Sign in / sign up (one form): checks a password and may send a code.
const loginByAccount = rateLimit({ name: "login-account", windowMs: WINDOW, max: 8, keyFn: perEmail, message: tryLater });
const loginByIp = rateLimit({ name: "login-ip", windowMs: WINDOW, max: 30, message: tryLater });
const loginByMailbox = rateLimit({ name: "login-mailbox", windowMs: HOUR, max: 25, keyFn: perEmailOnly, message: tryLater });

// Checking a code. 5 wrong guesses already burn the code; this bounds re-requests.
const otpCheckByAccount = rateLimit({ name: "otp-check-account", windowMs: WINDOW, max: 15, keyFn: perEmail, message: tryLater });
const otpCheckByIp = rateLimit({ name: "otp-check-ip", windowMs: WINDOW, max: 60, message: tryLater });

// Sending a code (resend, forgot password): e-mail cost and inbox flooding.
const otpSendByAccount = rateLimit({ name: "otp-send-account", windowMs: WINDOW, max: 5, keyFn: perEmail, message: tryLater });
const otpSendByIp = rateLimit({ name: "otp-send-ip", windowMs: WINDOW, max: 20, message: tryLater });
const otpSendByMailbox = rateLimit({ name: "otp-send-mailbox", windowMs: HOUR, max: 15, keyFn: perEmailOnly, message: tryLater });

// Reset needs a signed 10-minute token, Google needs a Google-signed token: neither is
// guessable, but both do real work (bcrypt / a certificate fetch), so cap them per IP.
const resetByIp = rateLimit({ name: "reset-ip", windowMs: WINDOW, max: 20, message: tryLater });
const googleByIp = rateLimit({ name: "google-ip", windowMs: WINDOW, max: 30, message: tryLater });

// Refresh / sign out run on every page load of a signed-in person: generous, but bounded.
const sessionByIp = rateLimit({ name: "session-ip", windowMs: MINUTES, max: 120, message: "Too many requests. Please wait a moment." });

// ==========================================
// LOGIN OR REGISTER
// ==========================================
authRouter.post("/", loginByIp, loginByAccount, loginByMailbox, authenticate);

// ==========================================
// VERIFY OTP
// ==========================================
authRouter.post("/verify-otp", otpCheckByIp, otpCheckByAccount, verifyOTP);

// ==========================================
// FORGOT PASSWORD (send reset OTP)
// ==========================================
authRouter.post("/forgot-password", otpSendByIp, otpSendByAccount, otpSendByMailbox, forgotPassword);

// ==========================================
// RESET PASSWORD (needs the resetToken from a verified password_reset OTP)
// ==========================================
authRouter.post("/reset-password", resetByIp, resetPassword);

// ==========================================
// RESEND OTP
// ==========================================
authRouter.post("/resend-otp", otpSendByIp, otpSendByAccount, otpSendByMailbox, resendOTP);

// ==========================================
// GOOGLE LOGIN
// ==========================================
authRouter.post("/google", googleByIp, googleLogin);

// ==========================================
// COOKIE SESSIONS
// refresh: rotate the refresh cookie (the CSRF token is not needed: it is not a state change an
//          attacker can profit from, and it only works with the HttpOnly refresh cookie)
// logout:  end this browser's session. logout-all: every device.
// ==========================================
authRouter.post("/refresh", sessionByIp, refresh);
authRouter.post("/logout", sessionByIp, logout);
authRouter.post("/logout-all", sessionByIp, authenticateToken, logoutAll);

module.exports = authRouter;
