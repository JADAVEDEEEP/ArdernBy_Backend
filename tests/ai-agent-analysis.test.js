// "Puri website ka analysis karo": fixed scores, honest gaps, no private data. No network, no database.
const test = require("node:test");
const assert = require("node:assert/strict");
delete process.env.ANTHROPIC_API_KEY;
const sqlPath = require.resolve("../config/sql");
require.cache[sqlPath] = { id: sqlPath, filename: sqlPath, loaded: true, exports: { poolPromise: Promise.resolve({}) } };
const { CHECKS, buildReport, compareReports } = require("../services/ai-agent/analysis-score");
const { runAnalysis } = require("../services/ai-agent/site-analysis");
const { listRoutes, unlockedAdminRoutes } = require("../services/ai-agent/route-guard");
const agent = require("../services/ai-agent/agent");
const { createApi } = require("../services/ai-agent/api-client");

const everything = (status, extra = {}) => Object.fromEntries(CHECKS.map((c) => [c.id, { status, ...extra }]));

// ---- scores -----------------------------------------------------------------------------------
test("scores come only from the fixed weights of the checks that ran", () => {
  assert.deepEqual(buildReport(everything("pass")).scores, { security: 100, speed: 100, shop: 100, seo: 100, overall: 100 });
  assert.equal(buildReport(everything("fail")).scores.overall, 0);
  for (const area of ["security", "speed", "shop", "seo"]) {
    const mine = CHECKS.filter((c) => c.area === area);
    const total = mine.reduce((n, c) => n + c.weight, 0);
    for (const c of mine) {
      const r = buildReport({ ...everything("pass"), [c.id]: { status: "fail" } });
      assert.equal(r.scores[area], Math.round((100 * (total - c.weight)) / total), c.id);
      assert.equal(r.problems.length, 1);
    }
  }
  const half = buildReport({ ...everything("pass"), photos: { status: "fail", value: 0.5 } });
  const shop = CHECKS.filter((c) => c.area === "shop").reduce((n, c) => n + c.weight, 0);
  assert.equal(half.scores.shop, Math.round((100 * (shop - CHECKS.find((c) => c.id === "photos").weight / 2)) / shop));
});

test("an unchecked check is said, changes no score, and a whole unchecked area has no score", () => {
  const r = buildReport({ ...everything("pass"), npm_audit: { status: "unchecked", detail: "No result yet" } });
  assert.equal(r.scores.security, 100);
  assert.deepEqual(r.notChecked, [{ id: "npm_audit", area: "security", title: CHECKS.find((c) => c.id === "npm_audit").title, detail: "No result yet" }]);
  assert.deepEqual([r.checks.ran, r.checks.total], [CHECKS.length - 1, CHECKS.length]);
  const results = everything("pass");
  for (const c of CHECKS.filter((x) => x.area === "seo")) results[c.id] = { status: "unchecked" };
  assert.equal(buildReport(results).scores.seo, null);
  assert.equal(buildReport(results).scores.overall, 100);
  assert.equal(buildReport({}).scores.overall, null, "a check that gave nothing is unchecked, not passed");
});

test("problems are sorted by severity and say what, why and how", () => {
  const { problems } = buildReport(everything("fail"));
  const rank = ["Critical", "High", "Medium", "Low"];
  const order = problems.map((p) => rank.indexOf(p.severity));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.ok(!order.includes(-1));
  for (const p of problems) for (const key of ["title", "why", "how"]) assert.ok(p[key]?.length > 5, `${p.id} ${key}`);
});

test("two reports are compared by score and by problem", () => {
  const before = buildReport({ ...everything("pass"), photos: { status: "fail" }, https: { status: "fail" } });
  const now = buildReport({ ...everything("pass"), photos: { status: "fail" }, sitemap: { status: "fail" } });
  const c = compareReports(now, before);
  assert.deepEqual(c.fixed.map((p) => p.id), ["https"]);
  assert.deepEqual(c.added.map((p) => p.id), ["sitemap"]);
  assert.equal(c.scores.security.to, 100);
  // A check that could not run this time is not a problem that was solved.
  assert.deepEqual(compareReports(buildReport({ ...everything("pass"), https: { status: "unchecked" } }), before).fixed.map((p) => p.id), ["photos"]);
});

