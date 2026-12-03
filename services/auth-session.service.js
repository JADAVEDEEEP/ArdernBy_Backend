// Cookie sessions: HttpOnly access cookie + rotating refresh cookie + CSRF double-submit.
//
//   kv_at    access JWT (15 min)             HttpOnly, Secure, SameSite   -> read by the API only
//   kv_rt    refresh token "<id>.<secret>"   HttpOnly, Secure, SameSite, path /api/auth
//   kv_csrf  random value                    readable by the page's JS (double-submit token)
//
// Refresh tokens rotate on every use. Presenting an already-used token again after the short
// race window means it was copied: the whole family (every descendant) is revoked.
// Session revocation (password change/reset, sign-out-everywhere, deactivation) also cuts
// refresh tokens, because /refresh checks session_revocations against the family's start.
//
// The browser JS never sees the access or refresh token, so an XSS bug cannot steal a session.

const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const { poolPromise } = require("../config/sql");
const { getJwtSecret } = require("../config/jwt");
const sessionService = require("./session.service");

const COOKIE_ACCESS = "kv_at";
const COOKIE_REFRESH = "kv_rt";
const COOKIE_CSRF = "kv_csrf";
const SENTINEL = "cookie-session"; // what the storefront keeps in localStorage instead of a token
const REFRESH_PATH = "/api/auth";

const ACCESS_TTL_SECONDS = 15 * 60;
const RACE_WINDOW_MS = 10 * 1000;

const STAFF = new Set(["admin", "superadmin"]);
// Idle lifetime of one refresh token / absolute lifetime of a whole login.
const refreshTtlMs = (role) => (STAFF.has(role) ? 8 : 14 * 24) * 60 * 60 * 1000;
const absoluteTtlMs = (role) => (STAFF.has(role) ? 24 : 60 * 24) * 60 * 60 * 1000;

const isMissingTable = (error) =>
  Boolean(error) && (error.code === "ER_NO_SUCH_TABLE" || error.errno === 1146);

const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");

const safeEqual = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// ------------------------------------------------------------------ cookies --

const parseCookies = (req) => {
  const out = {};
  const header = req.headers?.cookie;
  if (!header) return out;
  for (const part of String(header).split(";")) {
    const index = part.indexOf("=");
    if (index < 1) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!(name in out)) {
      try {
        out[name] = decodeURIComponent(value);
      } catch (_) {
        out[name] = value;
      }
    }
  }
  return out;
};

const cookieSettings = (env = process.env) => {
  const production = String(env.NODE_ENV).toLowerCase() === "production";
  const requested = String(env.COOKIE_SAMESITE || "lax").toLowerCase();
  const sameSite = ["lax", "strict", "none"].includes(requested) ? requested : "lax";
  return {
    secure: production || sameSite === "none",
    sameSite,
    domain: String(env.COOKIE_DOMAIN || "").trim() || undefined,
  };
};

const base = (settings, extra) => ({
  secure: settings.secure,
  sameSite: settings.sameSite,
  ...(settings.domain ? { domain: settings.domain } : {}),
  ...extra,
});

const setCookies = (res, { access, refresh, csrf, accessMaxAgeMs, refreshMaxAgeMs }, env = process.env) => {
  const settings = cookieSettings(env);
  res.cookie(COOKIE_ACCESS, access, base(settings, { httpOnly: true, path: "/", maxAge: accessMaxAgeMs }));
  if (refresh) {
    res.cookie(COOKIE_REFRESH, refresh, base(settings, { httpOnly: true, path: REFRESH_PATH, maxAge: refreshMaxAgeMs }));
  }
  // Readable on purpose: the page copies it into the X-CSRF-Token header (double-submit).
  res.cookie(COOKIE_CSRF, csrf, base(settings, { httpOnly: false, path: "/", maxAge: refreshMaxAgeMs || accessMaxAgeMs }));
};

const clearCookies = (res, env = process.env) => {
  const settings = cookieSettings(env);
  res.clearCookie(COOKIE_ACCESS, base(settings, { httpOnly: true, path: "/" }));
  res.clearCookie(COOKIE_REFRESH, base(settings, { httpOnly: true, path: REFRESH_PATH }));
  res.clearCookie(COOKIE_CSRF, base(settings, { httpOnly: false, path: "/" }));
};

const isCookieMode = (req) => String(req.get ? req.get("x-auth-mode") : req.headers?.["x-auth-mode"]).toLowerCase() === "cookie";

// ------------------------------------------------------------------- tokens --

const signAccess = (user, { sessionId, ttlSeconds }) =>
  jwt.sign(
    { id: user.id, email: user.email, role: user.role, ...(sessionId ? { sid: sessionId } : {}) },
    getJwtSecret(),
    { expiresIn: ttlSeconds, algorithm: "HS256" }
  );

const newCsrf = () => crypto.randomBytes(24).toString("hex");

