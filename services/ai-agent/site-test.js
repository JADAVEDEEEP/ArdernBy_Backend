// Full read-only health run of the live shop, plus an optional bag test with a dedicated test
// customer. It never places an order or a payment and never changes a product.
//
// Every check ends as pass / fail / skipped. "skipped" always says why, so a report can never
// claim something was tested when it was not.

const SLOW_MS = 4000;
const PAGES = [
  "/", "/shop", "/drops", "/cart", "/checkout", "/wishlist", "/membership", "/search",
  "/contact", "/faqs", "/shipping", "/returns", "/size-guide", "/about", "/privacy", "/terms",
];

const enc = encodeURIComponent;
const list = (value) => (Array.isArray(value) ? value : []);

const runSiteTest = async ({ apiUrl, siteUrl, testUser = null, signToken = null, fetchImpl = fetch, onCheck = () => {}, sampleSize = 8 }) => {
  const api = String(apiUrl).replace(/\/+$/, "");
  const site = siteUrl ? String(siteUrl).replace(/\/+$/, "") : "";
  const checks = [];

  const add = (area, name, status, detail = "") => {
    const check = { area, name, status, detail };
    checks.push(check);
    onCheck(check);
  };

  // Runs one check. The function returns a detail string, or throws to fail.
  const check = async (area, name, fn) => {
    try {
      add(area, name, "pass", (await fn()) || "");
      return true;
    } catch (error) {
      const timedOut = error?.name === "TimeoutError";
      add(area, name, "fail", timedOut ? "No answer in time" : String(error?.message || error).slice(0, 300));
      return false;
    }
  };
  const need = (ok, message) => {
    if (!ok) throw new Error(message);
  };

  const get = async (url, options = {}) => {
    const started = Date.now();
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(options.timeout || 30_000), ...options });
    return { response, ms: Date.now() - started };
  };
  const json = async (path, options = {}) => {
    const { response, ms } = await get(`${api}${path}`, options);
    const data = await response.json().catch(() => null);
    return { status: response.status, data, ms };
  };

  // ---- server ----------------------------------------------------------------
  await check("Server", "API is awake", async () => {
    const { status, ms } = await json("/api/health", { timeout: 90_000 });
    need(status === 200, `HTTP ${status}`);
    return `${ms} ms`;
  });

  // ---- catalogue ---------------------------------------------------------------
  let products = [];
  await check("Products", "Product list loads", async () => {
    const { status, data, ms } = await json("/api/products?limit=100");
    need(status === 200, `HTTP ${status}`);
    products = list(data?.products);
    need(products.length > 0, "The shop has no products");
    return `${products.length} products, ${ms} ms`;
  });

  const productCheck = (name, test) =>
    products.length
      ? check("Products", name, async () => {
          const bad = products.filter(test).map((p) => p.name || p.slug);
          need(bad.length === 0, `${bad.length}: ${bad.slice(0, 5).join(", ")}`);
        })
      : Promise.resolve(add("Products", name, "skipped", "Product list did not load"));

  await productCheck("Every product has a price above 0", (p) => !(Number(p.price) > 0));
  await productCheck("No price is higher than its MRP", (p) => Number(p.mrp) > 0 && Number(p.price) > Number(p.mrp));
  await productCheck("Every product has a photo", (p) => list(p.images).length === 0);
  await productCheck("Every product has sizes", (p) => list(p.variants).length === 0);

  const sample = products.slice(0, sampleSize);
  for (const product of sample) {
    await check("Products", `Opens: ${product.name}`, async () => {
      const { status } = await json(`/api/products/${enc(product.slug)}`);
      need(status === 200, `Product API answered HTTP ${status}`);
      const image = list(product.images)[0]?.image_url;
      if (image && /^https:\/\//.test(image)) {
        const { response } = await get(image, { method: "HEAD" });
        need(response.ok, `Photo does not load (HTTP ${response.status})`);
      }
      if (site) {
        const { response, ms } = await get(`${site}/product/${enc(product.slug)}`);
        need(response.ok, `Page answered HTTP ${response.status}`);
        return `${ms} ms`;
      }
      return "API only";
    });
  }

  await check("Products", "Categories load", async () => {
    const { status, data } = await json("/api/categories");
    need(status === 200, `HTTP ${status}`);
    need(list(data?.categories).length > 0, "No categories");
    return `${data.categories.length} categories`;
  });
  await check("Home", "Banners load and their photos open", async () => {
    const { status, data } = await json("/api/banners");
    need(status === 200, `HTTP ${status}`);
    const urls = list(data?.banners)
      .map((b) => b.imageUrl || b.image_url || b.desktopImage || b.image)
      .filter((u) => /^https:\/\//.test(u || ""));
    for (const url of urls) {
      const { response } = await get(url, { method: "HEAD" });
      need(response.ok, `Banner photo HTTP ${response.status}`);
    }
    return `${list(data?.banners).length} banners, ${urls.length} photos opened`;
  });
  await check("Home", "Featured Drops load", async () => {
    const { status } = await json("/api/drops");
    need(status === 200, `HTTP ${status}`);
  });
  await check("Home", "Membership plans load", async () => {
    const { status } = await json("/api/membership/plans");
    need(status === 200, `HTTP ${status}`);
  });

  // ---- storefront pages -------------------------------------------------------------
  if (site) {
    for (const page of PAGES) {
      await check("Pages", page, async () => {
        const { response, ms } = await get(`${site}${page}`, { timeout: 45_000 });
        need(response.ok, `HTTP ${response.status}`);
        const html = await response.text();
        need(!/Application error: a (client|server)-side exception/i.test(html), "The page shows an application error");
        need(ms < SLOW_MS, `Too slow: ${ms} ms`);
        return `${ms} ms`;
      });
    }
  } else {
    add("Pages", "Storefront pages", "skipped", "SITE_URL is not set on the server");
  }

  // ---- protection ----------------------------------------------------------------------
  for (const path of ["/api/orders/admin/all", "/api/admin/analytics", "/api/superadmin/users", "/api/cart", "/api/coupons"]) {
    await check("Security", `Locked without login: ${path}`, async () => {
      const { status } = await json(path);
      need(status === 401 || status === 403, `Answered HTTP ${status} without a login`);
    });
  }
  if (site) {
    await check("Security", "Admin page is hidden from visitors", async () => {
      const { response } = await get(`${site}/admin`, { redirect: "manual" });
      need(response.status === 404, `HTTP ${response.status}, expected 404`);
    });
  }

  // ---- bag, as a real (test) customer -----------------------------------------------------
  const BAG = "Add to bag, change quantity, remove";
  const target = products
    .flatMap((p) => list(p.variants).map((v) => ({ p, v })))
    .find(({ v }) => Number(v.inventory) >= 2);

  if (!testUser || !signToken) {
    add("Bag", BAG, "skipped", "AGENT_TEST_USER_ID is not set to a test customer");
  } else if (!target) {
    add("Bag", BAG, "skipped", "No product has 2 or more in stock");
  } else {
    const headers = { authorization: `Bearer ${signToken(testUser)}`, "content-type": "application/json" };
    const cart = (path, method = "GET", body) =>
      json(`/api/cart${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const line = (data) => list(data?.items).find((i) => i.variant_id === target.v.id);

    let itemId = null;
    await check("Bag", BAG, async () => {
      const before = await cart("");
      need(before.status === 200, `Bag did not open (HTTP ${before.status})`);
      need(!line(before.data), "The test customer's bag already holds the test item: empty it first");

      const added = await cart("/items", "POST", { product_id: target.p.id, variant_id: target.v.id, quantity: 1 });
      need(added.status < 300, `Add to bag failed: ${added.data?.message || added.status}`);
      const one = line((await cart("")).data);
      need(one, "The item is not in the bag after adding it");
      itemId = one.id;
      need(Number(one.price_snapshot) === Number(target.p.price), `Bag price ${one.price_snapshot} but shop price ${target.p.price}`);

      const changed = await cart(`/items/${enc(itemId)}`, "PUT", { quantity: 2 });
      need(changed.status < 300, `Quantity change failed: ${changed.data?.message || changed.status}`);
      need(Number(line((await cart("")).data)?.quantity) === 2, "Quantity did not change to 2");

      const removed = await cart(`/items/${enc(itemId)}`, "DELETE");
      need(removed.status < 300, `Remove failed: ${removed.data?.message || removed.status}`);
      need(!line((await cart("")).data), "The item is still in the bag after removing it");
      itemId = null;
      return target.p.name;
    });
    // A failure half way must not leave the item behind.
    if (itemId) await cart(`/items/${enc(itemId)}`, "DELETE").catch(() => {});
  }

  add("Checkout", "Placing an order and paying", "skipped", "Never done on the live shop. Use Razorpay test mode on a test copy.");

  const count = (status) => checks.filter((c) => c.status === status).length;
  return { passed: count("pass"), failed: count("fail"), skipped: count("skipped"), checks };
};

// The bag test signs in as ONE account named in the environment, and only if it is a customer.
const loadTestUser = async (pool, id = process.env.AGENT_TEST_USER_ID) => {
  if (!id) return null;
  const [rows] = await pool.execute("SELECT id, email, role, is_active FROM profiles WHERE id = ? LIMIT 1", [String(id)]);
  const user = rows[0];
  return user && user.role === "customer" && Number(user.is_active) === 1 ? user : null;
};
const signTestToken = (user) =>
  require("jsonwebtoken").sign({ id: user.id, email: user.email, role: user.role }, require("../../config/jwt").getJwtSecret(), {
    expiresIn: "5m",
    algorithm: "HS256",
  });

module.exports = { runSiteTest, loadTestUser, signTestToken, PAGES };