// ---- the locks on the admin routes -----------------------------------------------------------------
test("every admin route of the real app needs a login and refuses customers", () => {
  const routes = listRoutes();
  assert.ok(routes.filter((r) => r.admin).length > 80);
  for (const path of ["/api/admin/analytics", "/api/superadmin/users", "/api/orders/admin/all", "/api/coupons"]) assert.ok(routes.some((r) => r.admin && r.path === path && r.method === "GET"), path);
  assert.deepEqual(unlockedAdminRoutes(routes), []);
  assert.equal(unlockedAdminRoutes([{ method: "GET", path: "/x", admin: true, login: true, roles: ["customer", "admin"] }, { method: "GET", path: "/y", admin: true, login: false, roles: ["admin"] }, { method: "GET", path: "/z", admin: true, login: true, roles: null }]).length, 3);
});

// ---- a whole run against a made-up site ----------------------------------------------------------------
const SECRET = { JWT_SECRET: "s3cret-jwt-value-that-is-long-enough-000", RAZORPAY_KEY_ID: "rzp_test_ABCDEF", RAZORPAY_KEY_SECRET: "rzpsecretvalue", RAZORPAY_WEBHOOK_SECRET: "hooksecretvalue", DB_PASSWORD: "dbpassvalue", CLOUDINARY_API_SECRET: "cloudsecretvalue", BREVO_SMTP_KEY: "brevosecretvalue", CORS_ORIGINS: "https://shop.test", SITE_URL: "https://shop.test", NODE_ENV: "production" };
const PRIVATE = ["9876543210", "asha@secret.in", "12 Secret Street", "Asha Patel", "owner@secret.in", ...["JWT_SECRET", "RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET", "RAZORPAY_WEBHOOK_SECRET", "DB_PASSWORD", "CLOUDINARY_API_SECRET", "BREVO_SMTP_KEY"].map((k) => SECRET[k])];

const product = (id, extra = {}) => ({ id, slug: id, name: `Tee ${id}`, price: "999.00", mrp: "1499.00", description: "A heavy cotton tee for every day.", category_slug: "tees", inventory: 20, images: [{ image_url: `https://img.test/${id}.jpg`, is_primary: 1 }], variants: [{ id: `${id}m`, size: "M", color: "Black", inventory: 20 }], ...extra });
const world = (over = {}) => ({
  products: [product("a"), product("b")],
  categories: [{ slug: "tees", name: "Tees" }],
  coupons: [{ id: "c1", code: "SAVE10", active: 1, expiry: "2099-01-01T00:00:00" }],
  orders: [{ id: "o1", order_number: "ARD-1-AB12", status: "Processing", payment_status: "Paid", shipping_name: "Asha Patel", shipping_phone: "9876543210", customer_email: "asha@secret.in", shipping_address: "12 Secret Street", created_at: new Date().toISOString() }],
  returns: [], banners: [{ id: "b1", active: true, linkUrl: "/shop" }],
  settings: { store: { supportEmail: "help@shop.test" }, returns: { enabled: true, windowDays: 7 }, notifications: { lowStockThreshold: 3 } },
  staff: [{ email: "owner@secret.in", fullName: "Asha Patel", phone: "9876543210", role: "superadmin", authProvider: "email", emailVerified: true, isActive: true }],
  saved: [], writes: [], ...over,
});
const GOOD_HEADERS = { "content-type": "text/html", "strict-transport-security": "max-age=1", "x-content-type-options": "nosniff", "x-frame-options": "DENY", "referrer-policy": "no-referrer", "content-security-policy": "frame-ancestors 'none'" };
const html = (title, body = "") => `<html><head><title>${title}</title><meta name="description" content="Heavy cotton streetwear made in India for every day."/><script src="/_next/static/a.js"></script></head><body>${body}</body></html>`;

