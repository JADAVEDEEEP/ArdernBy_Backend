// Creating / editing a product: rows keep their order, flags are read from form text, checks run
// before anything is written, and a failed photo upload changes nothing.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const root = path.join(__dirname, "..");
const stub = (file, exports) => {
  const id = require.resolve(path.join(root, file));
  require.cache[id] = { id, filename: id, loaded: true, exports };
};

let calls, uploadFails, deleted;
const run = async (sql, params = []) => {
  const t = sql.replace(/\s+/g, " ").trim().toLowerCase();
  calls.push({ t, params });
  if (t.startsWith("select id, is_member_drop")) return [[{ id: "p1", is_member_drop: 0 }]];
  if (t.startsWith("select image_url")) return [[{ image_url: "https://x/image/upload/v12/ardenby/products/old.jpg" }]];
  if (t.includes("from products where slug = ?")) return [[{ id: "p1", slug: "tee" }]];
  if (t.startsWith("select")) return [[]];
  return [{ affectedRows: 1 }];
};
const pool = { execute: run, query: run };
stub("config/sql.js", { poolPromise: Promise.resolve(pool) });
stub("services/storage.service.js", {
  uploadProductImages: async (files) => {
    if (uploadFails) throw new Error("upload failed");
    return files.map((f) => ({ url: `u/${f.originalname}` }));
  },
  deleteProductImage: async (id) => deleted.push(id),
});
const service = require(path.join(root, "services/product.service.js"));

test.beforeEach(() => { calls = []; uploadFails = false; deleted = []; });
const writes = () => calls.filter((c) => !c.t.startsWith("select"));
const find = (start) => calls.find((c) => c.t.startsWith(start));
const product = (over = {}) => ({
  id: "p1", slug: "tee", name: "Tee", price: "10", mrp: "20", best_price: "10",
  best_seller: "false", new_arrival: "true", trending: "false", limited_edition: "false",
  variants: JSON.stringify([
    { size: "S", color: "Red", inventory: 1 },
    { size: "M", color: "Red", inventory: 2 },
  ]),
  ...over,
});
const files = [{ originalname: "a" }, { originalname: "b" }];

test("create saves photos and sizes in order, and 'false' flags stay off", async () => {
  await service.createProduct(product(), files);
  assert.deepEqual(find("insert into products").params.slice(-5), [0, 1, 0, 0, 0]);
  const images = find("insert into product_images").params;
  assert.deepEqual([images[2], images[3], images[4], images[7], images[8], images[9]], ["u/a", 0, 1, "u/b", 1, 0]);
  const variants = find("insert into product_variants");
  assert.deepEqual([variants.params[2], variants.params[8]], ["S", "M"]);
  assert.match(variants.t, /interval 0 microsecond.*interval 1 microsecond/);
  assert.equal(calls.filter((c) => c.t.startsWith("insert ignore into inventory_movements")).length, 2);
});

test("a bad size row or a failed upload writes nothing (create and edit)", async () => {
  const bad = product({ variants: JSON.stringify([{ size: "S", color: "", inventory: 1 }]) });
  await assert.rejects(service.createProduct(bad));
  await assert.rejects(service.updateProduct("p1", bad));
  uploadFails = true;
  await assert.rejects(service.createProduct(product(), files), /upload failed/);
  await assert.rejects(service.updateProduct("p1", product(), files), /upload failed/);
  assert.equal(writes().length, 0);
  assert.deepEqual(deleted, []);
});

test("editing with new photos replaces the rows, then removes the old cloud photo", async () => {
  await service.updateProduct("p1", product(), files);
  const order = writes().map((c) => c.t);
  assert.ok(order.findIndex((t) => t.startsWith("delete from product_images")) < order.findIndex((t) => t.startsWith("insert into product_images")));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(deleted, ["ardenby/products/old"]);
});
