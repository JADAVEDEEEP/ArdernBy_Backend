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

  // ==========================================
  // CHECK DUPLICATE PRODUCT
  // ==========================================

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

  // ==========================================
  // CREATE PRODUCT
  // ==========================================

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
      best_seller ? 1 : 0,
      new_arrival ? 1 : 0,
      trending ? 1 : 0,
      limited_edition ? 1 : 0,
      inventory,
    ]
  );

  // ==========================================
  // UPLOAD PRODUCT IMAGES
  // ==========================================

  if (files.length > 0) {
    const uploadedImages = await uploadProductImages(files);

    for (let i = 0; i < uploadedImages.length; i++) {
      const image = uploadedImages[i];

      await pool.execute(
        `
          INSERT INTO product_images
          (
            id,
            product_id,
            image_url,
            sort_order,
            is_primary,
            created_at
          )
          VALUES
          (
            ?,
            ?,
            ?,
            ?,
            ?,
            UTC_TIMESTAMP(6)
          )
        `,
        [
          randomUUID(),
          id,
          image.url,
          i,
          i === 0 ? 1 : 0,
        ]
      );
    }
  }

  // ==========================================
  // CREATE PRODUCT VARIANTS
  // ==========================================

  for (const variant of parsedVariants) {
    if (
      !variant.size ||
      !variant.color ||
      variant.inventory === undefined
    ) {
      throw new Error(
        "Each variant requires size, color and inventory."
      );
    }

    assertStock(variant.inventory, "Variant inventory");

    const newVariantId = randomUUID();

    await pool.execute(
      `
        INSERT INTO product_variants
        (
          id,
          product_id,
          size,
          color,
          inventory,
          sku,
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
          UTC_TIMESTAMP(6),
          UTC_TIMESTAMP(6)
        )
      `,
      [
        newVariantId,
        id,
        variant.size,
        variant.color,
        Number(variant.inventory),
        variant.sku || null,
      ]
    );

    await inventoryHistory.record(pool, {
      productId: id,
      variantId: newVariantId,
      previous: 0,
      next: Number(variant.inventory),
      reason: "Initial stock when the product was created",
      source: "initial_stock",
      referenceType: "product",
      referenceId: id,
      actorId: actor?.id || null,
      dedupeKey: `initial_stock:${newVariantId}`,
    });
  }

  await inventoryHistory.syncProductStock(pool, id);

  if (actor) {
    const created = await productSnapshot(pool, id);
    await audit.record({
      actor,
      action: "product.create",
      resourceType: "product",
      resourceId: id,
      after: { slug, name, price, mrp, best_price, inventory: created ? created.inventory : 0 },
    });
  }

  return getProductBySlug(slug, { memberDrop });
};

// ==========================================
// UPDATE PRODUCT
// ==========================================


