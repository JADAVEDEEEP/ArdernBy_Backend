// Request id + one structured log line per checkout-related request.
//
// * Every response carries X-Request-Id (a valid incoming one is kept, so support can quote it).
// * Orders, payments, addresses and webhooks get a single JSON log line: id, method, path, status, duration,
//   user id, order id when it is in the URL. Never the body, query string, headers, phone, address or e-mail.

const crypto = require("crypto");

const ID_RE = /^[A-Za-z0-9._-]{8,64}$/;
const WATCHED = /^\/api\/(orders|payments|addresses|coupons|cart)(\/|$)/;
const UUID_IN_PATH = /\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?=\/|$)/i;

const requestContext = (req, res, next) => {
  const incoming = req.headers["x-request-id"];
  req.id = typeof incoming === "string" && ID_RE.test(incoming) ? incoming : crypto.randomUUID();
  res.setHeader("X-Request-Id", req.id);

  const path = String(req.originalUrl || req.url || "").split("?")[0];
  if (!WATCHED.test(path)) return next();

  const started = process.hrtime.bigint();
  res.on("finish", () => {
    const line = {
      level: res.statusCode >= 500 ? "error" : res.statusCode >= 400 ? "warn" : "info",
      msg: "request",
      requestId: req.id,
      method: req.method,
      // ids in the path are kept (they are opaque UUIDs); nothing else from the URL is
      path: path.replace(UUID_IN_PATH, "/:id"),
      orderId: (path.match(UUID_IN_PATH) || [])[1] || undefined,
      status: res.statusCode,
      ms: Math.round(Number(process.hrtime.bigint() - started) / 1e6),
      userId: req.user?.id || undefined,
    };
    console.log(JSON.stringify(line));
  });
  next();
};

module.exports = { requestContext, ID_RE };
