const { randomUUID } = require("crypto");
const { poolPromise } = require("../config/sql");
const productService = require("./product.service");
const membership = require("./membership.service");
const audit = require("./audit.service");

// ==========================================
// MEMBERS-ONLY FEATURED DROPS
//
// A drop is a normal product row with products.is_member_drop = 1 plus one row in
// featured_drops (title, status, order, schedule). See scripts/sql/member_drops_phase1.sql.
//
// Who can see a drop: a signed-in customer whose membership term is in force right now
// (membership.getMemberContext, read from the database on EVERY request, so access ends the
// moment a term expires). Everyone else gets "not found", never a hint the drop exists.
// The public product, search, wishlist, review and preview-price queries all exclude drops.
// Cart add and order placement re-check access here.
// ==========================================

const STATUSES = ["draft", "live", "ended"];
const UTC_FMT = "%Y-%m-%dT%H:%i:%sZ";
const MAX_DROPS = 60;
const MAX_ORDER = 9999;

const httpError = (message, statusCode = 400, code) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  if (code) error.code = code;
  return error;
};

const notFound = () => httpError("Product not found.", 404, "NOT_FOUND");

// Missing table / column: the migration has not been applied yet.
const notReady = (error) => Boolean(error) && [1146, 1054].includes(error.errno);
const NOT_READY_MESSAGE = "Featured Drops are not available yet: the database update has not been applied.";

// A drop members can see and buy right now. Compared in SQL against UTC_TIMESTAMP(), so the
// answer does not depend on the server's or the database session's time zone.
const LIVE_SQL = `fd.status = 'live'
  AND (fd.starts_at IS NULL OR fd.starts_at <= UTC_TIMESTAMP())
  AND (fd.ends_at IS NULL OR fd.ends_at > UTC_TIMESTAMP())`;

const DROP_COLUMNS = `
  fd.drop_title,
  fd.status AS drop_status,
  fd.display_order,
  DATE_FORMAT(fd.starts_at, '${UTC_FMT}') AS starts_at,
  DATE_FORMAT(fd.ends_at, '${UTC_FMT}') AS ends_at,
  (${LIVE_SQL}) AS is_live_now`;

// ---- access -----------------------------------------------------------------

// true only for a signed-in customer with a membership term in force right now.
const hasAccess = async (executor, userId) => {
  if (!userId) return false;
  const member = await membership.getMemberContext(executor, userId);
  return Boolean(member);
};

// Of these product ids, the ones that are Featured Drops, with whether each is live now.
const dropInfo = async (executor, productIds) => {
  const ids = [...new Set(productIds)].filter(Boolean).map(String);
  if (ids.length === 0) return new Map();
  const [rows] = await executor.execute(
    `SELECT p.id, p.name, (fd.product_id IS NOT NULL AND ${LIVE_SQL}) AS live
       FROM products p
       LEFT JOIN featured_drops fd ON fd.product_id = p.id
      WHERE p.is_member_drop = 1 AND p.id IN (${ids.map(() => "?").join(",")})`,
    ids
  );
  return new Map(rows.map((r) => [r.id, { name: r.name, live: Number(r.live) === 1 }]));
};

// Adding to the bag: a drop product is "not found" unless the customer is a member and the drop
// is live. Normal products pass straight through (one indexed lookup).
const assertCanAddToCart = async (executor, userId, productId) => {
  const drops = await dropInfo(executor, [productId]);
  if (drops.size === 0) return;
  const info = drops.get(String(productId));
  if (!info || !info.live || !(await hasAccess(executor, userId))) throw notFound();
};

// Placing an order (createOrder and partial COD both price through order.quoteCart): every drop
// line must still be live and the customer must still be a member. Membership can lapse, or a
// drop can end, between adding to the bag and paying.
const assertCanOrder = async (executor, userId, items) => {
  const drops = await dropInfo(executor, items.map((i) => i.product_id));
  if (drops.size === 0) return;
  const member = await hasAccess(executor, userId);
  const blocked = [...drops.values()].filter((d) => !member || !d.live);
  if (blocked.length === 0) return;
  const error = httpError(
    blocked.length === 1
      ? `${blocked[0].name} is a members-only drop that is no longer available to you. Please remove it from your bag.`
      : "Some members-only drops in your bag are no longer available to you. Please remove them from your bag.",
    409,
    "DROP_UNAVAILABLE"
  );
  throw error;
};

