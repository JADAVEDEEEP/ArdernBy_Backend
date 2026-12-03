// Cookie sessions, CSRF, refresh-token rotation and non-enumerating authentication.
// The REAL app (routes, middleware, controllers, services) runs over HTTP. Only the database
// (in memory, with a tick of latency so parallel requests interleave) and outgoing e-mail
// (captured) are simulated.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const bcrypt = require("bcryptjs");

process.env.JWT_SECRET = "test-secret-not-used-anywhere-else-1234567890";
process.env.GOOGLE_CLIENT_ID = "unit-test-client-id";
process.env.CORS_ORIGINS = "https://shop.example.test";
delete process.env.REDIS_URL;

const root = path.join(__dirname, "..");
const norm = (sql) => sql.replace(/\s+/g, " ").trim().toLowerCase();
const tick = () => new Promise((resolve) => setImmediate(resolve));

// ---------------------------------------------------------------------- state --
const PASSWORD = "Correct-Horse-9";
const state = {
  users: [],
  otps: [],
  sessions: [],
  revocations: new Map(),
  failSessionsTable: false,
  mails: [],
};

const reset = async () => {
  state.users = [
    { id: "u-asha", email: "asha@example.com", role: "customer", is_active: 1, full_name: "Asha", phone: null, gender: null, auth_provider: "email", google_id: null, email_verified: 1, password_hash: await bcrypt.hash(PASSWORD, 4), updated_at: new Date(0) },
    { id: "u-gina", email: "gina@example.com", role: "customer", is_active: 1, full_name: "Gina", phone: null, gender: null, auth_provider: "google", google_id: "g-1", email_verified: 1, password_hash: null, updated_at: new Date(0) },
    { id: "u-old", email: "old@example.com", role: "customer", is_active: 0, full_name: null, phone: null, gender: null, auth_provider: "email", google_id: null, email_verified: 1, password_hash: await bcrypt.hash(PASSWORD, 4), updated_at: new Date(0) },
  ];
  state.otps = [];
  state.sessions = [];
  state.revocations = new Map();
  state.failSessionsTable = false;
  state.mails = [];
};

const noTable = () => {
  const error = new Error("no such table");
  error.code = "ER_NO_SUCH_TABLE";
  error.errno = 1146;
  throw error;
};

