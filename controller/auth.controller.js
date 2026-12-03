const authService = require("../services/auth.service");
const { publicMessage } = require("../utils/public-error");
const sessionService = require("../services/session.service");
const auditService = require("../services/audit.service");
const authSession = require("../services/auth-session.service");
const { passwordProblem } = require("../utils/password-policy");
const { describeError } = require("../utils/safe-log");

// Cookie mode (the storefront asks with X-Auth-Mode: cookie): the session goes into HttpOnly
// cookies and the token is NOT put in the response body, so page scripts never see it.
// Without the header the response is unchanged (API clients, legacy storefront mode).
const finishSignIn = async (req, res, result) => {
  if (!result.token || !result.user || !authSession.isCookieMode(req)) return result;
  const started = await authSession.startSession({ req, res, user: result.user });
  const { token, ...rest } = result;
  return { ...rest, session: "cookie", csrfToken: started.csrfToken };
};

// Body fields must be plain strings: objects/arrays (e.g. {"$ne": ""}) are
// rejected before they reach the service layer.
const isString = (value, max = 254) =>
  typeof value === "string" && value.length > 0 && value.length <= max;
const EMAIL_PATTERN = /^[^\s@<>"\'(),;:\\[\]]+@[^\s@<>"\'(),;:\\[\]]+\.[^\s@<>"\'(),;:\\[\]]+$/;
const isEmail = (value) => isString(value) && EMAIL_PATTERN.test(value.trim());
const invalid = (res, message = "Invalid request.") =>
  res.status(400).json({ success: false, message });

// ==========================================
// AUTH — LOGIN OR REGISTER
// ==========================================

const authenticate = async (req, res) => {
  try {
    const {
      fullName,
      phone,
      email,
      password,
    } = req.body;

    if (!email || !password) {
      return res.status(400).json({
        success: false,
        message: "Email and password are required.",
      });
    }

    if (
      !isEmail(email) ||
      !isString(password, 128) ||
      (fullName != null && !isString(fullName, 120)) ||
      (phone != null && !isString(phone, 20))
    ) {
      return invalid(res, "Please check your details and try again.");
    }

    if (password.length < 8) {
      return res.status(400).json({
        success: false,
        message:
          "Password must be at least 8 characters.",
      });
    }

    // Same rule for every address (known or not), so a weak-password error cannot be used to
    // tell whether an account exists. Returning customers with a very common password reset it.
    const weak = passwordProblem(password, { email: email.trim().toLowerCase() });
    if (weak) {
      return res.status(400).json({ success: false, message: weak });
    }

    const { _internal, ...result } =
      await authService.authenticate({
        fullName,
        phone,
        email: email.trim().toLowerCase(),
        password,
      });

    if (_internal?.isNewUser) {
      await auditService.record({
        actor: { id: _internal.userId || null, email: _internal.email, role: "customer", ip: req.ip || null },
        action: "user.register",
        resourceType: "user",
        resourceId: _internal.userId,
        dedupeKey: `user_register:${_internal.userId}`,
      });
    }

    // 200 for everyone: a 201 would reveal that an account was just created.
    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (error) {
    console.error(
      "Auth error:",
      describeError(error)
    );

    return res.status(400).json({
      success: false,
      message: publicMessage(error),
    });
  }
};

// ==========================================
// VERIFY OTP
// ==========================================

const verifyOTP = async (req, res) => {
  try {
    const {
      email,
      otp,
      purpose,
    } = req.body;

    if (!email || !otp || !purpose) {
      return res.status(400).json({
        success: false,
        message:
          "Email, OTP and purpose are required.",
      });
    }

    if (!isEmail(email) || typeof otp !== "string" || typeof purpose !== "string") {
      return invalid(res);
    }

    if (!/^\d{6}$/.test(otp)) {
      return res.status(400).json({
        success: false,
        message: "OTP must be 6 digits.",
      });
    }

    if (
      ![
        "login",
        "email_verification",
        "password_reset",
      ].includes(purpose)
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid OTP purpose.",
      });
    }

    const result =
      await authService.verifyUserOTP({
        email: email.trim().toLowerCase(),
        otp,
        purpose,
      });

    // Admin / Super Admin sign-ins are kept in the login history. Never throws.
    if (result.token && result.user) {
      await sessionService.recordLogin({ user: result.user, method: "otp", req });
    }

    const body = await finishSignIn(req, res, result);

    return res.status(200).json({
      success: true,
      message: result.resetToken ? "OTP verified successfully." : "Login successful.",
      ...body,
    });
  } catch (error) {
    console.error(
      "OTP verification error:",
      describeError(error)
    );

    return res.status(400).json({
      success: false,
      message: publicMessage(error),
    });
  }
};

// ==========================================
// FORGOT PASSWORD — REQUEST OTP
// ==========================================