// Reading the bag: drop lines the customer may no longer buy (membership expired, drop ended or
// unpublished) are taken out, so the bag never shows or prices them. Returns the removed line ids.
const pruneCart = async (executor, userId, cartId, items) => {
  const drops = await dropInfo(executor, items.map((i) => i.product_id));
  if (drops.size === 0) return [];
  const member = await hasAccess(executor, userId);
  const removeIds = items
    .filter((i) => {
      const d = drops.get(String(i.product_id));
      return d && (!member || !d.live);
    })
    .map((i) => i.id);
  if (removeIds.length === 0) return [];
  await executor.execute(
    `DELETE FROM cart_items WHERE cart_id = ? AND id IN (${removeIds.map(() => "?").join(",")})`,
    [cartId, ...removeIds]
  );
  return removeIds;
};

// ---- shaping ----------------------------------------------------------------

const attachMedia = async (pool, products) => {
  if (products.length === 0) return products;
  const ids = products.map((p) => p.id);
  const marks = ids.map(() => "?").join(",");
  const [[images], [variants]] = await Promise.all([
    pool.query(
      `SELECT id, product_id, image_url, sort_order, is_primary FROM product_images
        WHERE product_id IN (${marks}) ORDER BY sort_order ASC`,
      ids
    ),
    pool.query(
      `SELECT id, product_id, size, color, inventory, sku FROM product_variants
        WHERE product_id IN (${marks}) ORDER BY created_at ASC`,
      ids
    ),
  ]);
  for (const p of products) {
    p.images = images.filter((i) => i.product_id === p.id).map(({ product_id, ...img }) => img);
    p.variants = variants.filter((v) => v.product_id === p.id);
  }
  return products;
};

const PRODUCT_COLUMNS = `
  p.id, p.slug, p.name, p.category_label, p.fit, p.fabric, p.coverage,
  p.price, p.mrp, p.best_price, p.description, p.fabric_details, p.wash_care, p.tags,
  p.best_seller, p.new_arrival, p.trending, p.limited_edition,
  COALESCE((SELECT ROUND(AVG(pr.rating), 1) FROM product_reviews pr WHERE pr.product_id = p.id), 0) AS rating,
  (SELECT COUNT(*) FROM product_reviews pr WHERE pr.product_id = p.id) AS review_count,
  1 AS is_member_drop,
  COALESCE((SELECT SUM(GREATEST(pv.inventory, 0)) FROM product_variants pv WHERE pv.product_id = p.id), 0) AS inventory,
  p.created_at, p.updated_at`;

// ---- member side --------------------------------------------------------------

const listForMember = async (userId) => {
  const pool = await poolPromise;
  try {
    if (!(await hasAccess(pool, userId))) throw notFound();
    const [rows] = await pool.execute(
      `SELECT ${PRODUCT_COLUMNS}, ${DROP_COLUMNS}
         FROM products p
         INNER JOIN featured_drops fd ON fd.product_id = p.id
        WHERE p.is_member_drop = 1 AND ${LIVE_SQL}
        ORDER BY fd.display_order ASC, fd.created_at ASC, p.id ASC
        LIMIT ${MAX_DROPS}`
    );
    return attachMedia(pool, rows);
  } catch (error) {
    if (notReady(error)) throw notFound();
    throw error;
  }
};

const getForMember = async (userId, slug) => {
  if (typeof slug !== "string" || !slug || slug.length > 200) throw notFound();
  const pool = await poolPromise;
  try {
    if (!(await hasAccess(pool, userId))) throw notFound();
    const [rows] = await pool.execute(
      `SELECT ${PRODUCT_COLUMNS}, ${DROP_COLUMNS}
         FROM products p
         INNER JOIN featured_drops fd ON fd.product_id = p.id
        WHERE p.slug = ? AND p.is_member_drop = 1 AND ${LIVE_SQL}
        LIMIT 1`,
      [slug]
    );
    if (rows.length === 0) throw notFound();
    const [product] = await attachMedia(pool, rows);
    return product;
  } catch (error) {
    if (notReady(error)) throw notFound();
    throw error;
  }
};