const outside = (w, over = {}) => {
  const seen = [];
  const fetchImpl = async (url, o = {}) => {
    const u = new URL(url);
    const method = o.method || "GET";
    seen.push({ url: String(url), method, headers: o.headers || {} });
    const custom = over.answer?.(u, method, o);
    const make = (status, body = "", headers = GOOD_HEADERS) => new Response(status === 204 || method === "HEAD" ? null : body, { status, headers });
    if (custom) return make(...custom);
    if (u.protocol === "http:") return make(308, "", { location: `https://${u.host}/` });
    if (u.host === "api.github.com") {
      if (u.pathname.endsWith("/runs")) return make(200, JSON.stringify({ workflow_runs: [{ id: 1, updated_at: new Date().toISOString() }] }));
      if (u.pathname.endsWith("/jobs")) return make(200, JSON.stringify({ jobs: [{ id: 2 }] }));
      return make(200, JSON.stringify([{ title: "npm-audit", message: "critical=0 high=0 moderate=0 low=0" }]));
    }
    if (u.host === "img.test") return make(200, "", { "content-length": "90000" });
    if (u.host === "api.test") {
      if (method === "POST") return make(400, '{"message":"Invalid JSON body."}');
      if (u.pathname === "/api/products") return make(200, JSON.stringify({ products: w.products }));
      if (u.pathname === "/api/health") return make(200, "{}");
      if (/admin|coupons/.test(u.pathname)) return make(401, '{"message":"no"}');
      return make(404, '{"message":"Not found."}');
    }
    if (u.pathname === "/robots.txt") return make(200, "User-Agent: *\nAllow: /\nDisallow: /admin");
    if (u.pathname === "/sitemap.xml") return make(200, w.products.map((p) => `<loc>https://shop.test/product/${p.slug}</loc>`).join(""));
    if (u.pathname.startsWith("/product/")) return make(200, html("Tee", '<script type="application/ld+json">{"@type":"Product","offers":{}}</script>'));
    if (u.pathname.endsWith(".js")) return make(200, "x".repeat(1000), { "content-length": "1000" });
    if (u.pathname === "/admin") return make(404);
    return make(200, html(u.pathname === "/" ? "KOVENIK, streetwear" : `Shop ${u.pathname}`, '<a href="/shop">Shop</a><img src="https://img.test/a.jpg">'));
  };
  return { seen, fetchImpl };
};
const adminApi = (w) => createApi({ fetchImpl: async (address, o) => {
  const u = new URL(address);
  const path = u.pathname;
  const body = o.body && JSON.parse(o.body);
  if (o.method !== "GET") w.writes.push({ method: o.method, path, body });
  const ok = (data, status = 200) => ({ ok: status < 400, status, json: async () => structuredClone(data) });
  if (path === "/api/admin/site-reports") {
    if (w.noTable) return ok({ message: "Not installed." }, 503);
    if (o.method === "POST") w.saved.unshift({ createdAt: new Date().toISOString(), report: body.report });
    return ok({ success: true, reports: w.saved.slice(0, 2) });
  }
  if (path === "/api/superadmin/users") return w.staff ? ok({ users: u.searchParams.get("role") === "superadmin" ? w.staff : [] }) : ok({ message: "no" }, 403);
  if (path === "/api/products") return ok({ products: w.products, totalPages: 1 });
  if (path === "/api/categories") return ok({ categories: w.categories });
  if (path === "/api/coupons") return ok({ coupons: w.coupons });
  if (path === "/api/orders/admin/all") return ok({ orders: w.orders });
  if (path === "/api/admin/returns") return ok({ returns: w.returns });
  if (path === "/api/admin/banners") return ok({ banners: w.banners });
  if (path === "/api/admin/settings") return ok({ data: { settings: w.settings } });
  const p = w.products.find((x) => path === `/api/products/${x.slug}`);
  return ok(p ? { product: p } : { message: "ok", coupon: {} });
} });
const analyse = (w, over = {}) => {
  const out = outside(w, over);
  return runAnalysis({ api: adminApi(w), apiUrl: "https://api.test", siteUrl: "https://shop.test", fetchImpl: out.fetchImpl, env: { ...SECRET, ...over.env }, ...over.options }).then((report) => ({ report, seen: out.seen }));
};
const ids = (report) => report.problems.map((p) => p.id);

test("a healthy shop: only test payments are reported, and only harmless requests were sent", async () => {
  const w = world();
  const { report, seen } = await analyse(w);
  assert.deepEqual(ids(report), ["payment_mode"], JSON.stringify(report.problems));
  assert.deepEqual([report.scores.speed, report.scores.shop, report.scores.seo], [100, 100, 100], JSON.stringify(report.notChecked));
  assert.ok(report.scores.security < 100);
  assert.equal(w.writes.length, 0, "the run itself changes nothing");
  assert.ok(seen.every((r) => ["GET", "HEAD"].includes(r.method) || (r.method === "POST" && r.url === "https://api.test/api/support")));
  assert.ok(seen.length < 150, `${seen.length} requests`);
});

test("shop problems are found, counted, and each one that can be fixed carries its own fix", async () => {
  const { report } = await analyse(world({
    products: [product("a", { images: [] }), product("b", { description: " " }), product("c", { price: "1999.00" }), product("d", { inventory: 0, variants: [] })],
    coupons: [{ id: "c1", code: "OLD", active: 1, expiry: "2020-01-01T00:00:00" }], categories: [{ slug: "tees", name: "Tees" }, { slug: "caps", name: "Caps" }],
  }));
  for (const id of ["photos", "descriptions", "stock", "price_mrp", "coupons", "categories"]) assert.ok(ids(report).includes(id), id);
  const by = Object.fromEntries(report.problems.map((p) => [p.id, p]));
  assert.deepEqual(by.coupons.fixes, [{ tool: "update_coupon", key: "OLD", field: "active", text: "coupon OLD band karo" }]);
  assert.deepEqual(by.price_mrp.fixes, [{ tool: "update_product", key: "c", slug: "c", field: "mrp", text: "mrp 1999 karo" }]);
  assert.equal(by.photos.fixes.length, 0);
});

