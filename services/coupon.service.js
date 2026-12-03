const { randomUUID } = require("crypto");
const { poolPromise } = require("../config/sql");
const { calculateCouponDiscount } = require("../utils/pricing");
const couponRedemption = require("./coupon-redemption.service");


// Validates and normalises admin coupon input (create and update). Existing
// stored coupons are never re-validated; this only guards new writes.
const CODE_PATTERN = /^[A-Z0-9][A-Z0-9_-]{2,29}$/;

const validateCouponInput = (data, { requireCode = true } = {}) => {
  const fail = (message) => {
    throw new Error(message);
  };
  const input = data && typeof data === "object" ? data : {};

  let code;
  if (requireCode || input.code !== undefined) {
    code = String(input.code ?? "").trim().toUpperCase();
    if (!CODE_PATTERN.test(code)) {
      fail("Coupon code must be 3-30 characters: letters, numbers, hyphen or underscore.");
    }
  }

  const discountType = String(input.discount_type ?? "").toLowerCase();
  if (!["percentage", "flat"].includes(discountType)) {
    fail("Discount type must be percentage or flat.");
  }

  const value = Number(input.discount_value);
  if (!Number.isFinite(value) || value <= 0) fail("Discount value must be greater than 0.");
  if (discountType === "percentage" && value > 100) fail("A percentage discount cannot exceed 100.");

  const minOrder = input.min_order === undefined || input.min_order === "" ? 0 : Number(input.min_order);
  if (!Number.isFinite(minOrder) || minOrder < 0) fail("Minimum order must be 0 or more.");

  let maxDiscount = null;
  if (input.max_discount !== undefined && input.max_discount !== null && input.max_discount !== "") {
    maxDiscount = Number(input.max_discount);
    if (!Number.isFinite(maxDiscount) || maxDiscount <= 0) fail("Maximum discount must be greater than 0.");
  }

  const expiryDate = new Date(input.expiry);
  if (!input.expiry || Number.isNaN(expiryDate.getTime())) fail("A valid expiry date is required.");

  const description =
    input.description === undefined || input.description === null || input.description === ""
      ? null
      : String(input.description).trim().slice(0, 255) || null;

  return {
    code,
    description,
    discount_type: discountType,
    discount_value: value,
    min_order: minOrder,
    max_discount: discountType === "percentage" ? maxDiscount : null,
    // Stored exactly as sent (a date-time without zone), as before.
    expiry: input.expiry,
    // Redemption limits (undefined = not sent, null = unlimited).
    usage_limit: couponRedemption.parseLimit(input.usage_limit, "Total usage limit"),
    per_user_limit: couponRedemption.parseLimit(input.per_user_limit, "Per-customer limit"),
    active: input.active === undefined ? true : Boolean(input.active),
  };
};

// Writes the redemption limits that were sent. If limits were requested before the database
// has them (scripts/sql/coupon_limits.sql not applied) this says so instead of silently
// ignoring the setting.
const saveLimits = async (pool, id, data) => {
  const sets = [];
  const values = [];
  if (data.usage_limit !== undefined) { sets.push("usage_limit = ?"); values.push(data.usage_limit); }
  if (data.per_user_limit !== undefined) { sets.push("per_user_limit = ?"); values.push(data.per_user_limit); }
  if (sets.length === 0) return;

  const supported = await couponRedemption.hasSchema(pool, { force: true });
  if (!supported) {
    if (values.every((v) => v === null)) return;
    throw new Error("Coupon usage limits are not available yet: the database update has not been applied.");
  }
  await pool.execute(`UPDATE coupons SET ${sets.join(", ")} WHERE id = ?`, [...values, id]);
};

const createCoupon = async (rawData) => {
  const data = validateCouponInput(rawData);
  const {
    code,
    description = null,
    discount_type,
    discount_value,
    min_order = 0,
    max_discount = null,
    expiry,
    active = true,
  } = data;

  if (
    !code ||
    !discount_type ||
    discount_value === undefined ||
    !expiry
  ) {
    throw new Error("Required coupon fields are missing.");
  }

  const pool = await poolPromise;

  const normalizedCode = code.trim().toUpperCase();

  // Check duplicate coupon code
  const [existingRows] = await pool.execute(
    `
      SELECT id
      FROM coupons
      WHERE code = ?
      LIMIT 1
    `,
    [normalizedCode]
  );

  if (existingRows.length > 0) {
    throw new Error("Coupon code already exists.");
  }

  const id = randomUUID();

  // Insert coupon
  await pool.execute(
    `
      INSERT INTO coupons
      (
        id,
        code,
        description,
        discount_type,
        discount_value,
        min_order,
        max_discount,
        expiry,
        active,
        created_at
      )
      VALUES
      (
        ?,
        ?,
        ?,
        ?,
        ?,
        ?,
        ?,
        ?,
        ?,
        UTC_TIMESTAMP(6)
      )
    `,
    [
      id,
      normalizedCode,
      description,
      discount_type,
      discount_value,
      min_order,
      max_discount === null ? null : max_discount,
      expiry,
      active ? 1 : 0,
    ]
  );

  await saveLimits(pool, id, data);

  // Return inserted coupon
  const [rows] = await pool.execute(
    `
      SELECT *
      FROM coupons
      WHERE id = ?
      LIMIT 1
    `,
    [id]
  );

  return rows[0];
};

