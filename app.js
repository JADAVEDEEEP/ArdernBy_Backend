const express = require("express");
const cors = require("cors");
require('dotenv').config()
const productRouter = require("./routes/product.routes");
const userRouter = require("./routes/user.routes");
const authRouter = require("./routes/auth.route");
const categoryRouter = require("./routes/category.routes")
const cartRouter = require("./routes/cart.routes");
const couponRouter = require("./routes/coupon.routes");
const addressRoutes = require("./routes/address.routes");
const orderRoutes = require("./routes/order.routes");
const paymentRoutes = require("./routes/payment.routes");
const wishlistRouter = require("./routes/wishlist.routes");
const subscriptionRouter = require("./routes/subscription.routes");
const superAdminRouter = require("./routes/superadmin.routes");
const adminRouter = require("./routes/admin.routes");
const returnRouter = require("./routes/return.routes");
const bannerRouter = require("./routes/banner.routes");
const { describeError } = require("./utils/safe-log");
const { requestContext } = require("./middleware/request-context");
const { cachePublicGet, invalidateOnWrite } = require("./middleware/response-cache");
const { captureException } = require("./utils/monitor");
const {
  corsOptions,
  securityHeaders,
  rateLimit,
} = require("./middleware/security.middleware");



const app = express();

app.disable("x-powered-by");
// Render / most hosts sit behind one proxy; needed for correct client IPs.
// TRUST_PROXY_HOPS = how many reverse proxies sit in front of this server (Render alone: 1).
// Wrong value = wrong client IPs = rate limits that count the proxy instead of the visitor.
app.set("trust proxy", Math.max(1, Number(process.env.TRUST_PROXY_HOPS) || 1));

// HTTPS only in production (the host terminates TLS and tells us the original scheme).
app.use((req, res, next) => {
  if (process.env.NODE_ENV === "production" && req.headers["x-forwarded-proto"] === "http") {
    return res.redirect(308, `https://${req.headers.host}${req.originalUrl}`);
  }
  next();
});

app.use(requestContext);
app.use(securityHeaders);
app.use(cors(corsOptions()));
app.use(
  express.json({
    limit: "100kb",
    // The Razorpay webhook signature is computed over the exact raw bytes.
    verify: (req, _res, buf) => {
      if (req.originalUrl.startsWith("/api/payments/razorpay/webhook") || req.originalUrl.startsWith("/api/payments/razorpayx/webhook")) req.rawBody = buf;
    },
  })
);

// Brute-force protection on login / OTP endpoints, and a general API ceiling.
app.use(
  "/api/auth",
  rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 60,
    message: "Too many attempts. Please wait a few minutes and try again.",
  })
);
app.use(
  "/api",
  rateLimit({
    windowMs: 60 * 1000,
    max: 300,
    // RFC 8058 one-click unsubscribes come from a few shared mail-provider proxy IPs, so a flat
    // per-IP ceiling would block real people during a campaign. That one path has its own limits
    // in routes/newsletter.routes.js (per token + a generous per-IP flood ceiling).
    keyFn: (req) =>
      req.method === "POST" &&
      ["/api/newsletter/unsubscribe/one-click", "/api/newsletter/provider-webhook"].includes(req.originalUrl.split("?")[0])
        ? null
        : req.ip || req.socket?.remoteAddress || "unknown",
  })
);

// Public catalogue reads are the same for everyone, so browsers/CDNs may reuse them briefly.
// (Only plain list GETs: product detail, search and everything personal stay no-store.)
const shortCache = (req, res, next) => {
  if (req.method === "GET" && req.path === "/" && !req.headers.authorization) {
    res.setHeader("Cache-Control", "public, max-age=30, s-maxage=60, stale-while-revalidate=300");
  }
  next();
};
app.get("/api/health", (req, res) => res.json({ ok: true }));

// Public catalogue reads answered from memory (see middleware/response-cache.js);
// any successful write clears it.
app.use(invalidateOnWrite);
app.use("/api/products", cachePublicGet);
app.use("/api/categories", cachePublicGet);
app.use("/api/banners", cachePublicGet);
app.use("/api/membership/plans", cachePublicGet);
app.use("/api/membership/preview-pricing", cachePublicGet);

app.use("/api/products", shortCache);
app.use("/api/categories", shortCache);
app.use("/api/banners", shortCache);

// Routes
app.use("/api/products", productRouter);
app.use("/api/auth",authRouter)
app.use("/api/users",userRouter)
app.use("/api/categories",categoryRouter);
app.use("/api/cart", cartRouter);
app.use("/api/coupons", couponRouter);
app.use("/api/wishlist", wishlistRouter);
app.use("/api/subscriptions", subscriptionRouter);
app.use("/api/membership", require("./routes/membership.routes"));
app.use("/api/addresses", addressRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/delivery", require("./routes/delivery.routes"));
app.post("/api/payments/razorpay/webhook", require("./controller/payment.controller").razorpayWebhook);
app.post("/api/payments/razorpayx/webhook", require("./controller/payment.controller").razorpayxWebhook);
app.use("/api/payments", paymentRoutes);
app.use("/api/superadmin", superAdminRouter);
app.use("/api/admin", adminRouter);
app.use("/api/returns", returnRouter);
app.use("/api/banners", bannerRouter);
// Members-only Featured Drops (never cached: see routes/drop.routes.js).
app.use("/api/drops", require("./routes/drop.routes"));
app.use("/api/support", require("./routes/support.routes"));
app.use("/api/newsletter", require("./routes/newsletter.routes"));

app.get("/",(req,res)=>{
  res.send("Welcome to ArdenBy API")
})

// Unknown API paths answer with JSON, never an HTML stack page.
app.use("/api", (req, res) => {
  res.status(404).json({ success: false, message: "Not found." });
});

// Malformed JSON and other unexpected errors: never leak internals.
app.use((error, req, res, next) => {
  if (error?.type === "entity.parse.failed") {
    return res.status(400).json({ success: false, message: "Invalid JSON body." });
  }
  if (error?.type === "entity.too.large") {
    return res.status(413).json({ success: false, message: "Request body too large." });
  }
  if (error?.type === "upload.invalid" || error?.name === "MulterError") {
    return res.status(400).json({
      success: false,
      message:
        error.code === "LIMIT_FILE_SIZE"
          ? "Each image must be 5 MB or smaller."
          : error.type === "upload.invalid"
          ? error.message
          : "Invalid upload.",
    });
  }

  console.error("Unhandled error:", describeError(error, { stack: true }));
  captureException(error, { where: "unhandled", requestId: req.id, userId: req.user?.id });
  return res.status(500).json({ success: false, message: "Something went wrong." });
});

module.exports = app;