// ---- admin side ----------------------------------------------------------------

const CONTROL_CHARS = /[\u0000-\u001F\u007F]/;

const cleanText = (label, value, max, { required = false, multiline = false } = {}) => {
  if (value === undefined || value === null) value = "";
  if (typeof value !== "string") throw httpError(`${label} must be text.`);
  const text = value.trim();
  if (required && !text) throw httpError(`${label} is required.`);
  if (text.length > max) throw httpError(`${label} must be at most ${max} characters.`);
  const bad = multiline ? /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/ : CONTROL_CHARS;
  if (bad.test(text)) throw httpError(`${label} contains invalid characters.`);
  return text;
};

const cleanMoney = (label, value, { required = false } = {}) => {
  if (value === undefined || value === null || value === "") {
    if (required) throw httpError(`${label} is required.`);
    return null;
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > 10000000) throw httpError(`${label} must be an amount above 0.`);
  return Math.round(n * 100) / 100;
};

const cleanStatus = (value) => {
  if (!STATUSES.includes(value)) throw httpError("Status must be draft, live or ended.");
  return value;
};

const cleanOrder = (value) => {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > MAX_ORDER) {
    throw httpError(`Display order must be a whole number from 0 to ${MAX_ORDER}.`);
  }
  return n;
};

// ISO string -> UTC "YYYY-MM-DD HH:MM:SS" (same rule as banners).
const cleanDate = (label, value) => {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw httpError(`${label} is not a valid date.`);
  const date = new Date(value);
  if (Number.isNaN(date.getTime()) || date.getUTCFullYear() < 2000 || date.getUTCFullYear() > 2100) {
    throw httpError(`${label} is not a valid date.`);
  }
  return date.toISOString().slice(0, 19).replace("T", " ");
};

// [{ size, color?, inventory }] -> variants with one colour each. Sizes must be unique per colour.
const cleanVariants = (raw, fallbackColor) => {
  let list = raw;
  if (typeof raw === "string") {
    try {
      list = JSON.parse(raw);
    } catch {
      throw httpError("Sizes could not be read. Please try again.");
    }
  }
  if (!Array.isArray(list) || list.length === 0) throw httpError("Add at least one size with its stock.");
  if (list.length > 30) throw httpError("A drop can have at most 30 sizes.");
  const seen = new Set();
  return list.map((v) => {
    const size = cleanText("Size", v && v.size, 20, { required: true });
    const color = cleanText("Colour", (v && v.color) || fallbackColor || "Black", 40, { required: true });
    const n = Number(v && v.inventory);
    if (!Number.isInteger(n) || n < 0 || n > 1000000) throw httpError(`Stock for ${size} must be a whole number of 0 or more.`);
    const key = `${size.toLowerCase()}|${color.toLowerCase()}`;
    if (seen.has(key)) throw httpError(`Size ${size} is listed twice.`);
    seen.add(key);
    return { ...(v && v.id ? { id: String(v.id) } : {}), size, color, inventory: n };
  });
};

const slugify = (text) =>
  text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 150) || "drop";

