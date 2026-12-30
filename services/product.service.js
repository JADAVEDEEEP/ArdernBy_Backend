const { poolPromise } = require("../config/sql");
const { randomUUID } = require("crypto");

const {
  uploadProductImages,
  deleteProductImage,
} = require("./storage.service");
const inventoryHistory = require("./inventory-history.service");
const audit = require("./audit.service");
const { describeError } = require("../utils/safe-log");

// Fields worth keeping in the audit trail when a product changes.
const AUDIT_FIELDS = [
  "slug",
  "name",
  "category_slug",
  "price",
  "mrp",
  "best_price",
  "inventory",
  "best_seller",
  "new_arrival",
  "trending",
  "limited_edition",
];

// A product tagged "hidden" is kept in the database but never shown in the shop, search or
// on its own page. Remove the tag to bring it back.
const NOT_HIDDEN = "FIND_IN_SET('hidden', REPLACE(COALESCE(tags, ''), ' ', '')) = 0";

// Members-only Featured Drop products (scripts/sql/member_drops_phase1.sql) never appear in the
// public shop: not listed, not searched, and /api/products/<slug> answers 404 for them. Members
// read them through /api/drops (services/drop.service.js), which checks the membership first.
const NOT_MEMBER_DROP = "is_member_drop = 0";

const productSnapshot = async (pool, id) => {
  try {
    const [rows] = await pool.execute(
      `SELECT ${AUDIT_FIELDS.join(", ")} FROM products WHERE id = ? LIMIT 1`,
      [id]
    );
    return rows[0] || null;
  } catch (error) {
    console.error("Product snapshot for audit failed:", error.code || error.message);
    return null;
  }
};

const changedFields = (before, after) => {
  const diffBefore = {};
  const diffAfter = {};
  for (const key of AUDIT_FIELDS) {
    const a = before ? before[key] : undefined;
    const b = after ? after[key] : undefined;
    if (String(a ?? "") !== String(b ?? "")) {
      diffBefore[key] = a ?? null;
      diffAfter[key] = b ?? null;
    }
  }
  return { before: diffBefore, after: diffAfter, changed: Object.keys(diffAfter).length > 0 };
};

// ==========================================
// GET ALL PRODUCTS
// ==========================================

// Public catalogue lists are identical for every visitor, so answer repeats from memory for a few
// seconds instead of re-running ~4 queries against the remote database. Admin edits appear
// within PRODUCT_LIST_TTL_MS (and immediately after clearProductListCache()).
const PRODUCT_LIST_TTL_MS = 20_000;
const productListCache = new Map();
const clearProductListCache = () => productListCache.clear();

const getAllProducts = async (args = {}) => {
  const key = JSON.stringify([args.page, args.limit, args.search || null, args.category || null]);
  const hit = productListCache.get(key);
  if (hit && Date.now() - hit.at < PRODUCT_LIST_TTL_MS) return hit.value;

  const value = await loadAllProducts(args);
  if (productListCache.size >= 100) productListCache.clear();
  productListCache.set(key, { at: Date.now(), value });
  return value;
};

