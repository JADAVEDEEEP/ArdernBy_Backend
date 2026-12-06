const jwt = require("jsonwebtoken");
const { getJwtSecret } = require("../config/jwt");
const { poolPromise } = require("../config/sql");
const { isRevoked } = require("../services/session.service");
const { AUTH_CACHE_MS, authCache } = require("../utils/auth-cache");
const authSession = require("../services/auth-session.service");
const { describeError } = require("../utils/safe-log");


const unauthorized = (res, message, code) =>
  res.status(401).json({ success: false, message, ...(code ? { code } : {}) });

// Verifies the caller and then re-reads the account from the database.
//
// Two ways to present a session:
//   * `Authorization: Bearer <jwt>`   - API clients, tests, the legacy storefront mode
//   * the HttpOnly `kv_at` cookie     - the storefront in cookie mode (page JS cannot read it)
// A cookie is sent by the browser automatically, so cookie-authenticated unsafe requests
// must also pass the CSRF check (Origin allow-list + double-submit token).
//
// The signed token only proves who the caller is. The role and the active flag
// are always taken from the database, so a demoted, deactivated or deleted
// account loses access immediately instead of keeping a stale role until the
// token expires.
const authenticateToken = async (req, res, next) => {
  let decoded;
  let viaCookie = false;

  try {
    const authHeader = req.headers.authorization;
    let rawToken = null;

    if (authHeader) {
      const parts = authHeader.split(" ");

      if (parts.length !== 2 || parts[0] !== "Bearer" || !parts[1]) {
        return unauthorized(res, "Invalid authorization format.");
      }

      // The storefront keeps a placeholder (not a token) in localStorage in cookie mode.
      if (parts[1] !== authSession.SENTINEL) rawToken = parts[1];
    }

    if (!rawToken) {
      rawToken = authSession.parseCookies(req)[authSession.COOKIE_ACCESS] || null;
      viaCookie = Boolean(rawToken);
    }

    if (!rawToken) {
      return unauthorized(res, "Authorization token is required.");
    }

    if (viaCookie) {
      const problem = authSession.csrfProblem(req);
      if (problem) {
        return res.status(403).json({ success: false, code: "CSRF", message: "Request blocked. Please refresh the page and try again." });
      }
    }

    // Pin the algorithm so a token can never pick a weaker one.
    decoded = jwt.verify(rawToken, getJwtSecret(), {
      algorithms: ["HS256"],
    });
  } catch (error) {
    if (error.name === "TokenExpiredError") {
      return unauthorized(res, "Token has expired.", "TOKEN_EXPIRED");
    }

    return unauthorized(res, "Invalid token.");
  }

  // Password-reset (and any other single-purpose) tokens are not sessions.
  if (!decoded || typeof decoded.id !== "string" || decoded.purpose) {
    return unauthorized(res, "Invalid token.");
  }

  try {
    // The account row and revocation state are re-checked from the database, but a verified
    // answer is reused for a few seconds: every click used to pay two database round trips here.
    const cacheKey = `${decoded.id}:${decoded.iat}`;
    const cachedAuth = authCache.get(cacheKey);
    let account;

    if (cachedAuth && Date.now() - cachedAuth.at < AUTH_CACHE_MS) {
      account = cachedAuth.account;
    } else {
      const pool = await poolPromise;
      const [[rows], revoked] = await Promise.all([
        pool.execute(
          "SELECT id, email, role, is_active FROM profiles WHERE id = ? LIMIT 1",
          [decoded.id]
        ),
        isRevoked(decoded.id, decoded.iat),
      ]);
      account = rows[0];

      if (!account || !account.is_active) {
        return unauthorized(res, "Invalid token.");
      }

      // Sign-out-everywhere / password change or reset / deactivation: any token (customer
      // or staff) issued before the revocation moment is refused.
      if (revoked) {
        return unauthorized(res, "Invalid token.");
      }

      if (authCache.size >= 2000) authCache.clear();
      authCache.set(cacheKey, { at: Date.now(), account });
    }

    req.user = {
      id: account.id,
      email: account.email,
      role: account.role,
    };

    return next();
  } catch (error) {
    console.error("Auth lookup failed:", describeError(error));
    return res.status(503).json({
      success: false,
      message: "Unable to verify your session right now. Please try again.",
    });
  }
};

module.exports = {
  authenticateToken,
};
