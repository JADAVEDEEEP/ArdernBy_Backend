// Re-points the 5 launch banners at the restyled artwork (thin + bold white heading, outline button).
// Dry-run by default; pass --apply to upload to Cloudinary and UPDATE editorial_banners.
// Old Cloudinary images are NOT deleted, and the old URLs are saved to scripts/banner-urls-before-restyle.json.
require("dotenv").config();
const fs = require("fs");
const path = require("path");
const cloudinary = require("../config/cloudinary");
const { poolPromise } = require("../config/sql");

const APPLY = process.argv.includes("--apply");
const DIR = path.resolve(__dirname, "../../ArdenBy/public/images/banners");
const SLUGS = {
  "NEW COLLECTION": "new-collection",
  "EXCLUSIVE OFFERS": "exclusive-offers",
  "BEST SELLERS": "best-sellers",
  "LIMITED TIME SALE": "limited-time-sale",
  "PREMIUM STREETWEAR": "premium-streetwear",
};

const upload = (file) =>
  new Promise((resolve, reject) => {
    cloudinary.uploader
      .upload_stream(
        { folder: "ardenby/banners", resource_type: "image", transformation: [{ width: 2400, height: 2400, crop: "limit", quality: "auto", fetch_format: "auto" }] },
        (e, r) => (e ? reject(e) : resolve(r))
      )
      .end(fs.readFileSync(file));
  });

(async () => {
  const pool = await poolPromise;
  const [rows] = await pool.execute("SELECT id, name, image_url, mobile_image_url FROM editorial_banners WHERE name IN (?,?,?,?,?)", Object.keys(SLUGS));
  console.log(APPLY ? "APPLY mode" : "DRY RUN (no changes)");
  const backup = [];
  for (const r of rows) {
    const slug = SLUGS[r.name];
    const d = path.join(DIR, `${slug}-desktop.jpg`), m = path.join(DIR, `${slug}-mobile.jpg`);
    if (!fs.existsSync(d) || !fs.existsSync(m)) { console.log("MISSING files for", r.name); continue; }
    console.log(r.name, "->", slug, `(${fs.statSync(d).size}B / ${fs.statSync(m).size}B)`);
    if (!APPLY) continue;
    backup.push({ id: r.id, name: r.name, image_url: r.image_url, mobile_image_url: r.mobile_image_url });
    const [du, mu] = [await upload(d), await upload(m)];
    await pool.execute("UPDATE editorial_banners SET image_url = ?, mobile_image_url = ? WHERE id = ?", [du.secure_url, mu.secure_url, r.id]);
    console.log("  updated", r.id);
  }
  if (APPLY && backup.length) fs.writeFileSync(path.join(__dirname, `banner-urls-before-restyle-${Date.now()}.json`), JSON.stringify(backup, null, 2));
  process.exit(0);
})().catch((e) => { console.error(e.message); process.exit(1); });
