// Error monitoring. With SENTRY_DSN set (and `npm i @sentry/node`) errors go to Sentry; otherwise they are
// written as one structured JSON line (never throws, never logs PII: messages go through safe-log first).

const { describeError } = require("./safe-log");

let sentry = null;
let tried = false;

const load = () => {
  if (tried) return sentry;
  tried = true;
  if (!process.env.SENTRY_DSN) return null;
  try {
    // eslint-disable-next-line global-require, import/no-unresolved
    const S = require("@sentry/node");
    S.init({
      dsn: process.env.SENTRY_DSN,
      environment: process.env.NODE_ENV || "development",
      sendDefaultPii: false,
      // Belt and braces: drop anything that looks like customer data before it leaves the server.
      beforeSend(event) {
        if (event.request) {
          delete event.request.data;
          delete event.request.cookies;
          delete event.request.headers;
          delete event.request.query_string;
        }
        return event;
      },
    });
    sentry = S;
  } catch (_error) {
    console.warn("SENTRY_DSN is set but @sentry/node is not installed: errors are logged only.");
  }
  return sentry;
};

// context: { requestId, orderId, userId, where }
const captureException = (error, context = {}) => {
  try {
    console.error(
      JSON.stringify({
        level: "error",
        msg: "exception",
        where: context.where,
        requestId: context.requestId,
        orderId: context.orderId,
        userId: context.userId,
        error: describeError(error, { stack: true }),
      })
    );
    const S = load();
    if (S) {
      S.withScope((scope) => {
        scope.setTags({ where: context.where || "api", requestId: context.requestId || "n/a" });
        if (context.orderId) scope.setTag("orderId", context.orderId);
        if (context.userId) scope.setUser({ id: context.userId });
        S.captureException(error);
      });
    }
  } catch (_reporting) {
    // monitoring must never break a request
  }
};

const _resetForTests = () => {
  sentry = null;
  tried = false;
};

module.exports = { captureException, _resetForTests };