const getCoupons = async () => {
  const pool = await poolPromise;

  const [rows] = await pool.execute(
    `
      SELECT *
      FROM coupons
      ORDER BY created_at DESC
    `
  );

  return rows;
};

const getCouponByCode = async (code) => {
  if (!code) {
    throw new Error("Coupon code is required.");
  }

  const pool = await poolPromise;

  const normalizedCode = code.trim().toUpperCase();

  const [rows] = await pool.execute(
    `
      SELECT *
      FROM coupons
      WHERE code = ?
      LIMIT 1
    `,
    [normalizedCode]
  );

  if (rows.length === 0) {
    throw new Error("Coupon not found.");
  }

  return rows[0];
};

const updateCoupon = async (id, rawData) => {
  const data = validateCouponInput(rawData, { requireCode: false });
  const {
    description,
    discount_type,
    discount_value,
    min_order,
    max_discount,
    expiry,
    active,
  } = data;

  const pool = await poolPromise;

  const [result] = await pool.execute(
    `
      UPDATE coupons
      SET
        description = ?,
        discount_type = ?,
        discount_value = ?,
        min_order = ?,
        max_discount = ?,
        expiry = ?,
        active = ?
      WHERE id = ?
    `,
    [
      description,
      discount_type,
      discount_value,
      min_order,
      max_discount === null ? null : max_discount,
      expiry,
      active ? 1 : 0,
      id,
    ]
  );

  if (result.affectedRows === 0) {
    throw new Error("Coupon not found.");
  }

  await saveLimits(pool, id, data);

  // Return updated coupon
  const [rows] = await pool.execute(
    `
      SELECT *
      FROM coupons
      WHERE id = ?
      LIMIT 1
    `,
    [id]
  );

  return rows[0];
};

const deleteCoupon = async (id) => {
  const pool = await poolPromise;

  // Fetch first because MySQL doesn't support
  // SQL Server's OUTPUT DELETED.*
  const [rows] = await pool.execute(
    `
      SELECT *
      FROM coupons
      WHERE id = ?
      LIMIT 1
    `,
    [id]
  );

  if (rows.length === 0) {
    throw new Error("Coupon not found.");
  }

  const deletedCoupon = rows[0];

  await pool.execute(
    `
      DELETE FROM coupons
      WHERE id = ?
    `,
    [id]
  );

  return deletedCoupon;
};

const validateCoupon = async (code, subtotal, { userId = null } = {}) => {
  if (!Number.isFinite(subtotal) || subtotal <= 0) {
    throw new Error("A valid cart subtotal is required.");
  }

  const coupon = await getCouponByCode(code);

  const now = new Date();

  if (!coupon.active) {
    throw new Error("Coupon is inactive.");
  }

  if (new Date(coupon.expiry) < now) {
    throw new Error("Coupon has expired.");
  }

  if (subtotal < Number(coupon.min_order)) {
    throw new Error(
      `Minimum order value is ₹${coupon.min_order}.`
    );
  }

  // Advisory limit check for this customer (the order transaction makes the final, atomic call).
  if (userId) {
    const pool = await poolPromise;
    const problem = await couponRedemption.check(pool, { code: coupon.code, userId });
    if (problem) throw new Error(problem.message);
  }

  const discount = calculateCouponDiscount(coupon, subtotal);

  return {
    coupon,
    subtotal,
    discount,
    total: subtotal - discount,
  };
};
const getAvailableCoupons = async ({ userId = null } = {}) => {
  const pool = await poolPromise;

  const [rows] = await pool.execute(`
    SELECT
      id,
      code,
      description,
      discount_type,
      discount_value,
      min_order,
      max_discount,
      expiry,
      active
    FROM coupons
    WHERE active = 1
      AND expiry >= UTC_TIMESTAMP()
    ORDER BY expiry ASC
  `);

  // Do not offer a customer a code they can no longer use.
  if (userId && rows.length > 0) {
    const usable = [];
    for (const row of rows) {
      const problem = await couponRedemption.check(pool, { code: row.code, userId });
      if (!problem) usable.push(row);
    }
    return usable;
  }

  return rows;
};
module.exports = {
  createCoupon,
  getCoupons,
  getCouponByCode,
  updateCoupon,
  deleteCoupon,
  validateCoupon,
  getAvailableCoupons,
};