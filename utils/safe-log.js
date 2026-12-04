// Error text that is safe to put in server logs.
//
// Logging a raw error object can leak customer data: MySQL "Duplicate entry 'jane@x.com'",
// driver errors that carry the statement, mailer errors that echo the recipient, payment
// errors with ids. Logs are copied to dashboards and support tickets, so:
//   * database / driver errors are reduced to their codes (no message, no SQL),
//   * everything else keeps its message with e-mail addresses, long tokens, 6-digit codes
//     and card-like numbers masked,
//   * a stack trace (file and line only) is optional, for unexpected errors.

const EMAIL = /[^\s'"<>(),;:]+@[^\s'"<>(),;:]+/g;
const LONG_TOKEN = /\b[A-Za-z0-9_\-+/=.]{32,}\b/g;
// Indian mobile numbers (with or without +91 / 0): must never reach a log line.
const PHONE = /(?<!\d)(?:\+?91[\s-]?|0)?[6-9]\d{4}[\s-]?\d{5}(?!\d)/g;
const CODE = /\b\d{6}\b/g;
const CARD = /\b\d{13,19}\b/g;

const mask = (text) =>
  String(text)
    .replace(EMAIL, "[email]")
    .replace(CARD, "[number]")
    .replace(PHONE, "[phone]")
    .replace(LONG_TOKEN, "[token]")
    .replace(CODE, "[code]");

const isDriverError = (error) =>
  Boolean(error.sqlMessage || error.sqlState || error.sql || error.responseCode || error.command) ||
  (typeof error.code === "string" && /^(ER_|PROTOCOL_|ECONN|ETIMEDOUT|EAI_|EPROTO)/.test(error.code));

const describeError = (error, { stack = false } = {}) => {
  if (error == null) return "unknown error";
  if (typeof error !== "object") return mask(error).slice(0, 300);

  const parts = [error.name || "Error"];
  if (error.code) parts.push(String(error.code));
  if (error.errno && typeof error.errno === "number") parts.push(`errno ${error.errno}`);
  if (!isDriverError(error) && error.message) parts.push(mask(error.message).slice(0, 300));

  let text = parts.join(" | ");
  if (stack && typeof error.stack === "string") {
    const frames = error.stack
      .split("\n")
      .filter((line) => /^\s+at /.test(line))
      .slice(0, 6)
      .map((line) => line.trim());
    if (frames.length) text += "\n  " + frames.join("\n  ");
  }
  return text;
};

module.exports = { describeError, mask };
