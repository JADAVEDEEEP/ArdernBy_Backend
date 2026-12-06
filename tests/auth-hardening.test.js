// Regression tests for the authentication hardening done in the 2026-11-28 security audit.
// The REAL auth / user services and auth middleware run; only the database is simulated
// (in memory, with a tick of latency on every query so parallel requests really interleave).
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");

process.env.JWT_SECRET = "test-secret-not-used-anywhere-else-1234567890";
process.env.GOOGLE_CLIENT_ID = "unit-test-client-id";
delete process.env.CORS_ORIGINS;

const root = path.join(__dirname, "..");
const norm = (sql) => sql.replace(/\s+/g, " ").trim().toLowerCase();
const hashOtp = (otp) => crypto.createHash("sha256").update(otp).digest("hex");

// ------------------------------------------------------------------ fake DB --
const state = {
  otps: [],
  revocations: new Map(), // user id -> revoked_before (seconds)
  users: [
    { id: "u-cust", email: "cust@example.com", role: "customer", is_active: 1, full_name: "Cust", phone: null, gender: null, auth_provider: "email", email_verified: 1, password_hash: null, updated_at: new Date(0) },
  ],
  passwordUpdates: 0,
};

const tick = () => new Promise((resolve) => setImmediate(resolve));

const rules = [
  [/from email_otps where email = \? and purpose in \(\?, \?\) and used_at is null/, (p) =>
    state.otps.filter((o) => o.email === p[0] && [p[1], p[2]].includes(o.purpose) && !o.used_at).slice(0, 1).map((o) => ({ ...o }))],
  // The atomic claim: counts the attempt only while it is still allowed.
  [/^update email_otps set attempts = attempts \+ 1 where id = \? and attempts < 5 and used_at is null/, (p) => {
    const otp = state.otps.find((o) => o.id === p[0]);
    if (!otp || otp.used_at || otp.attempts >= 5) return { affectedRows: 0 };
    otp.attempts += 1;
    return { affectedRows: 1 };
  }],
  [/^update email_otps set used_at = utc_timestamp\(6\) where id = \? and used_at is null/, (p) => {
    const otp = state.otps.find((o) => o.id === p[0]);
    if (!otp || otp.used_at) return { affectedRows: 0 };
    otp.used_at = new Date();
    return { affectedRows: 1 };
  }],
  [/from session_revocations where user_id/, (p) =>
    state.revocations.has(p[0]) ? [{ revoked_before: state.revocations.get(p[0]) }] : []],
  [/^insert into session_revocations/, (p) => {
    state.revocations.set(p[0], p[1]);
    return { affectedRows: 1 };
  }],
  [/from profiles where id = \? limit 1/, (p) => state.users.filter((u) => u.id === p[0])],
  [/select password_hash, auth_provider from profiles where id = \?/, (p) =>
    state.users.filter((u) => u.id === p[0]).map((u) => ({ password_hash: u.password_hash, auth_provider: u.auth_provider }))],
  [/^update profiles set password_hash = \?/, (p) => {
    const user = state.users.find((u) => u.id === p[1]);
    if (user) user.password_hash = p[0];
    state.passwordUpdates += 1;
    return { affectedRows: 1 };
  }],
];

const answer = async (sql, params) => {
  await tick();
  const text = norm(sql);
  for (const [pattern, handler] of rules) {
    if (pattern.test(text)) {
      const out = handler(params || []);
      return Array.isArray(out) ? [out] : [out];
    }
  }
  throw new Error(`fake db: no rule for: ${text.slice(0, 160)}`);
};

const pool = {
  execute: answer,
  query: answer,
  getConnection: async () => ({ execute: answer, query: answer, release() {} }),
};

const sqlPath = require.resolve(path.join(root, "config", "sql.js"));
require.cache[sqlPath] = {
  id: sqlPath,
  filename: sqlPath,
  loaded: true,
  exports: { poolPromise: Promise.resolve(pool), testDatabaseConnection: async () => {} },
};

const authService = require(path.join(root, "services", "auth.service.js"));
const userService = require(path.join(root, "services", "user.service.js"));
const { authenticateToken } = require(path.join(root, "middleware", "auth.middleware.js"));
const { passwordProblem } = require(path.join(root, "utils", "password-policy.js"));
const { checkProductionConfig } = require(path.join(root, "config", "startup-check.js"));

const seedOtp = (code = "123456", extra = {}) => {
  state.otps.length = 0;
  state.otps.push({
    id: "otp-1",
    user_id: "u-cust",
    email: "cust@example.com",
    otp_hash: hashOtp(code),
    purpose: "login",
    expires_at: new Date(Date.now() + 5 * 60 * 1000),
    attempts: 0,
    used_at: null,
    ...extra,
  });
};

const verify = (otp) =>
  authService
    .verifyUserOTP({ email: "cust@example.com", otp, purpose: "login" })
    .then((value) => ({ ok: true, value }))
    .catch((error) => ({ ok: false, message: error.message }));

// ---------------------------------------------------------------- OTP -------

test("OTP: a burst of parallel wrong guesses is capped at 5, not unlimited", async () => {
  seedOtp("123456");
  const results = await Promise.all(Array.from({ length: 30 }, (_, i) => verify(String(100000 + i))));

  // Every failure now reads the same (no "too many attempts" vs "wrong code" tell), so the
  // proof is in the counter: only 5 attempts were ever claimed, i.e. evaluated.
  assert.ok(results.every((r) => !r.ok && /invalid or expired/i.test(r.message)));
  assert.equal(state.otps[0].attempts, 5);

  // The right code no longer works once the guesses are used up.
  const late = await verify("123456");
  assert.equal(late.ok, false);
});