const clientInfo = (req) => ({
  ip: String(req.ip || "").slice(0, 64) || null,
  userAgent: String(req.headers?.["user-agent"] || "").slice(0, 255) || null,
});

const insertRefresh = async (executor, { id, userId, familyId, familyCreatedAt, secret, role, req }) => {
  const now = new Date();
  const { ip, userAgent } = clientInfo(req);
  const expires = new Date(
    Math.min(now.getTime() + refreshTtlMs(role), new Date(familyCreatedAt).getTime() + absoluteTtlMs(role))
  );
  await executor.execute(
    `
      INSERT INTO auth_sessions
        (id, user_id, family_id, token_hash, family_created_at, created_at, expires_at, ip, user_agent)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    [id, userId, familyId, sha256(secret), familyCreatedAt, now, expires, ip, userAgent]
  );
  return { expires, maxAgeMs: Math.max(1000, expires.getTime() - now.getTime()) };
};

/**
 * Signs the user in: sets the cookies on `res`. Never throws for a missing table (older
 * database): falls back to a single longer-lived access cookie and no refresh token.
 * @returns {{ csrfToken: string, rotating: boolean }}
 */
const startSession = async ({ req, res, user }) => {
  const csrf = newCsrf();
  const id = crypto.randomUUID();
  const secret = crypto.randomBytes(32).toString("hex");
  const familyCreatedAt = new Date();

  try {
    const pool = await poolPromise;
    const { maxAgeMs } = await insertRefresh(pool, {
      id,
      userId: user.id,
      familyId: id,
      familyCreatedAt,
      secret,
      role: user.role,
      req,
    });
    setCookies(res, {
      access: signAccess(user, { sessionId: id, ttlSeconds: ACCESS_TTL_SECONDS }),
      refresh: `${id}.${secret}`,
      csrf,
      accessMaxAgeMs: ACCESS_TTL_SECONDS * 1000,
      refreshMaxAgeMs: maxAgeMs,
    });
    return { csrfToken: csrf, rotating: true };
  } catch (error) {
    if (!isMissingTable(error)) throw error;
    console.warn("auth_sessions is not installed: cookie sign-in works without refresh rotation (apply scripts/sql/auth_sessions.sql).");
    const ttl = (STAFF.has(user.role) ? 24 : 7 * 24) * 3600;
    setCookies(res, {
      access: signAccess(user, { ttlSeconds: ttl }),
      refresh: null,
      csrf,
      accessMaxAgeMs: ttl * 1000,
    });
    return { csrfToken: csrf, rotating: false };
  }
};

class RefreshError extends Error {
  constructor(code, status = 401) {
    super(code === "REFRESH_RACE" ? "Please retry." : "Session expired. Please sign in again.");
    this.code = code;
    this.status = status;
  }
}

const revokeFamily = async (executor, familyId) => {
  await executor.execute(
    "UPDATE auth_sessions SET revoked_at = UTC_TIMESTAMP(6) WHERE family_id = ? AND revoked_at IS NULL",
    [familyId]
  );
};

/** Exchanges the refresh cookie for new cookies. Rotation + reuse detection. */
const rotate = async ({ req, res }) => {
  const cookies = parseCookies(req);
  const presented = cookies[COOKIE_REFRESH];
  if (typeof presented !== "string" || !presented.includes(".") || presented.length > 200) {
    throw new RefreshError("NO_REFRESH");
  }
  const [id, secret] = presented.split(".");
  if (!id || !secret) throw new RefreshError("NO_REFRESH");

  const pool = await poolPromise;
  const connection = await pool.getConnection();
  let outcome;

  try {
    await connection.beginTransaction();

    const [rows] = await connection.execute(
      "SELECT * FROM auth_sessions WHERE id = ? LIMIT 1 FOR UPDATE",
      [id]
    );
    const row = rows[0];

    if (!row || !safeEqual(row.token_hash, sha256(secret))) {
      await connection.rollback();
      throw new RefreshError("INVALID_REFRESH");
    }

    // Already used? A second tab refreshing at the same moment is normal (tolerated for a
    // few seconds); the same token returning later means it was copied: burn the family.
    if (row.rotated_at || row.revoked_at) {
      const rotatedAgo = row.rotated_at ? Date.now() - new Date(row.rotated_at).getTime() : Infinity;
      if (row.rotated_at && !row.revoked_at && rotatedAgo >= 0 && rotatedAgo <= RACE_WINDOW_MS) {
        await connection.rollback();
        throw new RefreshError("REFRESH_RACE", 409);
      }
      await revokeFamily(connection, row.family_id);
      await connection.commit();
      throw new RefreshError("REFRESH_REUSED");
    }

    if (new Date(row.expires_at).getTime() <= Date.now()) {
      await connection.rollback();
      throw new RefreshError("REFRESH_EXPIRED");
    }

    const [people] = await connection.execute(
      "SELECT id, email, role, is_active FROM profiles WHERE id = ? LIMIT 1",
      [row.user_id]
    );
    const user = people[0];

    const startedAtSeconds = Math.floor(new Date(row.family_created_at).getTime() / 1000);
    if (!user || !user.is_active || (await sessionService.isRevoked(user.id, startedAtSeconds))) {
      await revokeFamily(connection, row.family_id);
      await connection.commit();
      throw new RefreshError("SESSION_REVOKED");
    }

    const nextId = crypto.randomUUID();
    const nextSecret = crypto.randomBytes(32).toString("hex");
    const { maxAgeMs } = await insertRefresh(connection, {
      id: nextId,
      userId: user.id,
      familyId: row.family_id,
      familyCreatedAt: row.family_created_at,
      secret: nextSecret,
      role: user.role,
      req,
    });
    await connection.execute(
      "UPDATE auth_sessions SET rotated_at = UTC_TIMESTAMP(6), replaced_by = ? WHERE id = ?",
      [nextId, row.id]
    );
    await connection.commit();

    const csrf = newCsrf();
    setCookies(res, {
      access: signAccess(user, { sessionId: nextId, ttlSeconds: ACCESS_TTL_SECONDS }),
      refresh: `${nextId}.${nextSecret}`,
      csrf,
      accessMaxAgeMs: ACCESS_TTL_SECONDS * 1000,
      refreshMaxAgeMs: maxAgeMs,
    });
    outcome = { csrfToken: csrf, user: { id: user.id, role: user.role } };
  } catch (error) {
    if (!(error instanceof RefreshError)) {
      try {
        await connection.rollback();
      } catch (_) {}
    }
    throw error;
  } finally {
    connection.release();
  }

  return outcome;
};

/** Ends this browser's session (the whole refresh family) and clears the cookies. */
const endSession = async ({ req, res }) => {
  const presented = parseCookies(req)[COOKIE_REFRESH];
  if (typeof presented === "string" && presented.includes(".")) {
    const [id, secret] = presented.split(".");
    try {
      const pool = await poolPromise;
      const [rows] = await pool.execute("SELECT family_id, token_hash FROM auth_sessions WHERE id = ? LIMIT 1", [id]);
      if (rows[0] && safeEqual(rows[0].token_hash, sha256(secret || ""))) {
        await revokeFamily(pool, rows[0].family_id);
      }
    } catch (error) {
      if (!isMissingTable(error)) console.error("Logout could not revoke the refresh family:", error.code || error.message);
    }
  }
  clearCookies(res);
};

/** Housekeeping: removes refresh-token rows that expired or were revoked more than 7 days ago. */
const purgeExpired = async () => {
  try {
    const pool = await poolPromise;
    const [result] = await pool.execute(
      `
        DELETE FROM auth_sessions
        WHERE expires_at < (UTC_TIMESTAMP(6) - INTERVAL 7 DAY)
           OR (revoked_at IS NOT NULL AND revoked_at < (UTC_TIMESTAMP(6) - INTERVAL 7 DAY))
      `
    );
    return Number(result?.affectedRows || 0);
  } catch (error) {
    if (isMissingTable(error)) return 0;
    throw error;
  }
};

// --------------------------------------------------------------------- CSRF --

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const allowedOrigins = (env = process.env) =>
  String(env.CORS_ORIGINS || "")
    .split(",")
    .map((origin) => origin.trim().replace(/\/+$/, ""))
    .filter(Boolean);

/**
 * For requests authenticated by COOKIE only (a Bearer header is not sent by browsers
 * on their own, so it needs no CSRF defence). Returns null when fine, else a reason.
 *  1. the Origin (when the browser sends one) must be one of CORS_ORIGINS, and
 *  2. the X-CSRF-Token header must equal the kv_csrf cookie (double-submit).
 */
const csrfProblem = (req, env = process.env) => {
  if (SAFE_METHODS.has(String(req.method).toUpperCase())) return null;

  const origins = allowedOrigins(env);
  const origin = req.headers?.origin;
  if (origin && origins.length && !origins.includes(String(origin).replace(/\/+$/, ""))) {
    return "origin";
  }

  const cookie = parseCookies(req)[COOKIE_CSRF];
  const header = req.headers?.["x-csrf-token"];
  if (!cookie || typeof header !== "string" || !safeEqual(cookie, header)) return "token";
  return null;
};

module.exports = {
  COOKIE_ACCESS,
  COOKIE_REFRESH,
  COOKIE_CSRF,
  SENTINEL,
  ACCESS_TTL_SECONDS,
  RefreshError,
  parseCookies,
  cookieSettings,
  setCookies,
  clearCookies,
  isCookieMode,
  startSession,
  rotate,
  endSession,
  purgeExpired,
  csrfProblem,
  allowedOrigins,
};
