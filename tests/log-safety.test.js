// Server logs must not carry customer data (e-mail addresses, codes, tokens, SQL).
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const { describeError, mask } = require(path.join(__dirname, "..", "utils", "safe-log.js"));

test("database errors are reduced to codes: no SQL, no values", () => {
  const error = new Error("Duplicate entry 'jane.doe@example.com' for key 'profiles.email'");
  error.code = "ER_DUP_ENTRY";
  error.errno = 1062;
  error.sqlMessage = error.message;
  error.sql = "INSERT INTO profiles (email) VALUES ('jane.doe@example.com')";
  const text = describeError(error);
  assert.match(text, /ER_DUP_ENTRY/);
  assert.doesNotMatch(text, /jane|INSERT|profiles|Duplicate entry/i);
});

test("other errors keep their message but lose e-mail addresses, long tokens and 6-digit codes", () => {
  const text = describeError(new Error("Mailer rejected jane.doe@example.com with code 482913 token " + "a".repeat(40)));
  assert.doesNotMatch(text, /jane|482913|aaaaaaaa/);
  assert.match(text, /\[email\]/);
  assert.match(text, /Mailer rejected/);
});

test("card-like numbers are masked and odd inputs never throw", () => {
  assert.doesNotMatch(mask("card 4111111111111111 ok"), /4111111111111111/);
  assert.equal(describeError(null), "unknown error");
  assert.equal(typeof describeError("plain string with a@b.co"), "string");
  assert.doesNotMatch(describeError("plain string with a@b.co"), /a@b\.co/);
});

test("stack traces (file:line only) are available for unexpected errors and carry no message text", () => {
  const error = new Error("secret@example.com exploded");
  const text = describeError(error, { stack: true });
  assert.doesNotMatch(text, /secret@example\.com/);
  assert.match(text, /at /);
});

test("Indian phone numbers are masked in every common format", () => {
  for (const phone of ["9876543210", "+91 98765 43210", "+919876543210", "09876543210", "98765-43210"]) {
    const text = describeError(new Error(`Could not text ${phone} about order`));
    assert.doesNotMatch(text, /98765|43210/, phone);
    assert.match(text, /\[phone\]/);
  }
});