const updateProduct = async (id, product, files = [], actor = null) => {
  const pool = await poolPromise;

  const beforeSnapshot = actor ? await productSnapshot(pool, id) : null;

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

  const [existingRows] = await pool.execute(
    "SELECT id, is_member_drop FROM products WHERE id = ? LIMIT 1",
    [id]
  );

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
      best_seller ? 1 : 0,
      new_arrival ? 1 : 0,
      trending ? 1 : 0,
      limited_edition ? 1 : 0,
      id,
    ]
  );

  // Update images only when new files are provided.
  if (files.length > 0) {
    const [oldImages] = await pool.execute(
      "SELECT image_url FROM product_images WHERE product_id = ?",
      [id]
    );

    for (const image of oldImages) {
      try {
        const url = image.image_url;
        const uploadIndex = url.indexOf("/upload/");

        if (uploadIndex !== -1) {
          let publicId = url.substring(uploadIndex + 8);
          publicId = publicId.replace(/^v\d+\//, "");

          const extensionIndex = publicId.lastIndexOf(".");
          if (extensionIndex !== -1) {
            publicId = publicId.substring(0, extensionIndex);
          }

          await deleteProductImage(publicId);
        }
      } catch (error) {
        console.error(
          "Old Cloudinary image delete failed:",
          describeError(error)
        );
      }
    }

    await pool.execute(
      "DELETE FROM product_images WHERE product_id = ?",
      [id]
    );

    const uploadedImages = await uploadProductImages(files);

    for (let i = 0; i < uploadedImages.length; i++) {
      await pool.execute(
        `
          INSERT INTO product_images
            (id, product_id, image_url, sort_order, is_primary, created_at)
          VALUES (?, ?, ?, ?, ?, UTC_TIMESTAMP(6))
        `,
        [
          randomUUID(),
          id,
          uploadedImages[i].url,
          i,
          i === 0 ? 1 : 0,
        ]
      );
    }
  }

  // Update variants without replacing existing IDs.
  if (parsedVariants !== null) {
    const [existingVariants] = await pool.execute(
      `
        SELECT id, size, color, inventory
        FROM product_variants
        WHERE product_id = ?
      `,
      [id]
    );

    const processedIds = new Set();

    for (const variant of parsedVariants) {
      if (
        !variant.size ||
        !variant.color ||
        variant.inventory === undefined ||
        !Number.isFinite(Number(variant.inventory)) ||
        Number(variant.inventory) < 0
      ) {
        throw new Error(
          "Each variant requires size, color and valid inventory."
        );
      }

      let existing = variant.id
        ? existingVariants.find(
            (item) =>
              String(item.id) === String(variant.id) &&
              !processedIds.has(String(item.id))
          )
        : null;

      if (!existing) {
        existing = existingVariants.find(
          (item) =>
            String(item.size).toLowerCase() ===
              String(variant.size).toLowerCase() &&
            String(item.color).toLowerCase() ===
              String(variant.color).toLowerCase() &&
            !processedIds.has(String(item.id))
        );
      }

      if (existing) {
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

        processedIds.add(String(existing.id));

        // The variant row was just set to this exact number, so the change is
        // known without a second read. (Orders adjust stock on their own paths.)
        await inventoryHistory.record(pool, {
          productId: id,
          variantId: existing.id,
          previous: existing.inventory,
          next: Number(variant.inventory),
          reason: "Stock edited by admin",
          source: "admin_edit",
          referenceType: "product",
          referenceId: id,
          actorId: actor?.id || null,
        });
      } else {
        const addedVariantId = randomUUID();

        await pool.execute(
          `
            INSERT INTO product_variants
              (id, product_id, size, color, inventory, sku,
               created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6))
          `,
          [
            addedVariantId,
            id,
            variant.size,
            variant.color,
            Number(variant.inventory),
            variant.sku || null,
          ]
        );

        await inventoryHistory.record(pool, {
          productId: id,
          variantId: addedVariantId,
          previous: 0,
          next: Number(variant.inventory),
          reason: "New size/colour added with opening stock",
          source: "initial_stock",
          referenceType: "product",
          referenceId: id,
          actorId: actor?.id || null,
          dedupeKey: `initial_stock:${addedVariantId}`,
        });
      }
    }

    // Delete omitted variants only if no order references them.
    for (const existing of existingVariants) {
      if (processedIds.has(String(existing.id))) {
        continue;
      }

      const [orderRows] = await pool.execute(
        `
          SELECT 1
          FROM order_items
          WHERE variant_id = ?
          LIMIT 1
        `,
        [existing.id]
      );

      if (orderRows.length === 0) {
        await pool.execute(
          `
            DELETE FROM product_variants
            WHERE id = ? AND product_id = ?
          `,
          [existing.id, id]
        );

        await inventoryHistory.record(pool, {
          productId: id,
          variantId: existing.id,
          previous: existing.inventory,
          next: 0,
          reason: "Size/colour removed from the product",
          source: "admin_edit",
          referenceType: "product",
          referenceId: id,
          actorId: actor?.id || null,
        });
      }
    }
  }

  // Total stock = sum of variant stock, recalculated on the server every save.
  await inventoryHistory.syncProductStock(pool, id);

  if (actor) {
    const afterSnapshot = await productSnapshot(pool, id);
    const diff = changedFields(beforeSnapshot, afterSnapshot);

    if (diff.changed || files.length > 0 || parsedVariants !== null) {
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
    }
  }

  return getProductBySlug(finalSlug, { memberDrop: isDrop });
};


// ==========================================
// DELETE PRODUCT
// ==========================================

const deleteProduct = async (id, actor = null) => {
  const pool = await poolPromise;

  const beforeSnapshot = actor ? await productSnapshot(pool, id) : null;

  // ==========================================
  // CHECK PRODUCT
  // ==========================================

  const [productRows] = await pool.execute(
    `
      SELECT id
      FROM products
      WHERE id = ?
      LIMIT 1
    `,
    [id]
  );

  if (productRows.length === 0) {
    throw new Error("Product not found.");
  }

  // ==========================================
  // CHECK IF VARIANTS ARE USED IN ORDERS
  // ==========================================

  const [orderVariantRows] = await pool.execute(
    `
      SELECT pv.id
      FROM product_variants pv
      INNER JOIN order_items oi
        ON oi.variant_id = pv.id
      WHERE pv.product_id = ?
      LIMIT 1
    `,
    [id]
  );

  if (orderVariantRows.length > 0) {
    throw new Error(
      "This product cannot be deleted because one or more of its variants are already used in an order."
    );
  }

  // ==========================================
  // GET PRODUCT IMAGES
  // ==========================================

  const [imageRows] = await pool.execute(
    `
      SELECT image_url
      FROM product_images
      WHERE product_id = ?
    `,
    [id]
  );

  // ==========================================
  // DELETE IMAGES FROM CLOUDINARY
  // ==========================================

  for (const image of imageRows) {
    try {
      const url = image.image_url;

      const uploadIndex = url.indexOf("/upload/");

      if (uploadIndex !== -1) {
        let publicId = url.substring(uploadIndex + 8);

        publicId = publicId.replace(/^v\d+\//, "");

        publicId = publicId.substring(
          0,
          publicId.lastIndexOf(".")
        );

        await deleteProductImage(publicId);
      }
    } catch (error) {
      console.error(
        "Cloudinary image delete failed:",
        describeError(error)
      );
    }
  }

  // ==========================================
  // DELETE VARIANTS
  // ==========================================

  await pool.execute(
    `
      DELETE FROM product_variants
      WHERE product_id = ?
    `,
    [id]
  );

  // ==========================================
  // DELETE IMAGE RECORDS
  // ==========================================

  await pool.execute(
    `
      DELETE FROM product_images
      WHERE product_id = ?
    `,
    [id]
  );

  // ==========================================
  // DELETE PRODUCT
  // ==========================================

  await pool.execute(
    `
      DELETE FROM products
      WHERE id = ?
    `,
    [id]
  );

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