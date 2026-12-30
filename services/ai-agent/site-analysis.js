// "Puri website ka analysis karo": looks at the owner's own shop and API, read only.
//
// It sends ordinary single requests (GET / HEAD, and one broken message to the contact form address that
// is refused before it is read), a few at a time. No attack traffic, no password guessing, no load test.
// Admin data is read through the existing admin API with the signed-in admin's session. This file only
// says how each check went; analysis-score.js turns that into scores and sentences.

const { buildReport } = require("./analysis-score");
const { listRoutes, unlockedAdminRoutes, withoutLimit } = require("./route-guard");
const { withoutContacts } = require("./cards");
const authSession = require("../auth-session.service");

const PAGE_MS = 2500;
const API_MS = 1000;
const HOME_BYTES = 3 * 1024 * 1024;
const IMAGE_BYTES = 500 * 1024;
const AUDIT_DAYS = 14;
const MAX_IMAGES = 60;
const MAX_LINKS = 20;
const REPOS = "JADAVEDEEEP/ArdernBy_Backend,JADAVEDEEEP/ARDENBY";
const STRANGER = "https://not-this-shop.example";

const list = (v) => (Array.isArray(v) ? v : []);
const enc = encodeURIComponent;
const pass = (detail = "") => ({ status: "pass", detail });
const fail = (detail = "", extra = {}) => ({ status: "fail", detail, ...extra });
const skip = (detail) => ({ status: "unchecked", detail });
const names = (rows, max = 5) => `${rows.slice(0, max).join(", ")}${rows.length > max ? ` and ${rows.length - max} more` : ""}`;
const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

// A few requests at a time, so that the check itself never slows the shop down.
const each = async (items, work, atOnce = 4) => {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(atOnce, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await work(items[i], i);
    }
  }));
  return out;
};

const SECRETS = ["JWT_SECRET", "DB_PASSWORD", "RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET", "RAZORPAY_WEBHOOK_SECRET", "CLOUDINARY_API_SECRET", "BREVO_SMTP_KEY", "CORS_ORIGINS", "SITE_URL"];
const has = (env, name) => Boolean(String(env[name] || "").trim());

