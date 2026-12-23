const express = require("express");
const c = require("../controller/drop.controller");
const { authenticateToken } = require("../middleware/auth.middleware");
const authSession = require("../services/auth-session.service");
const { rateLimit, perUser } = require("../middleware/security.middleware");

// Members-only Featured Drops. Mounted at /api/drops, deliberately NOT under /api/products
// (that path is answered from a shared in-memory cache for every visitor).
//
// A visitor with no session gets the same 404 a non-member gets, so the API never reveals that
// drops exist. A session that is present but expired still gets the normal 401 TOKEN_EXPIRED so
// the storefront can refresh it and retry. The membership itself is checked in the service on
// every request (services/drop.service.js -> membership.getMemberContext).
const dropRouter = express.Router();

const hasSession = (req) => {
  const header = req.headers.authorization || "";
  const bearer = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (bearer && bearer !== authSession.SENTINEL) return true;
  return Boolean(authSession.parseCookies(req)[authSession.COOKIE_ACCESS]);
};

const guestIsNotFound = (req, res, next) => {
  if (hasSession(req)) return next();
  res.setHeader("Cache-Control", "no-store");
  return res.status(404).json({ success: false, code: "NOT_FOUND", message: "Product not found." });
};

const readLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  keyFn: perUser,
  message: "Too many requests. Please wait a moment and try again.",
});

dropRouter.use(guestIsNotFound, authenticateToken, readLimiter);
dropRouter.get("/", c.listDrops);
dropRouter.get("/:slug", c.getDrop);

module.exports = dropRouter;
