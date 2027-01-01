const { randomUUID } = require("crypto");
const { poolPromise } = require("../config/sql");
const couponService = require("./coupon.service");
const membershipService = require("./membership.service");
const dropService = require("./drop.service");
const { calculateOrderTotals } = require("../utils/pricing");

const INSUFFICIENT_STOCK_MESSAGE = "Insufficient variant inventory.";

// Single variant-level stock rules shared by guest checks, add and update.
const assertQuantity = (quantity) => {
  const value = Number(quantity);

  if (!Number.isInteger(value) || value <= 0) {
    throw new Error("Quantity must be a whole number greater than 0.");
  }

  return value;
};

const assertVariantStock = (variant, requestedQuantity) => {
  if (Number(variant.inventory) < requestedQuantity) {
    throw new Error(INSUFFICIENT_STOCK_MESSAGE);
  }
};

// Stock check for guests (no server cart). Each entry carries the TOTAL
// quantity wanted for that variant; the rule is identical to add/update.
const checkVariantStock = async (entries) => {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error("items are required.");
  }

  // One database lookup per entry: a public endpoint must not allow thousands.
  if (entries.length > 50) {
    throw new Error("Too many items to check at once.");
  }

  const pool = await poolPromise;
  const results = [];

  for (const entry of entries) {
    const variantId = entry?.variant_id;
    const productId = entry?.product_id;
    const quantity = assertQuantity(entry?.quantity);

    if (!variantId || !productId) {
      throw new Error("variant_id and product_id are required.");
    }

    if (typeof variantId !== "string" || typeof productId !== "string") {
      throw new Error("variant_id and product_id are required.");
    }

    const [rows] = await pool.execute(
      `
        SELECT id, inventory
        FROM product_variants
        WHERE id = ?
          AND product_id = ?
        LIMIT 1
      `,
      [variantId, productId]
    );

    if (rows.length === 0) {
      throw new Error("Product variant not found.");
    }

    const available = Math.max(0, Number(rows[0].inventory));

    results.push({
      variant_id: variantId,
      product_id: productId,
      requested: quantity,
      available,
      ok: available >= quantity,
    });
  }

  return results;
};

// GET USER CART
const getCart = async (userId) => {
  const pool = await poolPromise;

  const [cartRows] = await pool.execute(
    `
      SELECT
        id,
        user_id,
        coupon_code,
        created_at,
        updated_at
      FROM carts
      WHERE user_id = ?
      LIMIT 1
    `,
    [userId]
  );

  if (cartRows.length === 0) {
    return {
      cart: null,
      items: [],
    };
  }

  return readCartItems(pool, cartRows[0]);
};

// The lines of a cart whose row is already loaded, in the shape getCart returns.
const readCartItems = async (pool, cart) => {
  const [itemRows] = await pool.execute(
    `
     SELECT
  ci.id,
  ci.cart_id,
  ci.product_id,
  ci.variant_id,
  CASE
  WHEN ci.product_name_snapshot IS NULL
    OR ci.product_name_snapshot = ''
    OR ci.product_name_snapshot = 'Product'
  THEN p.name
  ELSE ci.product_name_snapshot
END AS product_name_snapshot,
  COALESCE(ci.image_snapshot, pi.image_url) AS image_snapshot,
  ci.size,
  ci.color,
  ci.quantity,
  ci.price_snapshot,
  ci.mrp_snapshot,
  ci.created_at,
  ci.updated_at
FROM cart_items ci
LEFT JOIN products p
  ON p.id = ci.product_id
LEFT JOIN product_images pi
  ON pi.product_id = ci.product_id
  AND pi.is_primary = 1
WHERE ci.cart_id = ?
ORDER BY ci.created_at ASC
    `,
    [cart.id]
  );

  // Featured Drops that are no longer live leave the bag.
  const removedDropLines = await dropService.pruneCart(pool, cart.id, itemRows);

  return {
    cart,
    items: removedDropLines.length ? itemRows.filter((i) => !removedDropLines.includes(i.id)) : itemRows,
    ...(removedDropLines.length ? { removedDrops: removedDropLines.length } : {}),
  };
};

// CREATE CART
const createCart = async (userId) => {
  const pool = await poolPromise;

  const [existingRows] = await pool.execute(
    `
      SELECT
        id,
        user_id,
        coupon_code,
        created_at,
        updated_at
      FROM carts
      WHERE user_id = ?
      LIMIT 1
    `,
    [userId]
  );

  if (existingRows.length > 0) {
    return existingRows[0];
  }

  const id = randomUUID();

  await pool.execute(
    `
      INSERT INTO carts
      (
        id,
        user_id,
        coupon_code,
        created_at,
        updated_at
      )
      VALUES
      (
        ?,
        ?,
        NULL,
        UTC_TIMESTAMP(6),
        UTC_TIMESTAMP(6)
      )
    `,
    [id, userId]
  );

  const [rows] = await pool.execute(
    `
      SELECT
        id,
        user_id,
        coupon_code,
        created_at,
        updated_at
      FROM carts
      WHERE id = ?
      LIMIT 1
    `,
    [id]
  );

  return rows[0];
};