const runAnalysis = async ({ api, apiUrl, siteUrl, fetchImpl = fetch, env = process.env, customerToken = null, onCheck = () => {} }) => {
  const base = String(apiUrl || "").replace(/\/+$/, "");
  const site = String(siteUrl || "").replace(/\/+$/, "");
  const results = {};
  const set = (id, result) => {
    results[id] = result;
    onCheck(id, result);
  };
  // A check that breaks is "not checked": never a pass, and never an internal message on the page.
  const check = async (ids, work) => {
    try {
      const found = await work();
      if (typeof ids === "string") set(ids, found);
      else for (const id of ids) set(id, found[id] || skip("The check gave no answer"));
    } catch {
      for (const id of [].concat(ids)) if (!results[id]) set(id, skip("The check could not finish"));
    }
  };

  // null when there was no answer at all.
  const ask = async (url, options = {}) => {
    const started = Date.now();
    try {
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(20_000), ...options });
      const body = options.method === "HEAD" || options.noBody ? "" : await response.text();
      if (options.noBody) await response.body?.cancel?.();
      return { status: response.status, ok: response.ok, headers: response.headers, body, ms: Date.now() - started };
    } catch {
      return null;
    }
  };
  const said = (r) => (r ? `HTTP ${r.status}` : "no answer");
  const read = async (work) => {
    try {
      return await work();
    } catch {
      return null;
    }
  };

  // ---- what the shop holds ------------------------------------------------------------------------
  const allProducts = async () => {
    const out = [];
    for (let page = 1; page <= 20; page += 1) {
      const data = await api.get(`/api/products?limit=100&page=${page}`);
      out.push(...list(data.products));
      if (page >= Number(data.totalPages || 1)) break;
    }
    return out;
  };
  const allReturns = async () => {
    const out = [];
    for (let page = 1; page <= 20; page += 1) {
      const data = await api.get(`/api/admin/returns?limit=50&page=${page}`);
      out.push(...list(data.returns));
      if (page >= Number(data.pagination?.totalPages || 1)) break;
    }
    return out;
  };
  const allStaff = async () => (await Promise.all(["admin", "superadmin"].map((role) => api.get(`/api/superadmin/users?limit=50&role=${role}`)))).flatMap((d) => list(d.users));
  const [products, categories, coupons, orders, returns, banners, settings, staff] = await Promise.all([
    read(allProducts), read(async () => list((await api.get("/api/categories")).categories)), read(async () => list((await api.get("/api/coupons")).coupons)),
    read(async () => list((await api.get("/api/orders/admin/all")).orders)), read(allReturns), read(async () => list((await api.get("/api/admin/banners")).banners)),
    read(async () => (await api.get("/api/admin/settings")).data?.settings || {}), read(allStaff),
  ]);
  const nameOf = (p) => withoutContacts(p.name || p.slug).slice(0, 60);
  const NO_LIST = "The list could not be read";

  // ---- the home page: is it the shop at all? ----------------------------------------------------------
  const home = site ? await ask(`${site}/`) : null;
  const isShop = Boolean(home?.ok && home.body.includes("/_next/"));
  const parked = !site ? "SITE_URL is not set on the server" : !home ? "The site did not answer" : !home.ok ? `The home page answered HTTP ${home.status}` : isShop ? "" : "SITE_URL opens a page that is not the shop yet";

  // ---- security ----------------------------------------------------------------------------------------------
  const health = base ? await ask(`${base}/api/health`, { headers: { origin: STRANGER } }) : null;
  const live = [["API", health], ["Site", isShop ? home : null]].filter(([, r]) => r);
  const onlyApi = isShop ? "" : ` Only the API was looked at: ${parked}.`;

  await check("https", async () => {
    const open = [];
    const looked = [];
    for (const [label, url] of [["API", base], ["Site", site]]) {
      if (!url || /\/\/(localhost|127\.0\.0\.1)/.test(url)) continue;
      const r = await ask(url.replace(/^https?:/, "http:") + (label === "API" ? "/api/health" : "/"), { redirect: "manual", noBody: true });
      if (!r) continue;
      looked.push(label);
      if (!(r.status >= 300 && r.status < 400 && /^https:/.test(r.headers.get("location") || ""))) open.push(label);
    }
    return !looked.length ? skip("No public address answered") : open.length ? fail(`Opens over plain HTTP: ${open.join(" and ")}`) : pass(looked.join(" and "));
  });
  const HEADERS = ["strict-transport-security", "x-content-type-options", "x-frame-options", "referrer-policy"];
  await check(["headers", "csp"], () => {
    if (!live.length) return { headers: skip("Nothing answered"), csp: skip("Nothing answered") };
    const missing = live.flatMap(([label, r]) => HEADERS.filter((h) => !r.headers.get(h)).map((h) => `${label}: ${h}`));
    const noCsp = live.filter(([, r]) => !r.headers.get("content-security-policy")).map(([label]) => label);
    return {
      headers: missing.length ? fail(names(missing, 4), { value: 1 - missing.length / (HEADERS.length * live.length) }) : pass(onlyApi.trim()),
      csp: noCsp.length ? fail(`Missing on: ${noCsp.join(" and ")}`, { value: 1 - noCsp.length / live.length }) : pass(onlyApi.trim()),
    };
  });
  await check("cookies", () => {
    // The real code that sets the login cookies, with a stand-in for the browser.
    const jar = [];
    authSession.setCookies({ cookie: (name, _value, options) => jar.push({ name, ...options }) }, { access: "x", refresh: "x", csrf: "x", accessMaxAgeMs: 1, refreshMaxAgeMs: 1 }, env);
    const weak = [];
    if (jar.some((c) => !c.secure)) weak.push("Secure");
    if (jar.some((c) => !c.httpOnly && c.name !== authSession.COOKIE_CSRF)) weak.push("HttpOnly");
    if (jar.some((c) => c.sameSite === "none")) weak.push("SameSite");
    return weak.length ? fail(`Missing: ${weak.join(", ")}`) : pass();
  });
  await check("cors", () => {
    if (!health) return skip("The API did not answer");
    const allowed = health.headers.get("access-control-allow-origin");
    return allowed === "*" || allowed === STRANGER ? fail("An unknown website was let in") : pass();
  });

  const routes = listRoutes();
  const adminGets = [...new Set(routes.filter((r) => r.admin && r.method === "GET" && !/[:*{]/.test(r.path)).map((r) => r.path))];
  const opened = async (headers) => {
    const answers = await each(adminGets, async (path) => ({ path, r: await ask(`${base}${path}`, { headers, noBody: true }) }));
    return { open: answers.filter((a) => a.r && a.r.status < 300).map((a) => a.path), locked: answers.filter((a) => a.r && [401, 403].includes(a.r.status)).length, all: answers.length };
  };
  await check("admin_locked", async () => {
    const inCode = unlockedAdminRoutes(routes);
    if (!health) return inCode.length ? fail(names(inCode)) : skip("The API did not answer");
    const { open, locked, all } = await opened({});
    const bad = [...new Set([...inCode, ...open.map((p) => `GET ${p}`)])];
    if (bad.length) return fail(names(bad));
    return locked === all ? pass(`${routes.filter((r) => r.admin).length} admin addresses have the lock in code, ${all} were tried`) : skip(`${all - locked} of ${all} addresses gave no clear answer`);
  });
  await check("customer_locked", async () => {
    if (!customerToken) return skip("AGENT_TEST_USER_ID is not set to a test customer");
    if (!health) return skip("The API did not answer");
    const { open, locked, all } = await opened({ authorization: `Bearer ${customerToken}` });
    return open.length ? fail(names(open)) : locked === all ? pass(`${all} addresses were tried`) : skip(`${all - locked} of ${all} addresses gave no clear answer`);
  });
  await check("rate_limits", () => {
    const open = withoutLimit(routes);
    return open.length ? fail(names(open)) : pass("Seen in the code");
  });
  await check("error_leaks", async () => {
    if (!health) return skip("The API did not answer");
    const answers = await Promise.all([ask(`${base}/api/this-page-does-not-exist`), ask(`${base}/api/support`, { method: "POST", headers: { "content-type": "application/json" }, body: "{" })]);
    if (answers.some((r) => !r)) return skip("The API did not answer");
    const leak = answers.some((r) => /node_modules|\bat .+:\d+:\d+|\.js:\d+|SQLSTATE|ER_[A-Z_]{4,}/.test(r.body)) || answers.some((r) => r.headers.get("x-powered-by"));
    return leak ? fail("An error answer names files or software") : pass();
  });
  await check("secrets", () => {
    const missing = SECRETS.filter((name) => !has(env, name));
    const weak = has(env, "JWT_SECRET") && String(env.JWT_SECRET).trim().length < 32;
    const bad = [...missing.map((n) => `${n}: no`), ...(weak ? ["JWT_SECRET: yes, but too short"] : [])];
    return bad.length ? fail(bad.join(", "), { value: 1 - bad.length / SECRETS.length }) : pass(SECRETS.map((n) => `${n}: yes`).join(", "));
  });
  await check("staff_2fa", () => {
    if (!staff) return skip("Only a Super Admin can see the admin accounts");
    const active = staff.filter((u) => u.isActive !== false);
    if (!active.length) return skip("No admin account was found");
    // A password sign-in always needs the code sent by email. A Google sign-in does not.
    const without = active.filter((u) => u.authProvider !== "email");
    return without.length ? fail(`${without.length} of ${active.length} admin accounts sign in with Google, without our emailed code`, { value: 1 - without.length / active.length, open: "/superadmin/users" }) : pass(`${active.length} admin accounts, each needs a password and an emailed code`);
  });
  await check("payment_mode", () => {
    const key = String(env.RAZORPAY_KEY_ID || "").trim();
    return key.startsWith("rzp_live_") ? pass("Live") : fail(key.startsWith("rzp_test_") ? "It is in test mode" : "Razorpay is not set up");
  });
  await check("npm_audit", async () => {
    const found = { critical: 0, high: 0 };
    for (const repo of String(env.AUDIT_REPOS || REPOS).split(",").map((r) => r.trim()).filter(Boolean)) {
      const get = async (path) => {
        const r = await ask(`https://api.github.com/repos/${repo}${path}`, { headers: { accept: "application/vnd.github+json", "user-agent": "shop-analysis" } });
        return r?.ok ? JSON.parse(r.body) : null;
      };
      const run = (await get("/actions/workflows/npm-audit.yml/runs?status=completed&per_page=1"))?.workflow_runs?.[0];
      if (!run) return skip(`No npm audit result on GitHub yet for ${repo.split("/")[1]}`);
      if (Date.now() - new Date(run.updated_at).getTime() > AUDIT_DAYS * 864e5) return skip(`The npm audit result of ${repo.split("/")[1]} is older than ${AUDIT_DAYS} days`);
      const job = (await get(`/actions/runs/${run.id}/jobs`))?.jobs?.[0];
      const note = job && list(await get(`/check-runs/${job.id}/annotations`)).find((a) => a.title === "npm-audit");
      const counts = note && /critical=(\d+) high=(\d+)/.exec(note.message);
      if (!counts) return skip(`The npm audit of ${repo.split("/")[1]} did not finish`);
      found.critical += Number(counts[1]);
      found.high += Number(counts[2]);
    }
    return found.critical + found.high ? fail(`${found.critical} critical, ${found.high} high`) : pass("No critical or high holes");
  });

  // ---- speed ------------------------------------------------------------------------------------------------------
  const sample = list(products).slice(0, 3);
  const pages = { "/": home };
  if (isShop) for (const path of ["/shop", ...sample.map((p) => `/product/${enc(p.slug)}`)]) pages[path] = await ask(`${site}${path}`);
  const shown = Object.entries(pages);
  await check("page_time", () => {
    if (!site) return skip(parked);
    if (!home?.ok) return fail(`Home page: ${said(home)}`);
    if (!isShop) return skip(parked);
    const slow = shown.filter(([, r]) => !r?.ok || r.ms > PAGE_MS);
    const text = (rows) => names(rows.map(([path, r]) => `${path}: ${r?.ok ? `${(r.ms / 1000).toFixed(1)} s` : said(r)}`));
    return slow.length ? fail(text(slow), { value: 1 - slow.length / shown.length }) : pass(text(shown));
  });
  await check("api_time", async () => {
    if (!health) return skip("The API did not answer");
    const times = [];
    for (const path of ["/api/health", "/api/products?limit=20"]) {
      const answers = [await ask(`${base}${path}`), await ask(`${base}${path}`)].filter((r) => r?.ok);
      if (!answers.length) return fail(`${path.split("?")[0]} did not answer`);
      times.push([path.split("?")[0], Math.min(...answers.map((r) => r.ms))]);
    }
    const slow = times.filter(([, ms]) => ms > API_MS);
    const text = times.map(([path, ms]) => `${path}: ${ms} ms`).join(", ");
    return slow.length ? fail(text, { value: 1 - slow.length / times.length }) : pass(text);
  });
  const urlsIn = (html, re) => [...new Set([...html.matchAll(re)].map((m) => m[1].replace(/&amp;/g, "&")))];
  const absolute = (href) => {
    try {
      return new URL(href, `${site}/`);
    } catch {
      return null;
    }
  };
  await check("page_weight", async () => {
    if (!isShop) return skip(parked);
    const files = urlsIn(home.body, /(?:src|href)="([^"]*\/_next\/static\/[^"]+\.(?:js|css)[^"]*)"/g).map(absolute).filter((u) => u?.origin === new URL(site).origin).slice(0, 80);
    const answers = await each(files, (u) => ask(u.href));
    if (answers.some((r) => !r?.ok)) return skip("Some files of the page did not open");
    const total = [home, ...answers].reduce((n, r) => n + Buffer.byteLength(r.body), 0);
    const text = `${mb(total)} of page, scripts and styles before compression`;
    return total > HOME_BYTES ? fail(`${text}. Aim for under ${mb(HOME_BYTES)}`) : pass(text);
  });
  await check("big_images", async () => {
    if (!isShop) return skip(parked);
    const images = urlsIn(home.body, /<img[^>]+?src="([^"]+)"/g).map(absolute).filter((u) => u && /^https:$/.test(u.protocol)).slice(0, MAX_LINKS);
    const sizes = (await each(images, (u) => ask(u.href, { method: "HEAD" }))).map((r) => Number(r?.headers.get("content-length")) || 0);
    const known = sizes.filter(Boolean);
    if (!known.length) return skip("The page named no photo with a known size");
    const big = known.filter((n) => n > IMAGE_BYTES);
    return big.length ? fail(`${big.length} of ${known.length} are over 500 KB, the biggest is ${mb(Math.max(...big))}`, { value: 1 - big.length / known.length }) : pass(`${known.length} photos looked at`);
  });

  // ---- shop -----------------------------------------------------------------------------------------------------------
  const some = (bad, all, extra = {}) => (bad.length ? fail(`${bad.length} of ${all.length}: ${names(bad.map(nameOf))}`, { value: 1 - bad.length / all.length, ...extra }) : pass(`${all.length} products looked at`));
  const noPhoto = list(products).filter((p) => !list(p.images).some((i) => i.image_url));
  const noText = list(products).filter((p) => !String(p.description || "").trim());
  await check(["photos", "descriptions", "stock", "price_mrp"], () => {
    if (!products?.length) {
      const none = products ? skip("The shop has no products") : skip(NO_LIST);
      return { photos: none, descriptions: none, stock: none, price_mrp: none };
    }
    const noStock = products.filter((p) => !(Number(p.inventory) > 0));
    const above = products.filter((p) => Number(p.mrp) > 0 && Number(p.price) > Number(p.mrp));
    return {
      photos: some(noPhoto, products, { open: "/admin/products" }),
      descriptions: some(noText, products, { fixes: noText.map((p) => ({ tool: "update_product", key: p.slug, slug: p.slug, field: "description", text: "description badlo" })) }),
      stock: some(noStock, products, { fixes: noStock.filter((p) => list(p.variants).length).map((p) => ({ tool: "set_stock", key: p.slug, slug: p.slug, field: "sizes", text: "stock badlo" })) }),
      price_mrp: some(above, products, { fixes: above.map((p) => ({ tool: "update_product", key: p.slug, slug: p.slug, field: "mrp", text: `mrp ${Number(p.price)} karo` })) }),
    };
  });
  await check("coupons", () => {
    if (!coupons) return skip(NO_LIST);
    const old = coupons.filter((c) => Number(c.active) && c.expiry && new Date(c.expiry).getTime() < Date.now());
    return old.length ? fail(names(old.map((c) => c.code)), { value: 1 - old.length / coupons.length, fixes: old.map((c) => ({ tool: "update_coupon", key: c.code, field: "active", text: `coupon ${c.code} band karo` })) }) : pass(`${coupons.length} coupons looked at`);
  });
  await check("categories", () => {
    if (!categories || !products) return skip(NO_LIST);
    if (!categories.length) return skip("The shop has no categories");
    const used = new Set(products.map((p) => p.category_slug));
    const empty = categories.filter((c) => c.slug !== "all-products" && !used.has(c.slug));
    return empty.length ? fail(names(empty.map((c) => withoutContacts(c.name))), { value: 1 - empty.length / categories.length, open: "/admin/categories" }) : pass(`${categories.length} categories looked at`);
  });
  await check("broken_images", async () => {
    if (!products) return skip(NO_LIST);
    const all = products.filter((p) => /^https:\/\//.test(list(p.images)[0]?.image_url || ""));
    const tried = all.slice(0, MAX_IMAGES);
    if (!tried.length) return skip("There are no photos to open");
    const answers = await each(tried, (p) => ask(list(p.images)[0].image_url, { method: "HEAD" }));
    if (answers.every((r) => !r)) return skip("The photo server did not answer");
    const broken = tried.filter((_, i) => !answers[i]?.ok);
    const looked = `${tried.length} of ${all.length} main photos opened`;
    return broken.length ? fail(`${names(broken.map(nameOf))} (${looked})`, { value: 1 - broken.length / tried.length, open: "/admin/products" }) : pass(looked);
  });
  await check("broken_links", async () => {
    if (!isShop) return skip(parked);
    const hrefs = [...urlsIn(home.body, /<a[^>]+?href="([^"#]+)"/g), ...list(banners).filter((b) => b.active && b.linkUrl).map((b) => b.linkUrl)];
    const links = [...new Set(hrefs.map(absolute).filter((u) => u?.origin === new URL(site).origin && !/^\/(admin|superadmin|api)(\/|$)/.test(u.pathname)).map((u) => u.pathname + u.search))].slice(0, MAX_LINKS);
    if (!links.length) return skip("The home page has no links");
    const answers = await each(links, (path) => ask(`${site}${path}`, { method: "HEAD" }));
    const broken = links.filter((_, i) => !answers[i] || (answers[i].status >= 400 && answers[i].status !== 405));
    return broken.length ? fail(withoutContacts(names(broken)), { value: 1 - broken.length / links.length }) : pass(`${links.length} links opened`);
  });

  // ---- search engines ---------------------------------------------------------------------------------------------------
  const good = shown.filter(([, r]) => r?.ok);
  const looked = good.slice(0, 3); // home, shop and one product
  await check(["titles", "page_descriptions"], () => {
    if (!isShop) return { titles: skip(parked), page_descriptions: skip(parked) };
    const title = (r) => (/<title[^>]*>([^<]*)<\/title>/i.exec(r.body)?.[1] || "").trim();
    const text = (r) => (/<meta[^>]+name="description"[^>]*content="([^"]*)"/i.exec(r.body)?.[1] || "").trim();
    const all = looked.map(([, r]) => title(r));
    const badTitle = looked.filter((_, i) => !all[i] || all.indexOf(all[i]) !== i).map(([path]) => path);
    const badText = looked.filter(([, r]) => text(r).length < 20).map(([path]) => path);
    const result = (bad) => (bad.length ? fail(names(bad), { value: 1 - bad.length / looked.length }) : pass(`${looked.length} pages looked at`));
    return { titles: result(badTitle), page_descriptions: result(badText) };
  });
  await check("sitemap", async () => {
    if (!isShop) return skip(parked);
    const r = await ask(`${site}/sitemap.xml`);
    if (!r) return skip("The site did not answer");
    if (!r.ok) return fail(`HTTP ${r.status}`);
    if (!products?.length) return skip(NO_LIST);
    const absent = products.filter((p) => !r.body.includes(`/product/${enc(p.slug)}<`));
    return absent.length ? fail(`${absent.length} of ${products.length} products are not in it`, { value: 1 - absent.length / products.length }) : pass(`${products.length} products are in it`);
  });
  await check("robots", async () => {
    if (!isShop) return skip(parked);
    const r = await ask(`${site}/robots.txt`);
    if (!r) return skip("The site did not answer");
    if (!r.ok) return fail(`HTTP ${r.status}`);
    return /^\s*disallow:\s*\/\s*$/im.test(r.body) ? fail("It blocks the whole site") : pass();
  });
  await check("structured", () => {
    if (!isShop) return skip(parked);
    const mine = good.filter(([path]) => path.startsWith("/product/"));
    if (!mine.length) return skip("No product page opened");
    const bare = mine.filter(([, r]) => !/application\/ld\+json/.test(r.body) || !/"@type"\s*:\s*"Product"/.test(r.body)).map(([path]) => path);
    return bare.length ? fail(names(bare), { value: 1 - bare.length / mine.length }) : pass(`${mine.length} product pages looked at`);
  });

  // ---- work that is waiting. Counted, never scored. -------------------------------------------------------------------------
  const lower = (v) => String(v || "").toLowerCase();
  const limit = Number(settings?.notifications?.lowStockThreshold) || 5;
  const low = list(products).filter((p) => list(p.variants).some((v) => Number(v.inventory) <= limit));
  const off = settings && [
    !settings.returns?.enabled && "Return requests", !settings.store?.supportEmail && "Support email", !has(env, "GOOGLE_CLIENT_ID") && "Google sign-in", !has(env, "NEWSLETTER_POSTAL_PIN") && "Newsletter address PIN",
    !String(env.RAZORPAY_KEY_ID || "").startsWith("rzp_live_") && "Live online payments", !has(env, "RAZORPAYX_ACCOUNT_NUMBER") && "Automatic UPI refunds",
  ].filter(Boolean);
  const task = (id, title, rows, open, detail = "") => ({ id, title, count: rows ? rows.length : null, detail: rows ? detail : "Not checked", open });
  const pending = [
    task("orders", "Orders waiting", orders?.filter((o) => ["pending", "processing", "confirmed", "packed"].includes(lower(o.status)) && lower(o.payment_status) !== "failed"), "/admin/orders"),
    task("returns", "Returns waiting", returns?.filter((r) => ["requested", "approved", "shipped", "received", "inspected"].includes(lower(r.status))), "/admin/returns"),
    task("low_stock", "Products with low stock", products && low, "/admin/inventory", low.length ? names(low.map(nameOf), 3) : ""),
    task("failed_payments", "Failed payments, last 7 days", orders?.filter((o) => lower(o.payment_status) === "failed" && Date.now() - new Date(o.created_at).getTime() < 7 * 864e5), "/admin/orders"),
    task("incomplete", "Incomplete products", products?.filter((p) => noPhoto.includes(p) || noText.includes(p) || !list(p.variants).length), "/admin/products"),
    task("features", "Features off or not set up", off, "/admin/settings", names(list(off), 6)),
  ];

  return { ...buildReport(results), pending, pendingTotal: pending.reduce((n, p) => n + (p.count || 0), 0), at: new Date().toISOString() };
};

module.exports = { runAnalysis, SECRETS };