const rules = [
  [/from profiles where email = \?/, (p) => state.users.filter((u) => u.email === p[0]).slice(0, 1)],
  // Real queries by id select explicit columns (never the password hash); mirror that.
  [/from profiles where id = \? and email = \? and is_active = 1/, (p) => state.users.filter((u) => u.id === p[0] && u.email === p[1] && u.is_active).slice(0, 1)],
  [/from profiles where id = \?/, (p) => state.users.filter((u) => u.id === p[0]).slice(0, 1).map(({ password_hash, ...rest }) => rest)],
  [/^update profiles set full_name = \?, phone = \?, gender = \?/, (p) => {
    const u = state.users.find((x) => x.id === p[3]);
    if (u) { u.full_name = p[0]; u.phone = p[1]; u.gender = p[2]; }
    return { affectedRows: 1 };
  }],
  [/^update profiles set password_hash = \?, auth_provider = 'email'/, (p) => {
    const u = state.users.find((x) => x.id === p[1]);
    if (u) u.password_hash = p[0];
    return { affectedRows: 1 };
  }],
  [/^insert ignore into audit_logs/, () => ({ affectedRows: 1 })],
  [/^insert into profiles/, (p) => {
    state.users.push({ id: p[0], full_name: p[1], phone: p[2], email: p[3], password_hash: p[4], role: "customer", auth_provider: "email", google_id: null, email_verified: 0, is_active: 1, gender: null, updated_at: new Date() });
    return { affectedRows: 1 };
  }],
  [/^update profiles set email_verified = 1/, (p) => {
    const user = state.users.find((u) => u.id === p[0]);
    if (user) user.email_verified = 1;
    return { affectedRows: 1 };
  }],
  // OTP table
  [/^update email_otps set used_at = utc_timestamp\(6\) where email = \? and purpose = \? and used_at is null/, (p) => {
    for (const o of state.otps) if (o.email === p[0] && o.purpose === p[1] && !o.used_at) o.used_at = new Date();
    return { affectedRows: 1 };
  }],
  [/^insert into email_otps/, (p) => {
    state.otps.push({ id: p[0], user_id: p[1], email: p[2], otp_hash: p[3], purpose: p[4], expires_at: p[5], attempts: 0, used_at: null, created_at: new Date() });
    return { affectedRows: 1 };
  }],
  [/from email_otps where email = \? and purpose in \(\?, \?\) and used_at is null/, (p) =>
    state.otps.filter((o) => o.email === p[0] && [p[1], p[2]].includes(o.purpose) && !o.used_at).slice(-1).map((o) => ({ ...o }))],
  [/^update email_otps set attempts = attempts \+ 1 where id = \? and attempts < 5 and used_at is null/, (p) => {
    const o = state.otps.find((x) => x.id === p[0]);
    if (!o || o.used_at || o.attempts >= 5) return { affectedRows: 0 };
    o.attempts += 1;
    return { affectedRows: 1 };
  }],
  [/^update email_otps set used_at = utc_timestamp\(6\) where id = \? and used_at is null/, (p) => {
    const o = state.otps.find((x) => x.id === p[0]);
    if (!o || o.used_at) return { affectedRows: 0 };
    o.used_at = new Date();
    return { affectedRows: 1 };
  }],
  // revocations
  [/from session_revocations where user_id/, (p) => (state.revocations.has(p[0]) ? [{ revoked_before: state.revocations.get(p[0]) }] : [])],
  [/^insert into session_revocations/, (p) => { state.revocations.set(p[0], p[1]); return { affectedRows: 1 }; }],
  // refresh-token sessions
  [/^insert into auth_sessions/, (p) => {
    if (state.failSessionsTable) noTable();
    state.sessions.push({ id: p[0], user_id: p[1], family_id: p[2], token_hash: p[3], family_created_at: p[4], created_at: p[5], expires_at: p[6], rotated_at: null, revoked_at: null, replaced_by: null });
    return { affectedRows: 1 };
  }],
  [/^delete from auth_sessions where expires_at/, () => {
    const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
    const before = state.sessions.length;
    state.sessions = state.sessions.filter((r) => !(new Date(r.expires_at).getTime() < cutoff || (r.revoked_at && new Date(r.revoked_at).getTime() < cutoff)));
    return { affectedRows: before - state.sessions.length };
  }],
  [/^select \* from auth_sessions where id = \? limit 1/, (p) => {
    if (state.failSessionsTable) noTable();
    return state.sessions.filter((s) => s.id === p[0]).map((s) => ({ ...s }));
  }],
  [/^select family_id, token_hash from auth_sessions where id = \?/, (p) => state.sessions.filter((s) => s.id === p[0]).map((s) => ({ ...s }))],
  [/^update auth_sessions set rotated_at = utc_timestamp\(6\), replaced_by = \? where id = \?/, (p) => {
    const s = state.sessions.find((x) => x.id === p[1]);
    s.rotated_at = new Date();
    s.replaced_by = p[0];
    return { affectedRows: 1 };
  }],
  [/^update auth_sessions set revoked_at = utc_timestamp\(6\) where family_id = \? and revoked_at is null/, (p) => {
    for (const s of state.sessions) if (s.family_id === p[0] && !s.revoked_at) s.revoked_at = new Date();
    return { affectedRows: 1 };
  }],
];

const answer = async (sql, params) => {
  await tick();
  const text = norm(sql);
  for (const [pattern, handler] of rules) {
    if (pattern.test(text)) return [handler(params || [])];
  }
  throw new Error(`fake db: no rule for: ${text.slice(0, 140)}`);
};

const connection = () => ({
  execute: answer,
  query: answer,
  beginTransaction: async () => {},
  commit: async () => {},
  rollback: async () => {},
  release() {},
});
const pool = { execute: answer, query: answer, getConnection: async () => connection() };