const forgotPassword = async (req, res) => {
  try {
    const { email } = req.body;

    if (!email) {
      return res.status(400).json({
        success: false,
        message: "Email is required.",
      });
    }

    if (!isEmail(email)) {
      return invalid(res, "Enter a valid email address.");
    }

    const result =
      await authService.requestPasswordReset(
        email.trim().toLowerCase()
      );

    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (error) {
    console.error(
      "Forgot password error:",
      describeError(error)
    );

    return res.status(400).json({
      success: false,
      message: publicMessage(error),
    });
  }
};

// ==========================================
// RESET PASSWORD
// OTP VERIFIED → RESET TOKEN REQUIRED
// ==========================================

const resetPassword = async (req, res) => {
  try {
    const {
      resetToken,
      newPassword,
    } = req.body;

    if (!resetToken || !newPassword) {
      return res.status(400).json({
        success: false,
        message:
          "Reset token and new password are required.",
      });
    }

    if (!isString(resetToken, 2000) || !isString(newPassword, 128)) {
      return invalid(res);
    }

    if (newPassword.length < 8) {
      return res.status(400).json({
        success: false,
        message:
          "New password must be at least 8 characters.",
      });
    }

    await authService.resetPassword({
      resetToken,
      newPassword,
    });

    return res.status(200).json({
      success: true,
      message:
        "Password reset successfully.",
    });
  } catch (error) {
    console.error(
      "Reset password error:",
      describeError(error)
    );

    return res.status(400).json({
      success: false,
      message: publicMessage(error),
    });
  }
};

// ==========================================
// RESEND OTP
// ==========================================

const resendOTP = async (req, res) => {
  try {
    const {
      email,
      userId,
      purpose,
    } = req.body;

    if (!email || !purpose) {
      return res.status(400).json({
        success: false,
        message:
          "Email and OTP purpose are required.",
      });
    }

    if (
      !isEmail(email) ||
      typeof purpose !== "string" ||
      (userId != null && typeof userId !== "string")
    ) {
      return invalid(res);
    }

    if (
      ![
        "login",
        "email_verification",
        "password_reset",
      ].includes(purpose)
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid OTP purpose.",
      });
    }

    const result =
      await authService.resendOTP({
        email: email.trim().toLowerCase(),
        purpose,
      });

    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (error) {
    console.error(
      "Resend OTP error:",
      describeError(error)
    );

    return res.status(400).json({
      success: false,
      message: publicMessage(error),
    });
  }
};

// ==========================================
// GOOGLE LOGIN
// ==========================================

const googleLogin = async (req, res) => {
  try {
    const { credential } = req.body;

    if (!credential) {
      return res.status(400).json({
        success: false,
        message:
          "Google credential is required.",
      });
    }

    if (!isString(credential, 4000)) {
      return invalid(res);
    }

    const result =
      await authService.googleLogin(
        credential
      );

    if (result.token && result.user) {
      await sessionService.recordLogin({ user: result.user, method: "google", req });
    }

    const body = await finishSignIn(req, res, result);

    return res.status(200).json({
      success: true,
      message: "Google login successful.",
      ...body,
    });
  } catch (error) {
    console.error(
      "Google login error:",
      describeError(error)
    );

    return res.status(401).json({
      success: false,
      message: publicMessage(error),
    });
  }
};

// ==========================================
// EXPORTS
// ==========================================

// POST /api/auth/refresh: trade the refresh cookie for new cookies (rotation).
const refresh = async (req, res) => {
  try {
    const rotated = await authSession.rotate({ req, res });
    return res.status(200).json({ success: true, session: "cookie", csrfToken: rotated.csrfToken });
  } catch (error) {
    if (error instanceof authSession.RefreshError) {
      // Cookies stay for a race (another tab just rotated them); anything else ends the session.
      if (error.code !== "REFRESH_RACE") authSession.clearCookies(res);
      return res.status(error.status).json({ success: false, code: error.code, message: error.message });
    }
    if (error && (error.code === "ER_NO_SUCH_TABLE" || error.errno === 1146)) {
      return res.status(401).json({ success: false, code: "NO_REFRESH", message: "Session expired. Please sign in again." });
    }
    console.error("Refresh error:", error.code || error.message);
    return res.status(503).json({ success: false, message: "Unable to refresh your session right now." });
  }
};

// POST /api/auth/logout: ends this browser's session. Idempotent; works without a session.
const logout = async (req, res) => {
  try {
    await authSession.endSession({ req, res });
  } catch (error) {
    console.error("Logout error:", error.code || error.message);
    authSession.clearCookies(res);
  }
  return res.status(200).json({ success: true, message: "Signed out." });
};

// POST /api/auth/logout-all (signed in): every device, every session.
const logoutAll = async (req, res) => {
  try {
    const result = await sessionService.revokeAll(req.user.id);
    authSession.clearCookies(res);
    return res.status(200).json({ success: true, message: "Signed out everywhere.", revoked: Boolean(result.revoked) });
  } catch (error) {
    console.error("Logout-all error:", error.code || error.message);
    return res.status(500).json({ success: false, message: "Something went wrong." });
  }
};

module.exports = {
  refresh,
  logout,
  logoutAll,
  authenticate,
  verifyOTP,
  forgotPassword,
  resetPassword,
  resendOTP,
  googleLogin,
};