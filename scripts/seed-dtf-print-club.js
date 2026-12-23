/**
 * Adds the 10 KOVENIK DTF graphic oversized tees to Print Club -> Oversized T-Shirts -> DTF Print.
 * Inserts only (products, product_variants, product_images); no schema change.
 * Category: category_slug 'the-print-club'; "Oversized T-Shirts" = tag token 'oversize-round-neck';
 * "DTF Print" = tag token 'dtf-print'.
 * Duplicate-safe: a product whose slug exists, or whose name already carries the dtf-print tag, is skipped.
 *
 * Usage: node scripts/seed-dtf-print-club.js <imagesDir>            (dry run)
 *        node scripts/seed-dtf-print-club.js <imagesDir> --apply    (upload + insert)
 * <imagesDir> holds 01.png .. 10.png (RGBA, transparent background), same order as PRODUCTS.
 */
require("dotenv").config({ quiet: true });
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { poolPromise } = require("../config/sql");
const cloudinary = require("../config/cloudinary");

const PRODUCTS = [
  ["Dragon Guardian", "Washed Black", "DRGN", "A crimson-and-bone dragon coils through clouds under a full moon. Large front DTF graphic on a washed black oversized tee."],
  ["Crimson Oni", "Charcoal Grey", "ONI", "A red oni mask with ivory horns, cherry blossoms and drifting smoke. Large front DTF graphic on a charcoal grey oversized tee."],
  ["Celestial Wolf", "Bone White", "WOLF", "A wolf howling at a crescent moon over pine and peaks, framed by a star compass. Large front DTF graphic on a bone white oversized tee."],
  ["Neon Venom", "Jet Black", "VENM", "A chrome-and-neon-green cobra wrapped in barbed metal. Large front DTF graphic on a jet black oversized tee."],
  ["Concrete Rebel", "Ash Grey", "CRBL", "Brutalist block, cracked concrete and a red lightning strike under bold Concrete Rebel type. Large front DTF graphic on an ash grey oversized tee."],
  ["Phantom Raven", "Washed Black", "RAVN", "A silver raven with spread wings inside a thorned halo, touched with violet lightning. Large front DTF graphic on a washed black oversized tee."],
  ["Solar Tiger", "Off-White", "TIGR", "A roaring tiger before a burnt-orange sun with waves and blossom branches. Large front DTF graphic on an off-white oversized tee."],
  ["Astral Racer", "Deep Burgundy", "ASTR", "Racing type orbiting a wireframe globe with checkered flags and star flares. Large front DTF graphic on a deep burgundy oversized tee."],
  ["Thorn Crown", "Black", "THRN", "Lilies rising through a gilded crown of thorns, cut with crimson accents. Large front DTF graphic on a black oversized tee."],
  ["Chaos Theory", "Stone Grey", "CHAO", "A photoreal eye fractured by cobalt brush strokes and geometric lines. Large front DTF graphic on a stone grey oversized tee."],
];
const SIZES = ["S", "M", "L", "XL", "XXL"];
const PER_SIZE = 10;
const PRICE = 1099;

const slugify = (s) => s.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const colorCode = (c) => c.split(/[\s-]+/).map((w) => w.slice(0, 2)).join("").toUpperCase();
const newId = () => "ard-" + crypto.randomBytes(6).toString("base64url").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8).padEnd(8, "0");

(async () => {
  const [dir, flag] = process.argv.slice(2);
  const apply = flag === "--apply";
  if (!dir) throw new Error("Pass the images folder.");
  const db = await poolPromise;

  const plan = [];
  for (const [i, [base, color, code, blurb]] of PRODUCTS.entries()) {
    const name = `${base} Oversized T-Shirt`;
    const slug = `${slugify(base)}-oversized-t-shirt-dtf-${slugify(color)}`;
    const file = path.join(dir, `${String(i + 1).padStart(2, "0")}.png`);
    if (!fs.existsSync(file)) throw new Error(`Missing ${file}`);
    const [dupe] = await db.query(
      "SELECT id, slug FROM products WHERE slug = ? OR (name = ? AND FIND_IN_SET('dtf-print', REPLACE(tags, ', ', ',')))",
      [slug, name]
    );
    if (dupe.length) { console.log(`SKIP  ${name} (exists: ${dupe[0].slug})`); continue; }
    const skus = SIZES.map((s) => `KVK-DTF-${code}-${colorCode(color)}-${s}`);
    const [skuHit] = await db.query("SELECT sku FROM product_variants WHERE sku IN (?)", [skus]);
    if (skuHit.length) throw new Error(`SKU clash: ${skuHit.map((r) => r.sku).join(", ")}`);
    plan.push({ name, slug, color, blurb, file, skus, base });
    console.log(`ADD   ${name} | ${slug} | ${skus[0]}..${SIZES.at(-1)}`);
  }
  if (!apply) { console.log(`\nDry run: ${plan.length} to insert. Add --apply to write.`); process.exit(0); }

  const inserted = [];
  for (const p of plan) {
    const up = await cloudinary.uploader.upload(p.file, {
      folder: "ardenby/products", public_id: `dtf-${p.slug}`, format: "png", overwrite: false, resource_type: "image",
    });
    const id = newId();
    const tags = ["the print club", "dtf print", "graphic tee", "t-shirt", "oversized", "streetwear",
      p.color.toLowerCase(), "top-wear", "oversize-round-neck", "dtf-print", "the-print-club"].join(", ");
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query(
        `INSERT INTO products (id, slug, name, category_slug, category_label, fit, fabric, coverage, price, mrp, best_price,
          description, fabric_details, wash_care, tags, new_arrival, inventory)
         VALUES (?, ?, ?, 'the-print-club', 'The Print Club', 'Oversized', '100% Cotton', 'Front', ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
        [id, p.slug, p.name, PRICE, PRICE, PRICE, p.blurb,
          "240 GSM | 100% Cotton | DTF Print | Pre-Shrunk",
          "Machine wash cold, inside out. Do not bleach. Line dry. Iron on low heat, never directly on the print.",
          tags, PER_SIZE * SIZES.length]
      );
      for (const [k, size] of SIZES.entries()) {
        await conn.query(
          "INSERT INTO product_variants (id, product_id, size, color, inventory, sku) VALUES (UUID(), ?, ?, ?, ?, ?)",
          [id, size, p.color, PER_SIZE, p.skus[k]]
        );
      }
      await conn.query(
        "INSERT INTO product_images (id, product_id, image_url, sort_order, is_primary) VALUES (UUID(), ?, ?, 0, 1)",
        [id, up.secure_url]
      );
      await conn.commit();
      inserted.push(id);
      console.log(`OK    ${p.name} -> ${id} ${up.secure_url}`);
    } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
  }
  console.log(`\nInserted ${inserted.length}. Rollback: DELETE FROM products WHERE id IN ('${inserted.join("','")}');`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