test("security problems are found", async () => {
  const leaky = await analyse(world({ staff: [{ role: "superadmin", authProvider: "google", emailVerified: true, isActive: true }] }), {
    env: { JWT_SECRET: "short", NODE_ENV: "development" },
    answer: (u, method, o) =>
      u.protocol === "http:" ? [200, "hello"] : u.host === "api.test" && u.pathname === "/api/admin/analytics" ? [200, "{}"]
        : u.host === "api.test" && method === "POST" ? [500, "SyntaxError at /app/node_modules/x.js:10:5"]
          : u.host === "api.test" && u.pathname === "/api/health" ? [200, "{}", { "access-control-allow-origin": o.headers?.origin || "*" }]
            : u.host === "shop.test" && u.pathname === "/" ? [200, html("KOVENIK, streetwear"), { "content-type": "text/html" }] : null,
  });
  for (const id of ["https", "headers", "csp", "cookies", "cors", "admin_locked", "error_leaks", "secrets", "staff_2fa"]) assert.ok(ids(leaky.report).includes(id), id);
  assert.equal(leaky.report.problems[0].severity, "Critical");
  const bad = await analyse(world(), { answer: (u) => (u.pathname.endsWith("/annotations") ? [200, JSON.stringify([{ title: "npm-audit", message: "critical=1 high=2 moderate=0 low=0" }])] : null) });
  assert.match(bad.report.problems.find((p) => p.id === "npm_audit").detail, /2 critical, 4 high/);
});

test("what cannot be checked says so: parked domain, plain admin, no audit result, no test customer", async () => {
  const { report } = await analyse(world({ staff: null }), { answer: (u) => (u.host === "shop.test" ? [200, "<html><title>Parked</title></html>", { "content-type": "text/html" }] : u.host === "api.github.com" ? [404, "{}"] : null) });
  const gone = report.notChecked.map((c) => c.title).join("|");
  for (const id of ["npm_audit", "staff_2fa", "titles", "page_time", "sitemap", "customer_locked"]) assert.ok(gone.includes(CHECKS.find((c) => c.id === id).title), id);
  assert.equal(report.scores.seo, null);
  assert.match(report.notChecked.find((c) => c.area === "seo").detail, /not the shop/i);
});

test("a site that does not answer is reported, never a made-up pass", async () => {
  const { report } = await analyse(world(), { options: { fetchImpl: async () => { throw new Error("connect ECONNREFUSED 10.0.0.1"); } } });
  assert.ok(ids(report).includes("page_time"));
  assert.ok(!JSON.stringify(report).includes("10.0.0.1"));
});

test("pending work is counted", async () => {
  const w = world({ returns: [{ id: "r", status: "Requested" }, { id: "r2", status: "Refunded" }], products: [product("a", { variants: [{ size: "M", inventory: 2 }] }), product("b", { description: "" })], settings: { store: {}, returns: { enabled: false }, notifications: {} } });
  w.orders.push({ status: "Processing", payment_status: "Failed", created_at: new Date().toISOString() }, { status: "Delivered", payment_status: "Paid", created_at: new Date().toISOString() });
  const { pending, pendingTotal } = (await analyse(w)).report;
  const n = Object.fromEntries(pending.map((p) => [p.id, p.count]));
  assert.deepEqual([n.orders, n.returns, n.low_stock, n.failed_payments, n.incomplete], [1, 1, 1, 1, 1]);
  assert.ok(n.features >= 2);
  assert.equal(pendingTotal, pending.reduce((s, p) => s + p.count, 0));
});

test("no secret, customer or staff detail is in the report", async () => {
  const text = JSON.stringify((await analyse(world({ products: [product("a", { description: "call 9876543210 or asha@secret.in" })] }), { answer: (u) => (u.pathname === "/" && u.host === "shop.test" ? [500, "asha@secret.in dbpassvalue"] : null) })).report);
  for (const secret of PRIVATE) assert.ok(!text.includes(secret), secret);
});