const loadAllProducts = async ({
  page = 1,
  limit = 20,
  search,
  category,
}) => {
  const pool = await poolPromise;

  // LIMIT/OFFSET are written into the SQL as checked whole numbers, not `?` placeholders:
  // TiDB rejects placeholders in LIMIT inside prepared statements (pool.execute).
  const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 20, 1), 100);
  const safePage = Math.max(Number.parseInt(page, 10) || 1, 1);
  const offset = (safePage - 1) * safeLimit;

  const searchValue = search || null;
  const categoryValue = category || null;

  const productsQuery = pool.execute(
    `
      SELECT
        id,
        slug,
        name,
        category_slug,
        category_label,
        fit,
        fabric,
        coverage,
        price,
        mrp,
        best_price,
        COALESCE((SELECT ROUND(AVG(pr.rating), 1) FROM product_reviews pr WHERE pr.product_id = products.id), 0) AS rating,
        (SELECT COUNT(*) FROM product_reviews pr WHERE pr.product_id = products.id) AS review_count,
        description,
        fabric_details,
        wash_care,
        tags,
        best_seller,
        new_arrival,
        trending,
        limited_edition,
        COALESCE((SELECT SUM(GREATEST(pv.inventory, 0)) FROM product_variants pv WHERE pv.product_id = products.id), 0) AS inventory,
        created_at,
        updated_at
      FROM products
      WHERE
        (
          ? IS NULL
          OR name LIKE CONCAT('%', ?, '%')
          OR tags LIKE CONCAT('%', ?, '%')
        )
        AND
        (
          ? IS NULL
          OR category_slug = ?
          OR FIND_IN_SET(?, REPLACE(tags, ' ', '')) > 0
        )
        AND ${NOT_HIDDEN}
        AND ${NOT_MEMBER_DROP}
      ORDER BY created_at DESC, id DESC
      LIMIT ${safeLimit} OFFSET ${offset}
    `,
    [
      searchValue,
      searchValue,
      searchValue,
      categoryValue,
      categoryValue,
      categoryValue,
    ]
  );

  const countQuery = pool.execute(
    `
      SELECT COUNT(*) AS total
      FROM products
      WHERE
        (
          ? IS NULL
          OR name LIKE CONCAT('%', ?, '%')
          OR tags LIKE CONCAT('%', ?, '%')
        )
        AND
        (
          ? IS NULL
          OR category_slug = ?
          OR FIND_IN_SET(?, REPLACE(tags, ' ', '')) > 0
        )
        AND ${NOT_HIDDEN}
        AND ${NOT_MEMBER_DROP}
    `,
    [
      searchValue,
      searchValue,
      searchValue,
      categoryValue,
      categoryValue,
      categoryValue,
    ]
  );

  const [[productRows], [countRows]] = await Promise.all([productsQuery, countQuery]);

  const products = productRows;
  const total = Number(countRows[0].total);

  // ==========================================
  // ADD IMAGES + VARIANTS
  // ==========================================

  // Two batched queries for the whole page (was 2 queries PER product, ~100 sequential
  // round trips to the remote database, which took ~25s).
  if (products.length) {
    const ids = products.map((p) => p.id);
    const marks = ids.map(() => "?").join(",");

    const [[imageRows], [variantRows]] = await Promise.all([
      pool.query(
        `SELECT id, product_id, image_url, sort_order, is_primary, created_at
           FROM product_images
          WHERE product_id IN (${marks})
          ORDER BY sort_order ASC`,
        ids
      ),
      pool.query(
        `SELECT id, product_id, size, color, inventory, sku, created_at, updated_at
           FROM product_variants
          WHERE product_id IN (${marks})
          ORDER BY created_at ASC`,
        ids
      ),
    ]);

    const imagesBy = new Map();
    const variantsBy = new Map();
    for (const r of imageRows) {
      if (!imagesBy.has(r.product_id)) imagesBy.set(r.product_id, []);
      imagesBy.get(r.product_id).push(r);
    }
    for (const r of variantRows) {
      if (!variantsBy.has(r.product_id)) variantsBy.set(r.product_id, []);
      variantsBy.get(r.product_id).push(r);
    }
    for (const product of products) {
      product.images = (imagesBy.get(product.id) || []).map(({ product_id, ...img }) => img);
      product.variants = variantsBy.get(product.id) || [];
    }
  }

  return {
    products,
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit),
  };
};

// ==========================================
// GET SINGLE PRODUCT BY SLUG
// ==========================================

// memberDrop: false (default) = a normal shop product only; true = a Featured Drop product only.
// Callers that pass true must have checked the reader's access (drop.service / admin routes).
const getProductBySlug = async (slug, { memberDrop = false } = {}) => {
  const pool = await poolPromise;

  const [rows] = await pool.execute(
    `
      SELECT
        id,
        slug,
        name,
        category_slug,
        category_label,
        fit,
        fabric,
        coverage,
        price,
        mrp,
        best_price,
        COALESCE((SELECT ROUND(AVG(pr.rating), 1) FROM product_reviews pr WHERE pr.product_id = products.id), 0) AS rating,
        (SELECT COUNT(*) FROM product_reviews pr WHERE pr.product_id = products.id) AS review_count,
        description,
        fabric_details,
        wash_care,
        tags,
        best_seller,
        new_arrival,
        trending,
        limited_edition,
        COALESCE((SELECT SUM(GREATEST(pv.inventory, 0)) FROM product_variants pv WHERE pv.product_id = products.id), 0) AS inventory,
        created_at,
        updated_at
      FROM products
      WHERE slug = ?
        AND ${NOT_HIDDEN}
        AND is_member_drop = ${memberDrop ? 1 : 0}
      LIMIT 1
    `,
    [slug]
  );

  if (rows.length === 0) {
    throw new Error("Product not found.");
  }

  const product = rows[0];

  // Images and variants are independent: fetch them together (one round trip, not two).
  const [[imageRows], [variantRows]] = await Promise.all([
    pool.execute(
      `SELECT id, image_url, sort_order, is_primary, created_at
         FROM product_images WHERE product_id = ? ORDER BY sort_order ASC`,
      [product.id]
    ),
    pool.execute(
      `SELECT id, product_id, size, color, inventory, sku, created_at, updated_at
         FROM product_variants WHERE product_id = ? ORDER BY created_at ASC`,
      [product.id]
    ),
  ]);

  product.images = imageRows;
  product.variants = variantRows;

  return product;
};