test("OTP: the correct code works once, even when sent twice in parallel", async () => {
  seedOtp("654321");
  const results = await Promise.all([verify("654321"), verify("654321"), verify("654321")]);
  const winners = results.filter((r) => r.ok);
  assert.equal(winners.length, 1, "exactly one request may turn the code into a session");
  assert.ok(winners[0].value.token);
});

test("OTP: an expired code is refused", async () => {
  seedOtp("111222", { expires_at: new Date(Date.now() - 1000) });
  const result = await verify("111222");
  assert.equal(result.ok, false);
  assert.match(result.message, /invalid or expired/i);
});

// ---------------------------------------------------------------- Google ----

test("Google sign-in fails closed when no client id is configured (no audience = any app's token)", async () => {
  const saved = process.env.GOOGLE_CLIENT_ID;
  delete process.env.GOOGLE_CLIENT_ID;
  try {
    await assert.rejects(() => authService.googleLogin("any.google.token"), /not available/i);
  } finally {
    process.env.GOOGLE_CLIENT_ID = saved;
  }
});

// -------------------------------------------------------------- sessions ----

const runMiddleware = async (token) => {
  const req = { headers: { authorization: `Bearer ${token}` } };
  let status = null;
  const res = {
    status(code) { status = code; return this; },
    json() { return this; },
  };
  let passed = false;
  await authenticateToken(req, res, () => { passed = true; });
  return { passed, status, user: req.user };
};

test("customer sessions can be revoked: tokens issued before the revocation stop working", async () => {
  state.revocations.clear();
  const iat = Math.floor(Date.now() / 1000) - 60;
  const old = jwt.sign({ id: "u-cust", email: "cust@example.com", role: "customer", iat }, process.env.JWT_SECRET, { expiresIn: "7d" });

  assert.equal((await runMiddleware(old)).passed, true);

  state.revocations.set("u-cust", Math.floor(Date.now() / 1000));
  require("../utils/auth-cache").clearAuthCache(); // the app does this inside revokeAll
  const after = await runMiddleware(old);
  assert.equal(after.passed, false);
  assert.equal(after.status, 401);

  // A token issued after the revocation is fine.
  const fresh = jwt.sign({ id: "u-cust", email: "cust@example.com", role: "customer", iat: Math.floor(Date.now() / 1000) + 5 }, process.env.JWT_SECRET, { expiresIn: "7d" });
  assert.equal((await runMiddleware(fresh)).passed, true);
});

test("changing the password signs every earlier session out", async () => {
  state.revocations.clear();
  const bcrypt = require("bcryptjs");
  state.users[0].password_hash = await bcrypt.hash("Old-Passw0rd!", 4);
  const iat = Math.floor(Date.now() / 1000) - 30;
  const stolen = jwt.sign({ id: "u-cust", email: "cust@example.com", role: "customer", iat }, process.env.JWT_SECRET, { expiresIn: "7d" });
  assert.equal((await runMiddleware(stolen)).passed, true);

  await userService.changePassword({ userId: "u-cust", currentPassword: "Old-Passw0rd!", newPassword: "A-Much-Better-Passw0rd" });

  assert.ok(state.revocations.has("u-cust"), "a revocation was recorded");
  assert.equal((await runMiddleware(stolen)).passed, false);
});

test("changing the password refuses weak passwords and a wrong current password", async () => {
  const bcrypt = require("bcryptjs");
  state.users[0].password_hash = await bcrypt.hash("Old-Passw0rd!", 4);
  const before = state.passwordUpdates;

  await assert.rejects(() => userService.changePassword({ userId: "u-cust", currentPassword: "Old-Passw0rd!", newPassword: "password123" }), /too common/i);
  await assert.rejects(() => userService.changePassword({ userId: "u-cust", currentPassword: "wrong", newPassword: "A-Much-Better-Passw0rd" }), /incorrect/i);
  assert.equal(state.passwordUpdates, before);
});

// ---------------------------------------------------------------- policy ----

test("password policy", () => {
  assert.equal(passwordProblem("A-Much-Better-Passw0rd"), null);
  assert.match(passwordProblem("short"), /at least 8/);
  assert.match(passwordProblem("12345678"), /common/);
  assert.match(passwordProblem("Password123"), /common/);
  assert.match(passwordProblem("aaaaaaaaaa"), /repeated/);
  assert.match(passwordProblem("x".repeat(73)), /too long/);
  assert.match(passwordProblem("é".repeat(40)), /too long/, "the limit is bytes, matching bcrypt");
  assert.match(passwordProblem("jane.doe@example.com", { email: "jane.doe@example.com" }), /email/);
  assert.match(passwordProblem({}), /invalid/i);
});

// ---------------------------------------------------------------- startup ----

test("production refuses to start with a short or missing JWT secret; development only warns", () => {
  const quiet = { warn() {} };
  assert.throws(() => checkProductionConfig({ NODE_ENV: "production", JWT_SECRET: "short" }, quiet), /JWT_SECRET/);
  assert.throws(() => checkProductionConfig({ NODE_ENV: "production" }, quiet), /JWT_SECRET/);
  assert.doesNotThrow(() => checkProductionConfig({ NODE_ENV: "production", JWT_SECRET: "x".repeat(40), GOOGLE_CLIENT_ID: "id" }, quiet));

  const warnings = [];
  assert.doesNotThrow(() => checkProductionConfig({ NODE_ENV: "development", JWT_SECRET: "short" }, { warn: (m) => warnings.push(m) }));
  assert.ok(warnings.some((w) => /JWT_SECRET/.test(w)));
});