// ---- by voice, through the real agent --------------------------------------------------------------------
let n = 0;
const open = (w) => {
  const user = `analysis-${(n += 1)}`;
  const ctx = { fetchImpl: () => assert.fail("no AI call in the free mode"), api: adminApi(w), analyseSite: async (api) => (await analyse(w, { options: { api } })).report };
  const say = async (...lines) => {
    for (const line of lines) {
      agent.sendMessage(user, line, ctx, { via: "voice" });
      await agent._sessions.get(user).done;
    }
    return agent.getState(user);
  };
  return { say, card: () => agent.getState(user).log.filter((e) => e.card).at(-1)?.card, last: () => agent.getState(user).log.at(-1).text, state: () => agent.getState(user) };
};

test("every way of asking starts the analysis, and other sentences do not", async () => {
  for (const said of ["puri website ka analysis karo", "Website analyse karo", "poori site ka analysis kar do", "website ki security check karo", "site ka score batao", "full website analysis"]) {
    const a = open(world());
    await a.say(said);
    assert.equal(a.card()?.type, "analysis", `${said} > ${a.last()}`);
  }
  for (const said of ["analytics page kholo", "is hafte ki sale batao", "products dikhao"]) {
    const a = open(world());
    await a.say(said);
    assert.notEqual(a.card()?.type, "analysis", said);
  }
});

test("the answer has every score and the warning; the result is saved through the admin API", async () => {
  const w = world();
  const a = open(w);
  await a.say("puri website ka analysis karo");
  const card = a.card();
  assert.match(a.last(), new RegExp(`Security \\*\\*${card.scores.security}\\*\\*`));
  assert.match(a.last(), /hack nahi ho sakti/);
  assert.deepEqual(w.writes.map((x) => `${x.method} ${x.path}`), ["POST /api/admin/site-reports"]);
  const all = JSON.stringify([a.state(), w.writes, agent._sessions.size]);
  for (const secret of PRIVATE) assert.ok(!all.includes(secret), secret);
});

test("without the table the result is shown and it says that it was not saved", async () => {
  const a = open(world({ noTable: true }));
  await a.say("puri website ka analysis karo");
  assert.equal(a.card().saved, false);
  assert.match(a.last(), /save nahi hua/);
  await a.say("pichli baar se kya badla");
  assert.match(a.last(), /pehla|pichla/i);
});

test("\"pichli baar se kya badla\" compares the last two results", async () => {
  const w = world({ coupons: [{ id: "c1", code: "OLD", active: 1, expiry: "2020-01-01T00:00:00" }] });
  const a = open(w);
  await a.say("puri website ka analysis karo");
  await a.say("pichli baar se kya badla");
  assert.match(a.last(), /pehla/i);
  w.coupons[0].active = 0;
  await a.say("puri website ka analysis karo", "pichli baar se kya badla");
  assert.equal(a.card().type, "list");
  assert.match(JSON.stringify(a.card()), /Expired coupons/);
  assert.match(a.last(), /1 problem theek/);
});

test("\"fix karo\" goes through the normal Yes / No card and the normal API", async () => {
  const w = world({ coupons: [{ id: "c1", code: "OLD", active: 1, expiry: "2020-01-01T00:00:00", discount_type: "flat", discount_value: 50 }], products: [product("a", { price: "1999.00" }), product("b", { description: "" })] });
  const a = open(w);
  await a.say("number 1 fix karo");
  assert.match(a.last(), /Pehle .*analysis/);
  await a.say("puri website ka analysis karo");
  w.writes.length = 0;
  const at = (id) => a.state().log.findLast((e) => e.card?.type === "analysis").card.problems.findIndex((p) => p.id === id) + 1;

  let s = await a.say(`number ${at("coupons")} fix karo`);
  assert.equal(s.pending.actions[0].title, "Change coupon OLD");
  assert.equal(w.writes.length, 0);
  await a.say("haan");
  assert.deepEqual([w.writes[0].method, w.writes[0].path, w.writes[0].body.active], ["PUT", "/api/coupons/c1", false]);
  await a.say(`number ${at("coupons")} fix karo`);
  assert.match(a.last(), /pehle hi/);

  s = await a.say(`number ${at("price_mrp")} theek karo`);
  assert.deepEqual(s.pending.actions[0].rows, [{ label: "MRP", from: "₹1,499", to: "₹1,999" }]);
  await a.say("nahi");
  assert.equal(w.writes.length, 1);

  await a.say(`number ${at("descriptions")} fix karo`);
  assert.match(a.last(), /^Bolo/);
  await a.say("Soft cotton tee", "haan");
  assert.equal(w.writes[1].path, "/api/products/b");
  assert.equal(w.writes[1].body.description, "Soft cotton tee");

  await a.say(`number ${at("payment_mode")} fix karo`);
  assert.match(a.last(), /awaaz se/);
  assert.equal(w.writes.length, 2);
  await a.say("number 99 fix karo");
  assert.match(a.last(), /1 se/);
});