// ==========================================
// CREATE PRODUCT
// ==========================================

// Prices and stock written by the admin API must be real, non-negative numbers.
const assertMoney = (value, label) => {
  if (value === undefined || value === null || value === "") return;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 10000000) {
    throw new Error(`${label} must be a valid non-negative amount.`);
  }
};

const assertStock = (value, label) => {
  if (value === undefined || value === null || value === "") return;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 1000000) {
    throw new Error(`${label} must be a whole number of 0 or more.`);
  }
};

// options.memberDrop: only drop.service sets it. Anything a client sends in the body is ignored,
// so the normal "Add Product" API can never create a drop (or a drop a shop product).
// The API and the database are far apart, so every query costs a long round trip. The admin
// writes below therefore check everything first, then run independent steps together.

// Multipart forms send "false" as text, which is truthy: read flags explicitly.
const flag = (value) => (value === true || value === 1 || value === "true" || value === "1" ? 1 : 0);

const cloudinaryPublicId = (url) => {
  const uploadIndex = String(url || "").indexOf("/upload/");
  if (uploadIndex === -1) return null;
  const publicId = url.substring(uploadIndex + 8).replace(/^v\d+\//, "");
  const dot = publicId.lastIndexOf(".");
  return dot === -1 ? publicId : publicId.substring(0, dot);
};

// Image clean-up in Cloudinary never blocks (or fails) the admin's save.
const removeCloudImages = (publicIds) => {
  for (const publicId of publicIds.filter(Boolean)) {
    Promise.resolve()
      .then(() => deleteProductImage(publicId))
      .catch((error) => console.error("Cloudinary image delete failed:", describeError(error)));
  }
};

const insertImages = async (pool, productId, uploaded) => {
  if (!uploaded.length) return;
  await pool.execute(
    `INSERT INTO product_images (id, product_id, image_url, sort_order, is_primary, created_at)
     VALUES ${uploaded.map(() => "(?, ?, ?, ?, ?, UTC_TIMESTAMP(6))").join(", ")}`,
    uploaded.flatMap((image, i) => [randomUUID(), productId, image.url, i, i === 0 ? 1 : 0])
  );
};

// One statement for all rows. Lists are ordered by created_at, so each row gets a slightly
// later time to keep the order the admin typed.
const insertVariants = async (pool, productId, rows) => {
  if (!rows.length) return;
  await pool.execute(
    `INSERT INTO product_variants (id, product_id, size, color, inventory, sku, created_at, updated_at)
     VALUES ${rows
       .map((_, i) => `(?, ?, ?, ?, ?, ?, DATE_ADD(UTC_TIMESTAMP(6), INTERVAL ${i} MICROSECOND), UTC_TIMESTAMP(6))`)
       .join(", ")}`,
    rows.flatMap((v) => [v.id, productId, v.size, v.color, Number(v.inventory), v.sku || null])
  );
};

const createProduct = async (product, files = [], actor = null, options = {}) => {
  const memberDrop = options.memberDrop === true;
  const pool = await poolPromise;

  const {
    id,
    slug,
    name,
    category_slug,
    category_label,
    fit,
    fabric,
    coverage,
    price,
    mrp,
    best_price,
    rating = 0,
    review_count = 0,
    description,
    fabric_details,
    wash_care,
    tags,
    best_seller = false,
    new_arrival = false,
    trending = false,
    limited_edition = false,
    variants,
  } = product;

  // Product stock is derived from the variants below; any "inventory" sent by
  // a client is ignored so there is a single source of truth.
  const inventory = 0;

  if (!id || !slug || !name) {
    throw new Error("Product id, slug and name are required.");
  }

  assertMoney(price, "Price");
  assertMoney(mrp, "MRP");
  assertMoney(best_price, "Best price");
  // ==========================================
  // PARSE VARIANTS
  // ==========================================

  let parsedVariants = [];

  if (variants) {
    try {
      parsedVariants =
        typeof variants === "string"
          ? JSON.parse(variants)
          : variants;
    } catch (error) {
      throw new Error("Invalid variants JSON format.");
    }

    if (!Array.isArray(parsedVariants)) {
      throw new Error("Variants must be an array.");
    }
  }

  for (const variant of parsedVariants) {
    if (!variant.size || !variant.color || variant.inventory === undefined) {
      throw new Error("Each variant requires size, color and inventory.");
    }
    assertStock(variant.inventory, "Variant inventory");
  }

  const [existingRows] = await pool.execute(
    `
      SELECT id
      FROM products
      WHERE id = ? OR slug = ?
      LIMIT 1
    `,
    [id, slug]
  );

  if (existingRows.length > 0) {
    throw new Error("Product with this ID or slug already exists.");
  }

  // Photos first: if an upload fails, no half-made product is left behind.
  const uploadedImages = files.length > 0 ? await uploadProductImages(files) : [];

  await pool.execute(
    `
      INSERT INTO products
      (
        ${memberDrop ? "is_member_drop," : ""}
        id,
        slug,
        name,
        category_slug,
        category_label,
        fit,
        fabric,
        coverage,
        price,
        mrp,
        best_price,
        rating,
        review_count,
        description,
        fabric_details,
        wash_care,
        tags,
        best_seller,
        new_arrival,
        trending,
        limited_edition,
        inventory,
        created_at,
        updated_at
      )
      VALUES
      (
        ${memberDrop ? "1," : ""}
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
      id,
      slug,
      name,
      category_slug || null,
      category_label,
      fit,
      fabric,
      coverage,
      price,
      mrp,
      best_price,
      rating,
      review_count,
      description || null,
      fabric_details || null,
      wash_care || null,
      tags,
      flag(best_seller),
      flag(new_arrival),
      flag(trending),
      flag(limited_edition),
      inventory,
    ]
  );

  const newVariants = parsedVariants.map((variant) => ({ ...variant, id: randomUUID() }));

  await Promise.all([
    insertImages(pool, id, uploadedImages),
    insertVariants(pool, id, newVariants),
  ]);

  const totalStock = newVariants.reduce((sum, v) => sum + Math.max(0, Number(v.inventory)), 0);

  const [created] = await Promise.all([
    getProductBySlug(slug, { memberDrop }),
    inventoryHistory.syncProductStock(pool, id),
    ...newVariants.map((variant) =>
      inventoryHistory.record(pool, {
        productId: id,
        variantId: variant.id,
        previous: 0,
        next: Number(variant.inventory),
        reason: "Initial stock when the product was created",
        source: "initial_stock",
        referenceType: "product",
        referenceId: id,
        actorId: actor?.id || null,
        dedupeKey: `initial_stock:${variant.id}`,
      })
    ),
    actor
      ? audit.record({
          actor,
          action: "product.create",
          resourceType: "product",
          resourceId: id,
          after: { slug, name, price, mrp, best_price, inventory: totalStock },
        })
      : null,
  ]);

  return created;
};

// ==========================================
// UPDATE PRODUCT
// ==========================================


const updateProduct = async (id, product, files = [], actor = null) => {
  const pool = await poolPromise;

  const {
    slug,
    name,
    category_slug,
    category_label,
    fit,
    fabric,
    coverage,
    price,
    mrp,
    best_price,
    rating,
    review_count,
    description,
    fabric_details,
    wash_care,
    tags,
    best_seller,
    new_arrival,
    trending,
    limited_edition,
    variants,
  } = product;

  let parsedVariants = null;

  if (variants !== undefined) {
    try {
      parsedVariants =
        typeof variants === "string"
          ? JSON.parse(variants)
          : variants;
    } catch {
      throw new Error("Invalid variants JSON format.");
    }

    if (!Array.isArray(parsedVariants)) {
      throw new Error("Variants must be an array.");
    }
  }

  for (const variant of parsedVariants || []) {
    if (
      !variant.size ||
      !variant.color ||
      variant.inventory === undefined ||
      !Number.isFinite(Number(variant.inventory)) ||
      Number(variant.inventory) < 0
    ) {
      throw new Error("Each variant requires size, color and valid inventory.");
    }
  }

  const [beforeSnapshot, [existingRows], [existingVariants], [oldImages]] = await Promise.all([
    actor ? productSnapshot(pool, id) : null,
    pool.execute("SELECT id, is_member_drop FROM products WHERE id = ? LIMIT 1", [id]),
    parsedVariants !== null
      ? pool.execute(
          `
            SELECT id, size, color, inventory
            FROM product_variants
            WHERE product_id = ?
          `,
          [id]
        )
      : [[]],
    files.length > 0
      ? pool.execute("SELECT image_url FROM product_images WHERE product_id = ?", [id])
      : [[]],
  ]);

  if (existingRows.length === 0) {
    throw new Error("Product not found.");
  }

  // A Featured Drop keeps its own slug (its /drops link) and never gets a shop category.
  const isDrop = Number(existingRows[0].is_member_drop) === 1;
  const finalSlug = isDrop
    ? (await pool.execute("SELECT slug FROM products WHERE id = ? LIMIT 1", [id]))[0][0].slug
    : slug;
  const finalCategory = isDrop ? null : category_slug || null;

  assertMoney(price, "Price");
  assertMoney(mrp, "MRP");
  assertMoney(best_price, "Best price");

  // Upload before touching anything: a failed upload leaves the product and its photos as they were.
  const uploadedImages = files.length > 0 ? await uploadProductImages(files) : [];

  await pool.execute(
    `
      UPDATE products SET
        slug = ?,
        name = ?,
        category_slug = ?,
        category_label = ?,
        fit = ?,
        fabric = ?,
        coverage = ?,
        price = ?,
        mrp = ?,
        best_price = ?,
        rating = ?,
        review_count = ?,
        description = ?,
        fabric_details = ?,
        wash_care = ?,
        tags = ?,
        best_seller = ?,
        new_arrival = ?,
        trending = ?,
        limited_edition = ?,
        updated_at = UTC_TIMESTAMP(6)
      WHERE id = ?
    `,
    [
      finalSlug,
      name,
      finalCategory,
      category_label,
      fit,
      fabric,
      coverage,
      price,
      mrp,
      best_price,
      rating,
      review_count,
      description || null,
      fabric_details || null,
      wash_care || null,
      tags,
      flag(best_seller),
      flag(new_arrival),
      flag(trending),
      flag(limited_edition),
      id,
    ]
  );

  // Replace images only when new files are provided.
  const saveImages = async () => {
    if (!uploadedImages.length) return;
    await pool.execute("DELETE FROM product_images WHERE product_id = ?", [id]);
    await insertImages(pool, id, uploadedImages);
    removeCloudImages(oldImages.map((image) => cloudinaryPublicId(image.image_url)));
  };

  // Update variants without replacing existing IDs.
  const saveVariants = async () => {
    if (parsedVariants === null) return;

    const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
    const processedIds = new Set();
    const updates = [];
    const additions = [];
    const history = [];
    const track = (variantId, previous, next, reason, source, dedupeKey) =>
      history.push({
        productId: id,
        variantId,
        previous,
        next,
        reason,
        source,
        referenceType: "product",
        referenceId: id,
        actorId: actor?.id || null,
        ...(dedupeKey ? { dedupeKey } : {}),
      });

    for (const variant of parsedVariants) {
      const free = (item) => !processedIds.has(String(item.id));
      const existing =
        (variant.id &&
          existingVariants.find((item) => String(item.id) === String(variant.id) && free(item))) ||
        existingVariants.find(
          (item) => same(item.size, variant.size) && same(item.color, variant.color) && free(item)
        );

      if (existing) {
        processedIds.add(String(existing.id));
        updates.push({ existing, variant });
      } else {
        additions.push({ ...variant, id: randomUUID() });
      }
    }

    const updateOne = async ({ existing, variant }) => {
      await pool.execute(
        `
          UPDATE product_variants SET
            size = ?,
            color = ?,
            inventory = ?,
            sku = ?,
            updated_at = UTC_TIMESTAMP(6)
          WHERE id = ? AND product_id = ?
        `,
        [
          variant.size,
          variant.color,
          Number(variant.inventory),
          variant.sku || null,
          existing.id,
          id,
        ]
      );
      // The row was just set to this exact number, so the change is known without a second read.
      track(existing.id, existing.inventory, Number(variant.inventory), "Stock edited by admin", "admin_edit");
    };

    // Renamed sizes/colours are saved in the order given (one may free the name another takes).
    const renamed = updates.some(
      ({ existing, variant }) =>
        String(existing.size) !== String(variant.size) || String(existing.color) !== String(variant.color)
    );
    if (renamed) for (const update of updates) await updateOne(update);
    else await Promise.all(updates.map(updateOne));

    await insertVariants(pool, id, additions);
    for (const added of additions) {
      track(
        added.id,
        0,
        Number(added.inventory),
        "New size/colour added with opening stock",
        "initial_stock",
        `initial_stock:${added.id}`
      );
    }

    // Delete omitted variants only if no order references them.
    await Promise.all(
      existingVariants
        .filter((existing) => !processedIds.has(String(existing.id)))
        .map(async (existing) => {
          const [orderRows] = await pool.execute(
            `
              SELECT 1
              FROM order_items
              WHERE variant_id = ?
              LIMIT 1
            `,
            [existing.id]
          );
          if (orderRows.length > 0) return;

          await pool.execute(
            `
              DELETE FROM product_variants
              WHERE id = ? AND product_id = ?
            `,
            [existing.id, id]
          );
          track(existing.id, existing.inventory, 0, "Size/colour removed from the product", "admin_edit");
        })
    );

    await Promise.all(history.map((entry) => inventoryHistory.record(pool, entry)));
  };

  await Promise.all([saveImages(), saveVariants()]);

  // Total stock = sum of variant stock, recalculated on the server every save.
  await inventoryHistory.syncProductStock(pool, id);

  const writeAudit = async () => {
    if (!actor) return;
    const diff = changedFields(beforeSnapshot, await productSnapshot(pool, id));
    if (!diff.changed && files.length === 0 && parsedVariants === null) return;
    await audit.record({
      actor,
      action: "product.update",
      resourceType: "product",
      resourceId: id,
      before: diff.before,
      after: {
        ...diff.after,
        ...(files.length > 0 ? { imagesReplaced: files.length } : {}),
        ...(parsedVariants !== null ? { variantsSubmitted: parsedVariants.length } : {}),
      },
    });
  };

  const [updated] = await Promise.all([
    getProductBySlug(finalSlug, { memberDrop: isDrop }),
    writeAudit(),
  ]);
  return updated;
};


// ==========================================
// DELETE PRODUCT
// ==========================================

const deleteProduct = async (id, actor = null) => {
  const pool = await poolPromise;

  const [beforeSnapshot, [productRows], [orderVariantRows], [imageRows]] = await Promise.all([
    actor ? productSnapshot(pool, id) : null,
    pool.execute(
      `
        SELECT id
        FROM products
        WHERE id = ?
        LIMIT 1
      `,
      [id]
    ),
    pool.execute(
      `
        SELECT pv.id
        FROM product_variants pv
        INNER JOIN order_items oi
          ON oi.variant_id = pv.id
        WHERE pv.product_id = ?
        LIMIT 1
      `,
      [id]
    ),
    pool.execute(
      `
        SELECT image_url
        FROM product_images
        WHERE product_id = ?
      `,
      [id]
    ),
  ]);

  if (productRows.length === 0) {
    throw new Error("Product not found.");
  }

  // Never delete a product whose variants are used in an order.
  if (orderVariantRows.length > 0) {
    throw new Error(
      "This product cannot be deleted because one or more of its variants are already used in an order."
    );
  }

  await Promise.all([
    pool.execute("DELETE FROM product_variants WHERE product_id = ?", [id]),
    pool.execute("DELETE FROM product_images WHERE product_id = ?", [id]),
  ]);

  await pool.execute(
    `
      DELETE FROM products
      WHERE id = ?
    `,
    [id]
  );

  removeCloudImages(imageRows.map((image) => cloudinaryPublicId(image.image_url)));

  if (actor) {
    await audit.record({
      actor,
      action: "product.delete",
      resourceType: "product",
      resourceId: id,
      before: beforeSnapshot,
    });
  }

  return true;
};

// ==========================================
// EXPORTS
// ==========================================

module.exports = {
  getAllProducts,
  clearProductListCache,
  getProductBySlug,
  // Admin changes show up in the public list immediately.
  createProduct: async (...a) => { const r = await createProduct(...a); clearProductListCache(); return r; },
  updateProduct: async (...a) => { const r = await updateProduct(...a); clearProductListCache(); return r; },
  deleteProduct: async (...a) => { const r = await deleteProduct(...a); clearProductListCache(); return r; },
};