// Body fields (multipart, so every value is a string) -> product fields + drop fields.
const readFields = (fields, existing = null) => {
  // On create every field is read (a missing one fails its own check); on edit only sent fields change.
  const pick = (key) => (fields[key] === undefined && existing ? undefined : fields[key] ?? "");
  const name = pick("name") !== undefined ? cleanText("Name", fields.name, 200, { required: true }) : existing.name;
  const description =
    pick("description") !== undefined
      ? cleanText("Description", fields.description, 5000, { multiline: true })
      : existing.description || "";
  const price = pick("price") !== undefined ? cleanMoney("Price", fields.price, { required: true }) : Number(existing.price);
  // MRP is optional: empty means "same as the price". On an edit that does not send it, a drop
  // that had no real MRP (MRP == old price) keeps following the price instead of blocking a raise.
  let mrp;
  if (pick("mrp") !== undefined) mrp = cleanMoney("MRP", fields.mrp);
  else mrp = Number(existing.mrp) > Number(existing.price) ? Number(existing.mrp) : null;
  if (mrp === null) mrp = price;
  if (mrp < price) throw httpError("MRP cannot be lower than the price.");
  const fit = pick("fit") !== undefined ? cleanText("Fit", fields.fit, 30) || "Oversized" : existing.fit;
  const fabric = pick("fabric") !== undefined ? cleanText("Fabric", fields.fabric, 50) || "Cotton" : existing.fabric;
  const color = pick("color") !== undefined ? cleanText("Colour", fields.color, 40) : null;

  const dropTitle =
    pick("dropTitle") !== undefined ? cleanText("Drop title", fields.dropTitle, 150, { required: true }) : existing.drop_title;
  const status = pick("status") ? cleanStatus(fields.status) : existing ? existing.drop_status : "draft";
  const displayOrder = pick("displayOrder") !== undefined ? cleanOrder(fields.displayOrder) : existing ? existing.display_order : null;
  const startsAt = pick("startsAt") !== undefined ? cleanDate("Start date", fields.startsAt) : existing ? existing.starts_at_sql : null;
  const endsAt = pick("endsAt") !== undefined ? cleanDate("End date", fields.endsAt) : existing ? existing.ends_at_sql : null;
  if (startsAt && endsAt && endsAt <= startsAt) throw httpError("End date must be after the start date.");

  const variants = pick("variants") !== undefined ? cleanVariants(fields.variants, color) : undefined;
  return { name, description, price, mrp, fit, fabric, dropTitle, status, displayOrder, startsAt, endsAt, variants };
};

const ADMIN_SELECT = `
  SELECT ${PRODUCT_COLUMNS}, ${DROP_COLUMNS},
         DATE_FORMAT(fd.starts_at, '%Y-%m-%d %H:%i:%s') AS starts_at_sql,
         DATE_FORMAT(fd.ends_at, '%Y-%m-%d %H:%i:%s') AS ends_at_sql
    FROM products p
    INNER JOIN featured_drops fd ON fd.product_id = p.id
   WHERE p.is_member_drop = 1`;

const shapeAdmin = ({ starts_at_sql, ends_at_sql, ...row }) => row;

const adminGetRow = async (pool, id) => {
  if (typeof id !== "string" || !id || id.length > 100) throw httpError("Drop not found.", 404);
  const [rows] = await pool.execute(`${ADMIN_SELECT} AND p.id = ? LIMIT 1`, [id]);
  if (rows.length === 0) throw httpError("Drop not found.", 404);
  return rows[0];
};

const adminList = async () => {
  const pool = await poolPromise;
  try {
    const [rows] = await pool.execute(
      `${ADMIN_SELECT} ORDER BY fd.display_order ASC, fd.created_at ASC, p.id ASC LIMIT ${MAX_DROPS}`
    );
    return (await attachMedia(pool, rows)).map(shapeAdmin);
  } catch (error) {
    if (notReady(error)) throw httpError(NOT_READY_MESSAGE, 503);
    throw error;
  }
};

const adminGet = async (id) => {
  const pool = await poolPromise;
  const row = await adminGetRow(pool, id);
  const [product] = await attachMedia(pool, [row]);
  return shapeAdmin(product);
};

const adminCreate = async (fields, files, actor) => {
  const input = readFields(fields || {});
  if (!input.variants) throw httpError("Add at least one size with its stock.");
  if (!files || files.length === 0) throw httpError("Add at least one image.");

  const pool = await poolPromise;
  let displayOrder = input.displayOrder;
  try {
    const [[count]] = await pool.execute(
      "SELECT COUNT(*) AS total, COALESCE(MAX(display_order), -1) AS top FROM featured_drops"
    );
    if (Number(count.total) >= MAX_DROPS) throw httpError(`You can keep at most ${MAX_DROPS} Featured Drops.`);
    if (displayOrder === null) displayOrder = Math.min(Number(count.top) + 1, MAX_ORDER);
  } catch (error) {
    if (notReady(error)) throw httpError(NOT_READY_MESSAGE, 503);
    throw error;
  }

  const id = randomUUID();
  const slug = `${slugify(input.name)}-drop-${id.slice(0, 8)}`;

  // The product row is written with is_member_drop = 1 from the start, so it is never visible in
  // the shop, not even for a moment. Until the featured_drops row exists it is visible nowhere.
  await productService.createProduct(
    {
      id,
      slug,
      name: input.name,
      category_slug: null,
      category_label: "Featured Drop",
      fit: input.fit || "Oversized",
      fabric: input.fabric || "Cotton",
      coverage: "Full",
      price: input.price,
      mrp: input.mrp,
      best_price: input.price,
      description: input.description,
      tags: "featured-drop",
      variants: input.variants,
    },
    files,
    actor,
    { memberDrop: true }
  );

  try {
    await pool.execute(
      `INSERT INTO featured_drops (product_id, drop_title, status, display_order, starts_at, ends_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP())`,
      [id, input.dropTitle, input.status, displayOrder, input.startsAt, input.endsAt]
    );
  } catch (error) {
    // Do not leave an orphan product behind.
    await productService.deleteProduct(id).catch(() => {});
    throw error;
  }

  if (actor) {
    await audit.record({
      actor,
      action: "drop.create",
      resourceType: "product",
      resourceId: id,
      after: { dropTitle: input.dropTitle, status: input.status, displayOrder },
    });
  }
  return adminGet(id);
};

