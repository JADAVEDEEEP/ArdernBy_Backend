// Replaces the photos of EXISTING products with the ones in ../KOVENIK-IMAGES
// ("NN Product Name/kovenik-product-name-{front,back,side,detail}.png").
//
//   node scripts/import-kovenik-images.js           -> dry run, writes nothing
//   node scripts/import-kovenik-images.js --apply   -> backup, upload to Cloudinary, swap product_images rows
//
// Only product_images rows change; the products table is never written and no old Cloudinary file is deleted.
// Safe to re-run: fixed public_ids + overwrite:false, and products that already have these photos are skipped.
require("dotenv").config({ quiet: true });
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { backupCatalogue, connect } = require("./backup-catalogue");
const cloudinary = require("../config/cloudinary");

const APPLY = process.argv.includes("--apply");
const ROOT = path.join(__dirname, "..", "..", "KOVENIK-IMAGES");
const VIEWS = ["front", "back", "side", "detail"]; // = sort_order 0..3
const norm = (s) => String(s).toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

function readFolder(dir) {
  const name = dir.replace(/^\d+\s+/, "");
  const key = norm(name);
  const files = VIEWS.map((view) => {
    const file = path.join(ROOT, dir, `kovenik-${key}-${view}.png`);
    if (!fs.existsSync(file)) throw new Error(`missing ${view} image`);
    const data = fs.readFileSync(file);
    const width = data.readUInt32BE(16);
    const height = data.readUInt32BE(20);
    if (width * 3 !== height * 2) throw new Error(`${view} image is not 2:3 (${width}x${height})`);
    return { file, width, height, publicId: `kovenik-${key}-${view}`, md5: crypto.createHash("md5").update(data).digest("hex") };
  });
  return { dir, name, key, files };
}

async function upload(f) {
  const r = await cloudinary.uploader.upload(f.file, {
    folder: "ardenby/products", public_id: f.publicId, overwrite: false, unique_filename: false, resource_type: "image",
  });
  if (r.etag !== f.md5 || r.width !== f.width || r.height !== f.height) throw new Error(`${f.publicId}: stored file differs from the original`);
  f.url = r.secure_url;
  f.reused = Boolean(r.existing);
}

async function main() {
  const conn = await connect();
  const skipped = [];
  const todo = [];
  try {
    const [products] = await conn.query("SELECT id, slug, name FROM products");
    const [images] = await conn.query("SELECT * FROM product_images");
    for (const dir of fs.readdirSync(ROOT).filter((d) => fs.statSync(path.join(ROOT, d)).isDirectory()).sort()) {
      try {
        const item = readFolder(dir);
        const hits = products.filter((p) => norm(p.name) === item.key || p.slug === item.key);
        if (hits.length !== 1) throw new Error(hits.length ? `ambiguous: ${hits.length} products match` : "no matching product");
        item.product = hits[0];
        const now = images.filter((i) => i.product_id === hits[0].id).sort((a, b) => a.sort_order - b.sort_order);
        if (now.length === 4 && now.every((i, n) => i.image_url.includes(`/ardenby/products/${item.files[n].publicId}.`))) throw new Error("already migrated");
        item.old = now.length;
        todo.push(item);
      } catch (e) {
        skipped.push(`${dir}: ${e.message}`);
      }
    }
    console.log(`${APPLY ? "APPLY" : "DRY RUN"}: ${todo.length} products, ${todo.length * 4} images, ${skipped.length} skipped`);
    todo.forEach((t) => console.log(`  ${t.dir} -> ${t.product.id} /product/${t.product.slug} (${t.old} image now)`));
    skipped.forEach((s) => console.log("  SKIP", s));
    if (!APPLY || !todo.length) return;

    console.log("Backup:", await backupCatalogue(conn));

    const queue = todo.flatMap((t) => t.files);
    await Promise.all(Array.from({ length: 5 }, async () => {
      for (let f; (f = queue.shift()); ) {
        try { await upload(f); } catch (e) { f.error = e.message || String(e); console.log("  UPLOAD FAILED", f.publicId, f.error); }
      }
    }));
    const all = todo.flatMap((t) => t.files);
    console.log(`Uploaded ${all.filter((f) => f.url && !f.reused).length}, reused ${all.filter((f) => f.reused).length}, failed ${all.filter((f) => f.error).length}`);

    for (const t of todo) {
      if (t.files.some((f) => !f.url)) { console.log("  NOT UPDATED (upload failed):", t.name); process.exitCode = 1; continue; }
      await conn.beginTransaction();
      try {
        await conn.query("SELECT id FROM products WHERE id = ? FOR UPDATE", [t.product.id]);
        await conn.query("DELETE FROM product_images WHERE product_id = ?", [t.product.id]);
        for (let i = 0; i < 4; i++) {
          await conn.query(
            "INSERT INTO product_images (id, product_id, image_url, sort_order, is_primary, created_at) VALUES (?, ?, ?, ?, ?, UTC_TIMESTAMP())",
            [crypto.randomUUID(), t.product.id, t.files[i].url, i, i === 0 ? 1 : 0]
          );
        }
        await conn.commit();
        console.log("  UPDATED", t.name);
      } catch (e) {
        await conn.rollback();
        process.exitCode = 1;
        console.log("  ROLLED BACK", t.name, e.message);
      }
    }
  } finally {
    await conn.end();
  }
}

main().catch((e) => { console.error(e.message); process.exit(1); });
