// Coupon redemption limits, claimed atomically inside the order transaction.
//
// Two optional limits per coupon (NULL = unlimited, which is how every existing coupon behaves):
//   usage_limit     total redemptions across all customers
//   per_user_limit  redemptions per customer
//
// A redemption is "active" while its order is not Cancelled, so cancelling an order (customer,
// admin, unpaid-payment expiry, failed payment) gives the use back with no extra bookkeeping
// and no counter that can drift. Returns after delivery do not give it back.
//
// Atomicity: createOrder already holds the customer's cart row FOR UPDATE; this takes the
// COUPON row FOR UPDATE, counts active redemptions, checks both limits and inserts the
// redemption row, all in the same transaction as the order. Two customers racing for the last
// use serialize on the coupon row: exactly one wins and the other's whole order rolls back.
// coupon_redemptions.order_id is UNIQUE, so one order can never redeem twice.
//
// Until scripts/sql/coupon_limits.sql is applied this module does nothing (current behaviour).

const crypto = require("crypto");

const CACHE_MS = 60 * 1000;
let cached = { at: 0, value: false };

const hasSchema = async (executor, { force = false } = {}) => {
  const now = Date.now();
  if (!force && now - cached.at < CACHE_MS) return cached.value;
  let value = false;
  try {
    const [rows] = await executor.execute(
      `
        SELECT
          (SELECT COUNT(*) FROM information_schema.TABLES
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'coupon_redemptions') AS has_table,
          (SELECT COUNT(*) FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'coupons'
              AND COLUMN_NAME IN ('usage_limit', 'per_user_limit')) AS has_columns
      `
    );
    value = Number(rows?.[0]?.has_table) === 1 && Number(rows?.[0]?.has_columns) === 2;
  } catch (_) {
    value = false;
  }
  cached = { at: now, value };
  return value;
};

const resetCacheForTests = () => {
  cached = { at: 0, value: false };
};

class CouponLimitError extends Error {
  constructor(message, code) {
    super(message);
    this.statusCode = 409;
    this.code = code;
  }
}

const ACTIVE_COUNT_SQL = `
  SELECT COUNT(*) AS used
  FROM coupon_redemptions r
  INNER JOIN orders o ON o.id = r.order_id
  WHERE r.coupon_id = ?
    AND LOWER(o.status) <> 'cancelled'
`;

const MESSAGES = {
  total: ["This coupon has reached its usage limit.", "COUPON_EXHAUSTED"],
  perUser: ["You have already used this coupon the maximum number of times.", "COUPON_ALREADY_USED"],
};

/** Reads the limits and the current usage; `lock` takes the coupon row FOR UPDATE. */
const readUsage = async (executor, { code, userId, lock }) => {
  const [coupons] = await executor.execute(
    `SELECT id, usage_limit, per_user_limit FROM coupons WHERE code = ? LIMIT 1 ${lock ? "FOR UPDATE" : ""}`,
    [code]
  );
  const coupon = coupons[0];
  if (!coupon) return null;

  const [[all]] = await executor.execute(ACTIVE_COUNT_SQL, [coupon.id]);
  const [[mine]] = await executor.execute(`${ACTIVE_COUNT_SQL} AND r.user_id = ?`, [coupon.id, userId]);

  return {
    couponId: coupon.id,
    usageLimit: coupon.usage_limit == null ? null : Number(coupon.usage_limit),
    perUserLimit: coupon.per_user_limit == null ? null : Number(coupon.per_user_limit),
    used: Number(all.used),
    usedByUser: Number(mine.used),
  };
};

const violation = (usage) => {
  if (usage.usageLimit != null && usage.used >= usage.usageLimit) return MESSAGES.total;
  if (usage.perUserLimit != null && usage.usedByUser >= usage.perUserLimit) return MESSAGES.perUser;
  return null;
};

/**
 * Called inside the order transaction, AFTER the order row exists and AFTER any older
 * unpaid orders of this customer were cancelled (so a retried checkout does not block itself).
 * Throws CouponLimitError (rolling the order back) when a limit is reached.
 */
const redeem = async (connection, { code, userId, orderId }) => {
  if (!code || !(await hasSchema(connection))) return { redeemed: false };

  const usage = await readUsage(connection, { code, userId, lock: true });
  if (!usage) return { redeemed: false };

  const problem = violation(usage);
  if (problem) throw new CouponLimitError(problem[0], problem[1]);

  await connection.execute(
    `
      INSERT INTO coupon_redemptions (id, coupon_id, user_id, order_id, created_at)
      VALUES (?, ?, ?, ?, UTC_TIMESTAMP(6))
    `,
    [crypto.randomUUID(), usage.couponId, userId, orderId]
  );

  return { redeemed: true, couponId: usage.couponId };
};

/**
 * Early, advisory answer for the cart ("can this customer still use it?"). Not a reservation:
 * redeem() above is what actually decides.
 * @returns {Promise<{code:string,message:string}|null>} the problem, or null
 */
const check = async (executor, { code, userId }) => {
  if (!code || !userId || !(await hasSchema(executor))) return null;
  const usage = await readUsage(executor, { code, userId, lock: false });
  if (!usage) return null;
  const problem = violation(usage);
  return problem ? { message: problem[0], code: problem[1] } : null;
};

/** Limits as admins set them (accepts "", null, undefined = unlimited). */
const parseLimit = (value, label) => {
  if (value === undefined) return undefined; // not sent: leave as is
  if (value === null || value === "") return null;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > 1000000) {
    throw new Error(`${label} must be a whole number of 1 or more, or empty for no limit.`);
  }
  return number;
};

module.exports = { hasSchema, redeem, check, parseLimit, CouponLimitError, resetCacheForTests };