const adminUpdate = async (id, fields, files, actor) => {
  const pool = await poolPromise;
  const existing = await adminGetRow(pool, id);
  const input = readFields(fields || {}, existing);

  await productService.updateProduct(
    id,
    {
      slug: existing.slug,
      name: input.name,
      category_slug: null,
      category_label: existing.category_label,
      fit: input.fit,
      fabric: input.fabric,
      coverage: existing.coverage,
      price: input.price,
      mrp: input.mrp,
      best_price: input.price,
      rating: 0,
      review_count: 0,
      description: input.description,
      fabric_details: existing.fabric_details,
      wash_care: existing.wash_care,
      tags: existing.tags || "featured-drop",
      best_seller: false,
      new_arrival: false,
      trending: false,
      limited_edition: false,
      ...(input.variants ? { variants: input.variants } : {}),
    },
    files || [],
    actor
  );

  await pool.execute(
    `UPDATE featured_drops
        SET drop_title = ?, status = ?, display_order = ?, starts_at = ?, ends_at = ?, updated_at = UTC_TIMESTAMP()
      WHERE product_id = ?`,
    [input.dropTitle, input.status, input.displayOrder ?? existing.display_order, input.startsAt, input.endsAt, id]
  );

  if (actor) {
    await audit.record({
      actor,
      action: "drop.update",
      resourceType: "product",
      resourceId: id,
      before: { dropTitle: existing.drop_title, status: existing.drop_status, displayOrder: existing.display_order },
      after: { dropTitle: input.dropTitle, status: input.status, displayOrder: input.displayOrder ?? existing.display_order },
    });
  }
  return adminGet(id);
};

const adminSetStatus = async (id, status, actor) => {
  const next = cleanStatus(status);
  const pool = await poolPromise;
  const existing = await adminGetRow(pool, id);
  await pool.execute("UPDATE featured_drops SET status = ?, updated_at = UTC_TIMESTAMP() WHERE product_id = ?", [next, id]);
  productService.clearProductListCache();
  if (actor) {
    await audit.record({
      actor,
      action: "drop.status",
      resourceType: "product",
      resourceId: id,
      before: { status: existing.drop_status },
      after: { status: next },
    });
  }
  return adminGet(id);
};

// ids: every drop id in the new order. Order values become 0, 1, 2...
const adminReorder = async (ids, actor) => {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_DROPS) throw httpError("Send the drops in their new order.");
  const clean = ids.map((v) => String(v));
  if (new Set(clean).size !== clean.length) throw httpError("A drop is listed twice.");
  const pool = await poolPromise;
  const [rows] = await pool.execute(
    `SELECT product_id FROM featured_drops WHERE product_id IN (${clean.map(() => "?").join(",")})`,
    clean
  );
  if (rows.length !== clean.length) throw httpError("One of the drops no longer exists. Refresh and try again.", 409);

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    for (let i = 0; i < clean.length; i++) {
      await connection.execute(
        "UPDATE featured_drops SET display_order = ?, updated_at = UTC_TIMESTAMP() WHERE product_id = ?",
        [i, clean[i]]
      );
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
  if (actor) {
    await audit.record({ actor, action: "drop.reorder", resourceType: "featured_drops", resourceId: "order", after: { ids: clean } });
  }
  return adminList();
};

