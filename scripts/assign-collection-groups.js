// Gives the empty storefront groups some existing products, WITHOUT touching anything else.
//   - Apex Edition / Epic Thread / The Print Club: adds the group slug as one extra token in `tags`
//     (the shop and homepage match a category against category_slug OR a tag token), so each product keeps
//     its own category_slug.
//   - Best Sellers: sets best_seller = 1.
// No product is added or deleted; names, prices, images, stock and category_slug are never written.
// Plus Size is deliberately NOT assigned (it depends on sizes; no product carries 3XL or above).
// Idempotent. Dry run by default; --apply takes a backup first and runs in one transaction.
//   node scripts/assign-collection-groups.js [--apply]
require("dotenv").config();
const { backupCatalogue, connect } = require("./backup-catalogue");

const APPLY = process.argv.includes("--apply");

const GROUPS = {
  "apex-edition": ["ard-kvk-101", "ard-kvk-102", "ard-kvk-103", "ard-kvk-104", "ard-kvk-105"],
  "epic-thread": ["ard-kvk-106", "ard-kvk-107", "ard-kvk-108", "ard-kvk-109", "ard-kvk-110"],
  "the-print-club": ["ard-kvk-polo-101", "ard-kvk-polo-102", "ard-kvk-polo-103", "ard-kvk-polo-104", "ard-kvk-polo-105"],
};
const BEST_SELLERS = ["ard-kvk-101", "ard-kvk-104", "ard-kvk-polo-103", "ard-kvk-vip-101", "ard-kvk-tt-102"];

(async () => {
  const conn = await connect();
  console.log(`Target: ${process.env.DB_HOST} / ${process.env.DB_NAME} (${APPLY ? "APPLY" : "dry run"})`);
  const ids = [...new Set([...Object.values(GROUPS).flat(), ...BEST_SELLERS])];
  const [rows] = await conn.query("SELECT id, tags, best_seller FROM products WHERE id IN (?)", [ids]);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const missing = ids.filter((i) => !byId.has(i));
  if (missing.length) throw new Error(`products not found: ${missing.join(", ")}`);

  const tagUpdates = new Map();
  for (const [slug, list] of Object.entries(GROUPS)) {
    for (const id of list) {
      const cur = tagUpdates.get(id) ?? String(byId.get(id).tags || "").split(",").map((t) => t.trim()).filter(Boolean);
      if (!cur.includes(slug)) cur.push(slug);
      tagUpdates.set(id, cur);
    }
  }
  const bestUpdates = BEST_SELLERS.filter((id) => !Number(byId.get(id).best_seller));
  const changed = [...tagUpdates].filter(([id, t]) => t.join(", ") !== String(byId.get(id).tags || "").split(",").map((x) => x.trim()).filter(Boolean).join(", "));
  console.log(`tag updates: ${changed.length}; best_seller updates: ${bestUpdates.length}`);
  changed.forEach(([id, t]) => console.log("  ", id, "->", t.join(", ")));
  bestUpdates.forEach((id) => console.log("   best_seller=1:", id));
  if (!APPLY) { console.log("Dry run only."); await conn.end(); return; }

  console.log("Backup:", await backupCatalogue(conn));
  await conn.beginTransaction();
  try {
    for (const [id, t] of changed) await conn.query("UPDATE products SET tags = ? WHERE id = ?", [t.join(", "), id]);
    for (const id of bestUpdates) await conn.query("UPDATE products SET best_seller = 1 WHERE id = ?", [id]);
    await conn.commit();
    console.log("Committed.");
  } catch (e) {
    await conn.rollback();
    console.log("Rolled back:", e.message);
    process.exitCode = 1;
  } finally { await conn.end(); }
})().catch((e) => { console.error(e.message); process.exit(1); });