// ADD ITEM TO CART
const addCartItem = async (userId, item) => {
  const {
    product_id,
    variant_id,
    quantity,
  } = item;

  if (!product_id || !variant_id || !quantity) {
    throw new Error(
      "product_id, variant_id and quantity are required."
    );
  }

  const requestedQuantity = assertQuantity(quantity);

  const pool = await poolPromise;

  // The database is far from the API server, so every query is a long round trip. These reads do
  // not depend on each other: run them together. The checks below keep their original order.
  const [[cartRows], [productRows], dropCheck, [variantRows], [existingItemRows], [imageRows]] =
    await Promise.all([
      pool.execute(
        `
          SELECT
            id,
            user_id,
            coupon_code,
            created_at,
            updated_at
          FROM carts
          WHERE user_id = ?
          LIMIT 1
        `,
        [userId]
      ),
      pool.execute(
        `
          SELECT
            id,
            name,
            price,
            mrp
          FROM products
          WHERE id = ?
          LIMIT 1
        `,
        [product_id]
      ),
      // A Featured Drop that is not live is "not found". Held back until the product check has run.
      dropService.assertCanAddToCart(pool, product_id).then(
        () => null,
        (error) => error
      ),
      pool.execute(
        `
          SELECT
            id,
            product_id,
            size,
            color,
            inventory,
            sku
          FROM product_variants
          WHERE id = ?
            AND product_id = ?
          LIMIT 1
        `,
        [variant_id, product_id]
      ),
      pool.execute(
        `
          SELECT
            ci.id,
            ci.quantity
          FROM cart_items ci
          INNER JOIN carts c
            ON ci.cart_id = c.id
          WHERE c.user_id = ?
            AND ci.product_id = ?
            AND ci.variant_id = ?
          LIMIT 1
        `,
        [userId, product_id, variant_id]
      ),
      pool.execute(
        `
          SELECT image_url
          FROM product_images
          WHERE product_id = ?
          ORDER BY
            is_primary DESC,
            sort_order ASC
          LIMIT 1
        `,
        [product_id]
      ),
    ]);

  if (productRows.length === 0) {
    throw new Error("Product not found.");
  }

  if (dropCheck) throw dropCheck;

  if (variantRows.length === 0) {
    throw new Error("Product variant not found.");
  }

  const product = productRows[0];
  const variant = variantRows[0];

  // Check inventory
  assertVariantStock(variant, requestedQuantity);

  // If item already exists, increase quantity
  if (existingItemRows.length > 0) {
    const existing = existingItemRows[0];

    const newQuantity = existing.quantity + requestedQuantity;

    assertVariantStock(variant, newQuantity);

    await pool.execute(
      `
        UPDATE cart_items
        SET
          quantity = ?,
          updated_at = UTC_TIMESTAMP(6)
        WHERE id = ?
      `,
      [newQuantity, existing.id]
    );

    return readCartItems(pool, cartRows[0]);
  }

  const cart = cartRows[0] || (await createCart(userId));
  const cartId = cart.id;

  const imageSnapshot =
    imageRows.length > 0
      ? imageRows[0].image_url
      : null;

  // Insert cart item
  const cartItemId = randomUUID();

  await pool.execute(
    `
      INSERT INTO cart_items
      (
        id,
        cart_id,
        product_id,
        variant_id,
        product_name_snapshot,
        image_snapshot,
        size,
        color,
        quantity,
        price_snapshot,
        mrp_snapshot,
        created_at,
        updated_at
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
        ?,
        ?,
        UTC_TIMESTAMP(6),
        UTC_TIMESTAMP(6)
      )
    `,
    [
      cartItemId,
      cartId,
      product_id,
      variant_id,
      product.name,
      imageSnapshot,
      variant.size,
      variant.color,
      requestedQuantity,
      product.price,
      product.mrp,
    ]
  );

  return readCartItems(pool, cart);
};