// Deleting removes the product, its sizes, images and the drop row. A drop that has been ordered
// cannot be deleted (order history needs it): set it to "ended" instead.
const adminDelete = async (id, actor) => {
  const pool = await poolPromise;
  await adminGetRow(pool, id);
  try {
    await productService.deleteProduct(id, actor);
  } catch (error) {
    if (/already used in an order/.test(error.message)) {
      throw httpError("This drop has been ordered, so it cannot be deleted. Set its status to Ended instead.", 409);
    }
    throw error;
  }
  return true;
};

// ---- full product form ("Add Product" with type Featured Drop) -----------------
// Every normal product field comes from the product form; only the drop settings are read here.
const readDropSettings = (fields, existing = null) => ({
  dropTitle: fields.dropTitle !== undefined && fields.dropTitle !== ""
    ? cleanText("Drop title", fields.dropTitle, 150, { required: true })
    : existing ? existing.drop_title : "Featured Drop",
  status: fields.dropStatus ? cleanStatus(fields.dropStatus) : existing ? existing.drop_status : "live",
  displayOrder: fields.dropOrder !== undefined ? cleanOrder(fields.dropOrder) : existing ? existing.display_order : null,
});

const adminCreateFromProduct = async (body, files, actor) => {
  const settings = readDropSettings(body || {});
  const name = cleanText("Name", body && body.name, 200, { required: true });
  const pool = await poolPromise;
  let displayOrder = settings.displayOrder;
  try {
    const [[count]] = await pool.execute(
      "SELECT COUNT(*) AS total, COALESCE(MAX(display_order), -1) AS top FROM featured_drops"
    );
    if (Number(count.total) >= MAX_DROPS) throw httpError(`You can keep at most ${MAX_DROPS} Featured Drops.`);
    if (displayOrder === null) displayOrder = Math.min(Number(count.top) + 1, MAX_ORDER);
  } catch (error) {
    if (notReady(error)) throw httpError(NOT_READY_MESSAGE, 503);
    throw error;
  }

  const id = randomUUID();
  await productService.createProduct(
    {
      ...body,
      id,
      slug: `${slugify(name)}-drop-${id.slice(0, 8)}`,
      name,
      category_slug: null,
      category_label: (body.category_label || "").trim() || "Featured Drop",
    },
    files,
    actor,
    { memberDrop: true }
  );
  try {
    await pool.execute(
      `INSERT INTO featured_drops (product_id, drop_title, status, display_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP())`,
      [id, settings.dropTitle, settings.status, displayOrder]
    );
  } catch (error) {
    await productService.deleteProduct(id).catch(() => {});
    throw error;
  }
  if (actor) {
    await audit.record({
      actor,
      action: "drop.create",
      resourceType: "product",
      resourceId: id,
      after: { dropTitle: settings.dropTitle, status: settings.status, displayOrder },
    });
  }
  return adminGet(id);
};

// After a full-form save of a drop: apply the drop settings it sent (title, status, order).
const adminUpdateSettings = async (id, fields, actor) => {
  if (!fields || (fields.dropStatus === undefined && fields.dropTitle === undefined && fields.dropOrder === undefined)) return;
  const pool = await poolPromise;
  const existing = await adminGetRow(pool, id);
  const next = readDropSettings(fields, existing);
  await pool.execute(
    `UPDATE featured_drops SET drop_title = ?, status = ?, display_order = ?, updated_at = UTC_TIMESTAMP() WHERE product_id = ?`,
    [next.dropTitle, next.status, next.displayOrder ?? existing.display_order, id]
  );
  if (actor) {
    await audit.record({
      actor,
      action: "drop.update",
      resourceType: "product",
      resourceId: id,
      before: { dropTitle: existing.drop_title, status: existing.drop_status, displayOrder: existing.display_order },
      after: next,
    });
  }
};

module.exports = {
  STATUSES,
  hasAccess,
  assertCanAddToCart,
  assertCanOrder,
  pruneCart,
  listForMember,
  getForMember,
  adminList,
  adminGet,
  adminCreate,
  adminCreateFromProduct,
  adminUpdateSettings,
  adminUpdate,
  adminSetStatus,
  adminReorder,
  adminDelete,
  // exported for tests
  _internal: { readFields, cleanVariants, slugify, LIVE_SQL },
};
