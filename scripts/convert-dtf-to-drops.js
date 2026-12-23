// Turns the 10 DTF Print Club tees (tag dtf-print, never ordered) into live members-only Featured Drops,
// matching how drop.service.js stores a drop. Dry run by default; --apply to write.
require("dotenv").config({ quiet: true });
const { poolPromise } = require("../config/sql");
const { _internal: { slugify } } = require("../services/drop.service");
(async () => {
  const apply = process.argv.includes("--apply");
  const db = await poolPromise;
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.query(
      "SELECT id, name FROM products WHERE is_member_drop = 0 AND id <> 'ard-nijyfhu0' AND FIND_IN_SET('dtf-print', REPLACE(tags, ', ', ',')) ORDER BY created_at, id FOR UPDATE");
    for (const t of ["order_items", "cart_items", "wishlist_items"]) {
      if (!rows.length) break;
      const [[{ n }]] = await conn.query(`SELECT COUNT(*) n FROM ${t} WHERE product_id IN (?)`, [rows.map((r) => r.id)]);
      if (n) throw new Error(`${t} references these products; stopping.`);
    }
    const [[{ m }]] = await conn.query("SELECT COALESCE(MAX(display_order), -1) m FROM featured_drops");
    for (const [i, r] of rows.entries()) {
      const slug = `${slugify(r.name)}-drop-${r.id.replace(/^ard-/, "")}`;
      console.log(`${r.name} -> ${slug} (order ${m + 1 + i})`);
      await conn.query(
        `UPDATE products SET slug = ?, category_slug = NULL, category_label = 'Featured Drop', tags = 'featured-drop',
           is_member_drop = 1, new_arrival = 0, updated_at = UTC_TIMESTAMP() WHERE id = ?`, [slug, r.id]);
      await conn.query(
        `INSERT INTO featured_drops (product_id, drop_title, status, display_order, created_at, updated_at)
         VALUES (?, 'Featured Drop', 'live', ?, UTC_TIMESTAMP(), UTC_TIMESTAMP())`, [r.id, m + 1 + i]);
    }
    if (apply) { await conn.commit(); console.log(`Committed ${rows.length}.`); }
    else { await conn.rollback(); console.log(`Dry run: ${rows.length}. Add --apply.`); }
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