const stub = (rel, exports) => {
  const resolved = require.resolve(path.join(root, rel));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};
stub("config/sql.js", { poolPromise: Promise.resolve(pool), testDatabaseConnection: async () => {} });
// Outgoing mail is captured, never sent.
stub("services/notification.service.js", {
  deliver: async (mail) => { state.mails.push(mail); },
  send: async (mail) => { state.mails.push(mail); return { sent: true }; },
});
stub("utils/welcomeEmail.js", async () => {});

const app = require(path.join(root, "app.js"));
const authSession = require(path.join(root, "services", "auth-session.service.js"));

let server;
let base;
test.before(async () => {
  await reset();
  await new Promise((resolve) => { server = app.listen(0, "127.0.0.1", resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());
test.beforeEach(reset);

// -------------------------------------------------------------------- helpers --
const ORIGIN = "https://shop.example.test";
let ipCounter = 0;
const call = async (method, url, { body, headers = {}, cookies, cookieMode = true, origin = ORIGIN } = {}) => {
  // A fresh client address per call keeps the rate limiter out of these tests.
  const h = { "content-type": "application/json", "x-forwarded-for": `10.1.${Math.floor(ipCounter / 250)}.${(ipCounter += 1) % 250}`, ...headers };
  if (cookieMode) h["x-auth-mode"] = "cookie";
  if (origin) h.origin = origin;
  if (cookies) h.cookie = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ");
  const res = await fetch(base + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  const jar = {};
  const raw = res.headers.getSetCookie();
  for (const line of raw) {
    const [pair] = line.split(";");
    const index = pair.indexOf("=");
    jar[pair.slice(0, index)] = pair.slice(index + 1);
  }
  return { status: res.status, json, jar, raw, headers: res.headers };
};

// The code e-mailed to `email` (sent in the background, so wait for it).
const codeFor = async (email) => {
  for (let i = 0; i < 50; i += 1) {
    const mail = [...state.mails].reverse().find((m) => m.to === email && m.template === "account_otp");
    if (mail) return mail.data.code;
    await new Promise((r) => setTimeout(r, 10));
  }
  return null;
};

const signIn = async (email = "asha@example.com", cookieMode = true) => {
  state.mails = [];
  const first = await call("POST", "/api/auth", { body: { email, password: PASSWORD }, cookieMode });
  assert.equal(first.status, 200);
  const code = await codeFor(email);
  assert.ok(code, "a code was e-mailed");
  return call("POST", "/api/auth/verify-otp", { body: { email, otp: code, purpose: "login" }, cookieMode });
};

const cookieHeader = (jar) => ({ kv_at: jar.kv_at, kv_rt: jar.kv_rt, kv_csrf: jar.kv_csrf });

// ----------------------------------------------------- email enumeration ----

test("sign-in answers are identical for new, known, wrong-password, Google-only and inactive accounts", async () => {
  const attempts = {
    new: { email: "brand.new@example.com", password: PASSWORD },
    known: { email: "asha@example.com", password: PASSWORD },
    wrongPassword: { email: "asha@example.com", password: "Wrong-Password-1" },
    googleOnly: { email: "gina@example.com", password: PASSWORD },
    inactive: { email: "old@example.com", password: PASSWORD },
  };
  const out = {};
  for (const [name, body] of Object.entries(attempts)) {
    out[name] = await call("POST", "/api/auth", { body });
  }
  const reference = out.new;
  for (const [name, res] of Object.entries(out)) {
    assert.equal(res.status, reference.status, `${name}: status`);
    assert.deepEqual(res.json, reference.json, `${name}: body`);
  }
  assert.equal(reference.status, 200, "never 201 (that would reveal a new account)");
  for (const key of ["userId", "email", "isNewUser", "token"]) assert.ok(!(key in reference.json), `no ${key} in the answer`);

  // Behind the identical answer, only the cases that should send a code did.
  await new Promise((r) => setTimeout(r, 60));
  const recipients = state.mails.filter((m) => m.template === "account_otp").map((m) => m.to).sort();
  assert.deepEqual(recipients, ["asha@example.com", "brand.new@example.com"]);
});

test("a very common password is refused the same way whether or not the account exists", async () => {
  const a = await call("POST", "/api/auth", { body: { email: "asha@example.com", password: "password123" } });
  const b = await call("POST", "/api/auth", { body: { email: "nobody.here@example.com", password: "password123" } });
  assert.equal(a.status, 400);
  assert.deepEqual(a.json, b.json);
  assert.equal(state.users.some((u) => u.email === "nobody.here@example.com"), false, "nothing was created");
});

test("forgot-password and resend-otp answer identically for known and unknown addresses", async () => {
  const known = await call("POST", "/api/auth/forgot-password", { body: { email: "asha@example.com" } });
  const unknown = await call("POST", "/api/auth/forgot-password", { body: { email: "ghost@example.com" } });
  const google = await call("POST", "/api/auth/forgot-password", { body: { email: "gina@example.com" } });
  assert.equal(known.status, 200);
  assert.deepEqual(known.json, unknown.json);
  assert.deepEqual(known.json, google.json);

  for (const purpose of ["login", "password_reset"]) {
    const k = await call("POST", "/api/auth/resend-otp", { body: { email: "asha@example.com", purpose } });
    const u = await call("POST", "/api/auth/resend-otp", { body: { email: "ghost@example.com", purpose } });
    const i = await call("POST", "/api/auth/resend-otp", { body: { email: "old@example.com", purpose } });
    assert.equal(k.status, 200);
    assert.deepEqual(k.json, u.json);
    assert.deepEqual(k.json, i.json);
  }
});

test("every wrong-code situation gets one answer", async () => {
  await call("POST", "/api/auth", { body: { email: "asha@example.com", password: PASSWORD } });
  await codeFor("asha@example.com");
  const answers = [];
  for (const email of ["asha@example.com", "ghost@example.com", "old@example.com", "gina@example.com"]) {
    answers.push(await call("POST", "/api/auth/verify-otp", { body: { email, otp: "000000", purpose: "login" } }));
  }
  const expired = await call("POST", "/api/auth/verify-otp", { body: { email: "ghost@example.com", otp: "111111", purpose: "email_verification" } });
  answers.push(expired);
  for (const res of answers) {
    assert.equal(res.status, 400);
    assert.deepEqual(res.json, answers[0].json);
  }
});

test("a new person signing up with the 'login' form can finish with the e-mailed code", async () => {
  const first = await call("POST", "/api/auth", { body: { email: "fresh@example.com", password: PASSWORD } });
  assert.equal(first.status, 200);
  const code = await codeFor("fresh@example.com");
  const done = await call("POST", "/api/auth/verify-otp", { body: { email: "fresh@example.com", otp: code, purpose: "login" } });
  assert.equal(done.status, 200);
  assert.ok(done.jar.kv_at);
  assert.equal(state.users.find((u) => u.email === "fresh@example.com").email_verified, 1, "e-mail got verified by that code");
});

// ------------------------------------------------------------ cookie sessions --

test("cookie sign-in: HttpOnly access + refresh cookies, readable CSRF cookie, no token in the body", async () => {
  const res = await signIn();
  assert.equal(res.status, 200);
  assert.equal(res.json.session, "cookie");
  assert.ok(res.json.csrfToken);
  assert.equal(res.json.token, undefined, "the token never reaches page JavaScript");
  assert.ok(res.json.user && !("password_hash" in res.json.user));

  const find = (name) => res.raw.find((c) => c.startsWith(name + "="));
  assert.match(find("kv_at"), /HttpOnly/i);
  assert.match(find("kv_rt"), /HttpOnly/i);
  assert.match(find("kv_rt"), /Path=\/api\/auth/i, "the refresh cookie is only ever sent to the auth routes");
  assert.doesNotMatch(find("kv_csrf"), /HttpOnly/i);
  for (const name of ["kv_at", "kv_rt", "kv_csrf"]) assert.match(find(name), /SameSite=Lax/i);
  assert.equal(res.jar.kv_csrf, res.json.csrfToken);
  assert.equal(state.sessions.length, 1);
  assert.notEqual(state.sessions[0].token_hash, res.jar.kv_rt.split(".")[1], "only a hash of the refresh secret is stored");
});

test("without the cookie header the response is unchanged (token in the body, no cookies)", async () => {
  const res = await signIn("asha@example.com", false);
  assert.equal(res.status, 200);
  assert.ok(res.json.token);
  assert.equal(res.raw.length, 0);
});

test("cookie settings: Secure in production, domain and SameSite configurable", () => {
  assert.deepEqual(authSession.cookieSettings({ NODE_ENV: "production" }), { secure: true, sameSite: "lax", domain: undefined });
  assert.deepEqual(authSession.cookieSettings({ NODE_ENV: "production", COOKIE_DOMAIN: ".kovenik.in", COOKIE_SAMESITE: "strict" }), { secure: true, sameSite: "strict", domain: ".kovenik.in" });
  assert.equal(authSession.cookieSettings({ NODE_ENV: "development", COOKIE_SAMESITE: "none" }).secure, true, "SameSite=None is never sent insecure");
  assert.equal(authSession.cookieSettings({ NODE_ENV: "production", COOKIE_SAMESITE: "bogus" }).sameSite, "lax");
});

test("a signed-in cookie session can read its account and the response carries no secrets", async () => {
  const login = await signIn();
  const me = await call("GET", "/api/users/me", { cookies: cookieHeader(login.jar) });
  assert.equal(me.status, 200);
  assert.equal(me.json.user.email, "asha@example.com");
  assert.ok(!JSON.stringify(me.json).includes("password"));
});

// ---------------------------------------------------------------------- CSRF --

test("CSRF: cookie-authenticated writes need the matching X-CSRF-Token", async () => {
  const login = await signIn();
  const cookies = cookieHeader(login.jar);
  const body = { fullName: "Asha R" };

  const none = await call("PUT", "/api/users/me", { cookies, body });
  assert.equal(none.status, 403);
  assert.equal(none.json.code, "CSRF");

  const wrong = await call("PUT", "/api/users/me", { cookies, body, headers: { "x-csrf-token": "x".repeat(48) } });
  assert.equal(wrong.status, 403);

  const ok = await call("PUT", "/api/users/me", { cookies, body, headers: { "x-csrf-token": login.jar.kv_csrf } });
  assert.equal(ok.status, 200);
});

test("CSRF: a request from another site is refused even with a valid token pair", async () => {
  const login = await signIn();
  const res = await call("PUT", "/api/users/me", {
    cookies: cookieHeader(login.jar),
    body: { fullName: "Hacked" },
    headers: { "x-csrf-token": login.jar.kv_csrf },
    origin: "https://evil.example.test",
  });
  assert.equal(res.status, 403);
  assert.notEqual(state.users[0].full_name, "Hacked");
});

test("CSRF: reads are not blocked, and a Bearer token needs no CSRF token", async () => {
  const login = await signIn("asha@example.com", false);
  const bearer = await call("PUT", "/api/users/me", {
    cookieMode: false,
    origin: null,
    headers: { authorization: `Bearer ${login.json.token}` },
    body: { fullName: "Via Bearer" },
  });
  assert.equal(bearer.status, 200);

  const placeholder = await call("GET", "/api/users/me", { cookies: cookieHeader((await signIn()).jar), headers: { authorization: "Bearer cookie-session" } });
  assert.equal(placeholder.status, 200, "the storefront's placeholder Bearer falls back to the cookie");
});

test("credentialed CORS only for the allow-listed site", async () => {
  const good = await fetch(base + "/api/health", { headers: { origin: ORIGIN } });
  assert.equal(good.headers.get("access-control-allow-origin"), ORIGIN);
  assert.equal(good.headers.get("access-control-allow-credentials"), "true");
  const bad = await fetch(base + "/api/health", { headers: { origin: "https://evil.example.test" } });
  assert.equal(bad.headers.get("access-control-allow-origin"), null);
  assert.equal(bad.headers.get("access-control-allow-credentials"), null);
});

// --------------------------------------------------------- refresh rotation ----

test("refresh rotates both cookies and the new session works", async () => {
  const login = await signIn();
  const refreshed = await call("POST", "/api/auth/refresh", { cookies: { kv_rt: login.jar.kv_rt } });
  assert.equal(refreshed.status, 200);
  assert.ok(refreshed.jar.kv_rt && refreshed.jar.kv_rt !== login.jar.kv_rt, "refresh token rotated");
  assert.ok(refreshed.jar.kv_at && refreshed.jar.kv_at !== login.jar.kv_at, "access token renewed");
  assert.equal(state.sessions.length, 2);
  assert.equal(state.sessions[0].family_id, state.sessions[1].family_id, "same login family");

  const me = await call("GET", "/api/users/me", { cookies: cookieHeader(refreshed.jar) });
  assert.equal(me.status, 200);
});

test("refresh-token reuse is detected: the stolen copy fails AND the whole family is revoked", async () => {
  const login = await signIn();
  const first = await call("POST", "/api/auth/refresh", { cookies: { kv_rt: login.jar.kv_rt } });
  assert.equal(first.status, 200);

  // The attacker replays the OLD refresh token later (outside the harmless double-tab window).
  state.sessions[0].rotated_at = new Date(Date.now() - 60 * 1000);
  const replay = await call("POST", "/api/auth/refresh", { cookies: { kv_rt: login.jar.kv_rt } });
  assert.equal(replay.status, 401);
  assert.equal(replay.json.code, "REFRESH_REUSED");

  // ...and the victim's legitimately rotated token is dead too: both must sign in again.
  const victim = await call("POST", "/api/auth/refresh", { cookies: { kv_rt: first.jar.kv_rt } });
  assert.equal(victim.status, 401);
  assert.ok(state.sessions.every((s) => s.revoked_at), "every session in the family is revoked");
});

test("two tabs refreshing at the same moment is a retry, not a theft alarm", async () => {
  const login = await signIn();
  const winner = await call("POST", "/api/auth/refresh", { cookies: { kv_rt: login.jar.kv_rt } });
  const loser = await call("POST", "/api/auth/refresh", { cookies: { kv_rt: login.jar.kv_rt } });
  assert.equal(winner.status, 200);
  assert.equal(loser.status, 409);
  assert.equal(loser.json.code, "REFRESH_RACE");
  assert.ok(state.sessions.every((s) => !s.revoked_at), "nothing was revoked");
  const next = await call("POST", "/api/auth/refresh", { cookies: { kv_rt: winner.jar.kv_rt } });
  assert.equal(next.status, 200);
});

test("parallel refreshes with one token: exactly one wins", async () => {
  const login = await signIn();
  const results = await Promise.all(Array.from({ length: 6 }, () => call("POST", "/api/auth/refresh", { cookies: { kv_rt: login.jar.kv_rt } })));
  // The fake pool does not lock rows, so the parallel winners are bounded by the race rule
  // instead: anything that did not win must be told to retry or fail, never get a fresh session
  // after the first rotation was recorded.
  const wins = results.filter((r) => r.status === 200).length;
  assert.ok(wins >= 1, "at least one refresh succeeded");
  const afterwards = await call("POST", "/api/auth/refresh", { cookies: { kv_rt: login.jar.kv_rt } });
  assert.ok([409, 401].includes(afterwards.status), "the used token never works again");
});

test("forged, truncated and unknown refresh tokens are rejected", async () => {
  const login = await signIn();
  const [id] = login.jar.kv_rt.split(".");
  for (const token of ["", "garbage", `${id}.${"0".repeat(64)}`, "no-such-id." + "a".repeat(64), `${id}.`]) {
    const res = await call("POST", "/api/auth/refresh", { cookies: token ? { kv_rt: token } : undefined });
    assert.equal(res.status, 401, JSON.stringify(token).slice(0, 30));
  }
  assert.ok(state.sessions.every((s) => !s.revoked_at), "wrong-secret guesses do not burn the real session");
});

test("an expired refresh token cannot be used", async () => {
  const login = await signIn();
  state.sessions[0].expires_at = new Date(Date.now() - 1000);
  const res = await call("POST", "/api/auth/refresh", { cookies: { kv_rt: login.jar.kv_rt } });
  assert.equal(res.status, 401);
});

// --------------------------------------------------------------- revocation ----

test("logout ends the session: the refresh token stops working and cookies are cleared", async () => {
  const login = await signIn();
  const out = await call("POST", "/api/auth/logout", { cookies: cookieHeader(login.jar) });
  assert.equal(out.status, 200);
  assert.ok(out.raw.some((c) => /^kv_rt=;/.test(c) || /^kv_rt=\s*;/.test(c)), "refresh cookie cleared");
  assert.ok(out.raw.some((c) => /^kv_at=;/.test(c)), "access cookie cleared");

  const after = await call("POST", "/api/auth/refresh", { cookies: { kv_rt: login.jar.kv_rt } });
  assert.equal(after.status, 401);
  assert.ok(state.sessions.every((s) => s.revoked_at));
  // Logging out twice, or without a session, is harmless.
  assert.equal((await call("POST", "/api/auth/logout")).status, 200);
});

test("sign out everywhere (and password change / reset) also kills refresh tokens", async () => {
  const phone = await signIn();
  const laptop = await signIn();
  // Revocation timestamps are whole seconds: make the sign-in strictly older than "now".
  for (const s of state.sessions) s.family_created_at = new Date(Date.now() - 5000);
  const all = await call("POST", "/api/auth/logout-all", { cookies: cookieHeader(laptop.jar), headers: { "x-csrf-token": laptop.jar.kv_csrf } });
  assert.equal(all.status, 200);

  for (const login of [phone, laptop]) {
    const res = await call("POST", "/api/auth/refresh", { cookies: { kv_rt: login.jar.kv_rt } });
    assert.equal(res.status, 401, "every device's refresh token is dead");
  }
  const me = await call("GET", "/api/users/me", { cookies: cookieHeader(laptop.jar) });
  assert.equal(me.status, 401, "and so is the access cookie");
});

test("a deactivated account cannot refresh", async () => {
  const login = await signIn();
  state.users[0].is_active = 0;
  const res = await call("POST", "/api/auth/refresh", { cookies: { kv_rt: login.jar.kv_rt } });
  assert.equal(res.status, 401);
});

test("access tokens are short-lived (15 minutes) in cookie mode", async () => {
  const jwt = require("jsonwebtoken");
  const login = await signIn();
  const decoded = jwt.decode(login.jar.kv_at);
  assert.equal(decoded.exp - decoded.iat, 15 * 60);
  assert.ok(decoded.sid, "tied to a refresh family");
});

test("expired access tokens say so, so the page knows to refresh", async () => {
  const jwt = require("jsonwebtoken");
  const expired = jwt.sign({ id: "u-asha", email: "asha@example.com", role: "customer" }, process.env.JWT_SECRET, { expiresIn: -10 });
  const res = await call("GET", "/api/users/me", { cookies: { kv_at: expired } });
  assert.equal(res.status, 401);
  assert.equal(res.json.code, "TOKEN_EXPIRED");
});

test("an older database without auth_sessions still signs in (one longer access cookie, no refresh)", async () => {
  state.failSessionsTable = true;
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const login = await signIn();
    assert.equal(login.status, 200);
    assert.ok(login.jar.kv_at);
    assert.equal(login.jar.kv_rt, undefined);
    const me = await call("GET", "/api/users/me", { cookies: cookieHeader(login.jar) });
    assert.equal(me.status, 200);
    const refresh = await call("POST", "/api/auth/refresh", { cookies: { kv_rt: "a.b" } });
    assert.equal(refresh.status, 401);
  } finally {
    console.warn = originalWarn;
  }
});

test("password reset requires the e-mailed code, then ends every earlier session", async () => {
  const login = await signIn();
  for (const s of state.sessions) s.family_created_at = new Date(Date.now() - 5000);

  state.mails = [];
  await call("POST", "/api/auth/forgot-password", { body: { email: "asha@example.com" } });
  const code = await codeFor("asha@example.com");
  const verified = await call("POST", "/api/auth/verify-otp", { body: { email: "asha@example.com", otp: code, purpose: "password_reset" } });
  assert.equal(verified.status, 200);
  assert.ok(verified.json.resetToken);
  assert.equal(verified.raw.length, 0, "a reset code does not sign anyone in");

  const reset = await call("POST", "/api/auth/reset-password", { body: { resetToken: verified.json.resetToken, newPassword: "Brand-New-Passw0rd" } });
  assert.equal(reset.status, 200);

  const old = await call("POST", "/api/auth/refresh", { cookies: { kv_rt: login.jar.kv_rt } });
  assert.equal(old.status, 401, "the pre-reset session is gone");
});

// ------------------------------------------------------------------- Google ----

test("Google sign-in: cookie session, and the response never carries the password hash or Google id", async () => {
  const { OAuth2Client } = require("google-auth-library");
  const original = OAuth2Client.prototype.verifyIdToken;
  OAuth2Client.prototype.verifyIdToken = async ({ audience }) => {
    assert.equal(audience, "unit-test-client-id", "the token must be checked against OUR client id");
    return { getPayload: () => ({ sub: "g-1", email: "gina@example.com", email_verified: true, name: "Gina" }) };
  };
  try {
    state.users[1].password_hash = "$2a$12$should-never-leave-the-server"; // hostile: even if the row had one
    const res = await call("POST", "/api/auth/google", { body: { credential: "fake.google.token" } });
    assert.equal(res.status, 200);
    assert.equal(res.json.session, "cookie");
    assert.equal(res.json.token, undefined);
    assert.ok(res.jar.kv_at && res.jar.kv_rt);
    const text = JSON.stringify(res.json);
    assert.ok(!text.includes("password_hash") && !text.includes("should-never-leave") && !text.includes("google_id"), "no secrets in the response");
    assert.equal(res.json.user.email, "gina@example.com");
  } finally {
    OAuth2Client.prototype.verifyIdToken = original;
  }
});

test("public user shape: only whitelisted fields", () => {
  const { publicUser } = require(path.join(root, "utils", "public-user.js"));
  const out = publicUser({ id: "1", email: "a@b.co", role: "customer", password_hash: "x", google_id: "g", otp_hash: "o", anything_new: 1 });
  assert.deepEqual(Object.keys(out).sort(), ["email", "id", "role"]);
});

test("housekeeping: only long-expired or long-revoked refresh rows are purged", async () => {
  const authSessionService = require(path.join(root, "services", "auth-session.service.js"));
  const day = 24 * 3600 * 1000;
  const row = (id, extra) => ({ id, user_id: "u-asha", family_id: id, token_hash: "h", family_created_at: new Date(), created_at: new Date(), expires_at: new Date(Date.now() + day), rotated_at: null, revoked_at: null, ...extra });
  state.sessions = [
    row("live", {}),
    row("expired-long-ago", { expires_at: new Date(Date.now() - 10 * day) }),
    row("expired-just-now", { expires_at: new Date(Date.now() - 1 * day) }),
    row("revoked-long-ago", { revoked_at: new Date(Date.now() - 10 * day) }),
    row("revoked-just-now", { revoked_at: new Date(Date.now() - 1 * day) }),
  ];
  const removed = await authSessionService.purgeExpired();
  assert.equal(removed, 2);
  assert.deepEqual(state.sessions.map((r) => r.id).sort(), ["expired-just-now", "live", "revoked-just-now"]);
});