// UPDATE CART ITEM
const updateCartItem = async (userId, itemId, quantity) => {
  const requestedQuantity = assertQuantity(quantity);

  const pool = await poolPromise;

  const [itemRows] = await pool.execute(
    `
      SELECT
        ci.id,
        ci.variant_id,
        ci.product_id
      FROM cart_items ci
      INNER JOIN carts c
        ON ci.cart_id = c.id
      WHERE ci.id = ?
        AND c.user_id = ?
      LIMIT 1
    `,
    [itemId, userId]
  );

  if (itemRows.length === 0) {
    throw new Error("Cart item not found.");
  }

  const item = itemRows[0];

  // Check variant inventory
  const [variantRows] = await pool.execute(
    `
      SELECT inventory
      FROM product_variants
      WHERE id = ?
      LIMIT 1
    `,
    [item.variant_id]
  );

  if (variantRows.length === 0) {
    throw new Error("Product variant not found.");
  }

  assertVariantStock(variantRows[0], requestedQuantity);

  await pool.execute(
    `
      UPDATE cart_items
      SET
        quantity = ?,
        updated_at = UTC_TIMESTAMP(6)
      WHERE id = ?
    `,
    [requestedQuantity, itemId]
  );

  return getCart(userId);
};

// REMOVE CART ITEM
const removeCartItem = async (userId, itemId) => {
  const pool = await poolPromise;

  // First verify item belongs to user's cart
  const [itemRows] = await pool.execute(
    `
      SELECT ci.id
      FROM cart_items ci
      INNER JOIN carts c
        ON ci.cart_id = c.id
      WHERE ci.id = ?
        AND c.user_id = ?
      LIMIT 1
    `,
    [itemId, userId]
  );

  if (itemRows.length === 0) {
    throw new Error("Cart item not found.");
  }

  await pool.execute(
    `
      DELETE FROM cart_items
      WHERE id = ?
    `,
    [itemId]
  );

  return getCart(userId);
};

// CLEAR CART
const clearCart = async (userId) => {
  const pool = await poolPromise;

  const [cartRows] = await pool.execute(
    `
      SELECT id
      FROM carts
      WHERE user_id = ?
      LIMIT 1
    `,
    [userId]
  );

  if (cartRows.length === 0) {
    return {
      cart: null,
      items: [],
    };
  }

  const cartId = cartRows[0].id;

  await pool.execute(
    `
      DELETE FROM cart_items
      WHERE cart_id = ?
    `,
    [cartId]
  );

  // An emptied cart must not keep its coupon for the next order.
  await pool.execute(
    `
      UPDATE carts
      SET
        coupon_code = NULL,
        updated_at = UTC_TIMESTAMP(6)
      WHERE id = ?
    `,
    [cartId]
  );

  return getCart(userId);
};

// UPDATE CART COUPON
const updateCartCoupon = async (userId, couponCode) => {
  const pool = await poolPromise;

  // Find customer's cart
  const [cartRows] = await pool.execute(
    `
      SELECT id
      FROM carts
      WHERE user_id = ?
      LIMIT 1
    `,
    [userId]
  );

  if (cartRows.length === 0) {
    throw new Error("Cart not found.");
  }

  const cartId = cartRows[0].id;

  // Remove coupon
  if (!couponCode) {
    await pool.execute(
      `
        UPDATE carts
        SET
          coupon_code = NULL,
          updated_at = UTC_TIMESTAMP(6)
        WHERE id = ?
      `,
      [cartId]
    );

    return getCart(userId);
  }

  // Get cart items for subtotal
  const [itemRows] = await pool.execute(
    `
      SELECT
        quantity,
        price_snapshot
      FROM cart_items
      WHERE cart_id = ?
    `,
    [cartId]
  );

  if (itemRows.length === 0) {
    throw new Error("Cart is empty.");
  }

  // Active members cannot use a coupon (server rule; the storefront only mirrors it).
  await membershipService.assertCouponAllowed(pool, userId, couponCode);

  // Calculate subtotal
  const subtotal = itemRows.reduce(
    (total, item) =>
      total +
      Number(item.price_snapshot) * Number(item.quantity),
    0
  );

  // Validate coupon + calculate discount
  const couponResult = await couponService.validateCoupon(
    couponCode,
    subtotal,
    { userId }
  );

  const normalizedCouponCode =
    String(couponCode).trim().toUpperCase();

  // Save valid coupon
  await pool.execute(
    `
      UPDATE carts
      SET
        coupon_code = ?,
        updated_at = UTC_TIMESTAMP(6)
      WHERE id = ?
    `,
    [normalizedCouponCode, cartId]
  );

  const cart = await getCart(userId);

  // Same totals the order uses: GST on (subtotal - discount), shipping on subtotal.
  const totals = calculateOrderTotals(subtotal, couponResult.discount, {
    lines: itemRows.map((item) => ({ unitPrice: item.price_snapshot, quantity: item.quantity })),
  });

  return {
    ...cart,
    subtotal: totals.subtotal,
    discount: totals.discountAmount,
    taxableAmount: totals.taxableAmount,
    shipping: totals.shippingAmount,
    tax: totals.taxAmount,
    total: totals.totalAmount,
  };
};

module.exports = {
  getCart,
  createCart,
  addCartItem,
  updateCartItem,
  removeCartItem,
  clearCart,
  updateCartCoupon,
  checkVariantStock,
};