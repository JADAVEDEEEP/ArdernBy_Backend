// What the agent can do. Each tool has a risk:
//   read     runs straight away, changes nothing
//   routine  small everyday change; runs without asking only when the admin turned Auto on
//   confirm  always waits for the admin's Yes
//
// `plan` turns a requested change into the sentence and before/after rows shown on the Yes / No
// card. It reads live data, so the admin approves what will really happen, not the model's summary.
//
// A read tool may also call `ctx.card(...)` with what the admin sees as cards (cards.js). It is for the
// page only and is never part of the returned value.
//
// Deliberately NOT here: refunds, users and roles, admin invites, newsletter sending, security.

const { canTransition } = require("../../utils/order-state");
const reasons = require("../../utils/reasons");
const { closeTo } = require("./words");
const { analysisCard, productsCard, ordersCard, salesCard, listCard, photoOf, withoutContacts } = require("./cards");
const shopTools = require("./shop-tools");
const { compareReports, slim } = require("./analysis-score");

const enc = encodeURIComponent;
const list = (v) => (Array.isArray(v) ? v : []);
const rupees = (v) => (v === undefined || v === null || v === "" ? "-" : `₹${Number(v).toLocaleString("en-IN")}`);
const same = (a, b) => String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();
const cap = (v, def, max) => Math.min(Math.max(Number.parseInt(v, 10) || def, 1), max);
const bad = (message) => {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
};

const S = (description, extra = {}) => ({ type: "string", description, ...extra });
const N = (description) => ({ type: "number", description });
const B = (description) => ({ type: "boolean", description });
const schema = (properties = {}, required = []) => ({ type: "object", properties, required });

// ---- reading helpers ------------------------------------------------------------------

const allProducts = async (api) => {
  const out = [];
  for (let page = 1; page <= 20; page += 1) {
    const data = await api.get(`/api/products?limit=100&page=${page}`);
    out.push(...list(data.products));
    if (page >= Number(data.totalPages || 1)) break;
  }
  return out;
};
// Saving sends the whole product back, so it is always read fresh, never from the public page cache.
const getProduct = async (api, slug) => (await api.get(`/api/products/${enc(slug)}?fresh=${Date.now()}`)).product;

const endsLike = (number, end) => flat(end).length >= 4 && flat(number).endsWith(flat(end));
const getOrder = async (api, number) => {
  const wanted = String(number || "").replace(/^#/, "");
  const orders = list((await api.get("/api/orders/admin/all")).orders);
  const order = orders.find((o) => same(o.order_number ?? o.orderNumber, wanted) || same(o.id, wanted));
  if (order) return order;
  // Spoken: the last 4 characters (or more) of the number are enough, if only one order has them.
  const hits = orders.filter((o) => endsLike(o.order_number ?? o.orderNumber, wanted));
  if (hits.length > 1) throw bad(`${hits.length} orders end with ${wanted}. Say more of the number.`);
  if (!hits.length) throw bad(`Order ${number} was not found.`);
  return hits[0];
};
const getById = async (api, path, key, id, label) => {
  const row = list((await api.get(path))[key]).find((r) => same(r.id, id));
  if (!row) throw bad(`${label} was not found.`);
  return row;
};
const getCoupon = async (api, code) => {
  const row = list((await api.get("/api/coupons")).coupons).find((c) => same(c.code, code));
  if (!row) throw bad(`Coupon ${code} was not found.`);
  return row;
};

// Word search over name, tags and colours. Hyphens do not matter ("tshirt" finds "T-Shirt") and small
// spelling mistakes are forgiven. `exact` is false when the match is only a guess, so a caller can ask
// before changing anything.
const flat = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const findProducts = (products, search) => {
  const words = String(search || "").toLowerCase().split(/\s+/).map(flat).filter(Boolean);
  if (!words.length) return { rows: products, exact: true };
  const scored = products.map((p) => {
    const parts = [p.name, p.tags, p.slug, ...list(p.variants).map((v) => v.color)];
    const whole = parts.map(flat).join(" ");
    const tokens = parts.join(" ").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    const hits = words.map((w) => (whole.includes(w) || (w.length > 3 && w.endsWith("s") && whole.includes(w.slice(0, -1))) ? 2 : tokens.some((k) => closeTo(w, k)) ? 1 : 0));
    return { p, exact: hits.every((h) => h === 2), score: hits.reduce((a, b) => a + b, 0) };
  });
  const sure = scored.filter((x) => x.exact);
  if (sure.length) return { rows: sure.map((x) => x.p), exact: true };
  const best = Math.max(0, ...scored.map((x) => x.score));
  return { rows: best ? scored.filter((x) => x.score === best).map((x) => x.p) : [], exact: false };
};

const shortProduct = (p) => ({
  slug: p.slug, name: p.name, price: Number(p.price), mrp: Number(p.mrp), category: p.category_slug,
  stock: Number(p.inventory), photos: list(p.images).length,
  sizes: list(p.variants).map((v) => ({ size: v.size, color: v.color, stock: Number(v.inventory) })),
});
// Phone numbers, street addresses and payment ids stay on this server.
const shortOrder = (o) => ({
  orderNumber: o.order_number ?? o.orderNumber, status: o.status,
  payment: o.payment_method, paymentStatus: o.payment_status, total: Number(o.total_amount),
  coupon: o.coupon_code || null, customer: o.shipping_name, city: o.shipping_city, state: o.shipping_state,
  placedAt: o.created_at,
  items: list(o.items).map((i) => ({
    name: i.product_name ?? i.productName ?? i.name, size: i.size, color: i.color, quantity: i.quantity,
  })),
});

// The product API replaces the whole row, so the agent always sends the current product with only
// the requested fields changed. Missing this would blank the rest of the product.
const EDITABLE = {
  name: "Name", price: "Price", mrp: "MRP", best_price: "Best price", category_slug: "Category", fit: "Fit",
  fabric: "Fabric", coverage: "Coverage", description: "Description", fabric_details: "Fabric details",
  wash_care: "Wash care", tags: "Tags", best_seller: "Best seller", new_arrival: "New arrival",
  trending: "Trending", limited_edition: "Limited edition",
};
const MONEY = new Set(["price", "mrp", "best_price"]);
const FLAGS = new Set(["best_seller", "new_arrival", "trending", "limited_edition"]);

const productBody = (product, changes) => {
  const body = {};
  for (const key of ["slug", "category_label", "rating", "review_count", ...Object.keys(EDITABLE)]) body[key] = product[key] ?? null;
  for (const key of FLAGS) body[key] = Boolean(Number(product[key]));
  return { ...body, ...changes };
};
const cleanChanges = async (api, product, input) => {
  const changes = {};
  for (const key of Object.keys(EDITABLE)) if (input[key] !== undefined) changes[key] = input[key];
  if (input.add_tags || input.remove_tags) {
    const now = String(product.tags || "").split(",").map((t) => t.trim()).filter(Boolean);
    const gone = list(input.remove_tags).map((t) => t.toLowerCase());
    const next = [...now.filter((t) => !gone.includes(t.toLowerCase())), ...list(input.add_tags).filter((t) => !now.some((n) => same(n, t)))];
    if (next.length === now.length && next.every((t, i) => t === now[i])) throw bad(list(input.add_tags).length ? "The product already has that tag." : `The product has no such tag. It has: ${now.join(", ") || "none"}.`);
    changes.tags = next.join(", ");
  }
  if (!Object.keys(changes).length) throw bad("Nothing to change was given.");
  for (const key of MONEY) {
    if (changes[key] !== undefined && !(Number(changes[key]) > 0)) throw bad(`${EDITABLE[key]} must be more than 0.`);
  }
  if (changes.price !== undefined && changes.best_price === undefined) {
    const best = Number(product.best_price);
    if (best === Number(product.price) || best > Number(changes.price)) changes.best_price = Number(changes.price);
  }
  // MRP equal to the price means "no discount": it stays that way when the price goes up.
  if (changes.price !== undefined && changes.mrp === undefined && Number(product.mrp) === Number(product.price) && Number(changes.price) > Number(product.mrp)) {
    changes.mrp = Number(changes.price);
  }
  const next = { ...product, ...changes };
  if (Number(next.mrp) > 0 && Number(next.price) > Number(next.mrp)) {
    throw bad(`Price ${rupees(next.price)} would be higher than MRP ${rupees(next.mrp)}. Change the MRP too.`);
  }
  if (changes.category_slug !== undefined) {
    const category = await getCategory(api, changes.category_slug);
    changes.category_slug = category.slug;
    changes.category_label = category.name;
  }
  return changes;
};
const getCategory = async (api, slug) => {
  const all = list((await api.get("/api/categories")).categories);
  const row = all.find((c) => same(c.slug, slug)) || all.find((c) => flat(c.name) === flat(slug) || flat(c.slug) === flat(slug)) || all.find((c) => closeTo(flat(slug), flat(c.name)));
  if (!row) throw bad(`Category ${slug} was not found. There are: ${all.map((c) => c.name).join(", ") || "none"}.`);
  return row;
};

const variantsWith = (product, updates) => {
  const next = list(product.variants).map((v) => ({
    id: v.id, size: v.size, color: v.color, inventory: Number(v.inventory), sku: v.sku || null,
  }));
  const rows = [];
  if (!list(updates).length) throw bad("No sizes were given.");
  for (const u of updates) {
    const stock = Number(u.stock);
    if (!Number.isInteger(stock) || stock < 0) throw bad("Stock must be a whole number of 0 or more.");
    const hits = next.filter((v) => same(v.size, u.size) && (!u.color || same(v.color, u.color)));
    if (hits.length > 1) throw bad(`Size ${u.size} comes in several colours. Say which colour.`);
    if (!hits.length) throw bad(`${product.name} has no size ${u.size}${u.color ? ` in ${u.color}` : ""}. It has ${[...new Set(next.map((v) => v.size))].join(", ") || "no sizes"}.`);
    rows.push({ label: `${hits[0].size} / ${hits[0].color}`, from: String(hits[0].inventory), to: String(stock) });
    hits[0].inventory = stock;
  }
  return { next, rows };
};

const slugify = (text) => String(text).toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);

// Coupon dates are stored without a time zone, so a date read back from the database is written the
// same way (an ISO string ending in Z would be refused or shifted).
const plainDate = (value) => {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  const two = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
};
const couponBody = (current, input) => {
  const body = {};
  for (const key of ["description", "discount_type", "discount_value", "min_order", "max_discount", "expiry", "usage_limit", "per_user_limit"]) {
    const value = input[key] !== undefined ? input[key] : current?.[key];
    if (value !== undefined) body[key] = value;
  }
  if (input.expiry === undefined && body.expiry) body.expiry = plainDate(body.expiry);
  body.active = input.active !== undefined ? Boolean(input.active) : current ? Boolean(Number(current.active)) : true;
  return body;
};
const couponText = (c) => (c.discount_type === "percentage" ? `${Number(c.discount_value)}% off` : `${rupees(c.discount_value)} off`);

const COUPON_LABELS = {
  description: "Description", discount_type: "Discount type", discount_value: "Discount", min_order: "Minimum order", max_discount: "Maximum discount",
  expiry: "Last day", usage_limit: "Total uses", per_user_limit: "Uses per customer", active: "Status",
};
const couponValue = (key, v) => {
  if (key === "active") return Number(v) ? "On" : "Off";
  if (v === undefined || v === null || v === "") return "-";
  return key === "expiry" ? String(v).slice(0, 10) : key === "min_order" || key === "max_discount" ? rupees(v) : String(v);
};
const COUPON_FIELDS = {
  description: S("Short text customers see"),
  discount_type: S("percentage or flat", { enum: ["percentage", "flat"] }),
  discount_value: N("Percent or rupees"),
  min_order: N("Minimum order in rupees"),
  max_discount: N("Highest discount in rupees, percentage coupons only"),
  expiry: S("Expiry as YYYY-MM-DDTHH:mm:ss"),
  usage_limit: N("Total uses allowed"),
  per_user_limit: N("Uses allowed per customer"),
  active: B("Is the coupon on"),
};
const PRODUCT_FIELDS = {
  name: S("Name"), price: N("Selling price in rupees, what the customer pays"), mrp: N("MRP in rupees"),
  best_price: N("Best price in rupees"), category_slug: S("Category slug"), fit: S("Fit"), fabric: S("Fabric"),
  coverage: S("Coverage"), description: S("Description"), fabric_details: S("Fabric details"), wash_care: S("Wash care"),
  tags: S("Comma separated tags"), best_seller: B("Best seller"), new_arrival: B("New arrival"),
  trending: B("Trending"), limited_edition: B("Limited edition"),
  add_tags: { type: "array", items: { type: "string" }, description: "Tags to add, the others stay" },
  remove_tags: { type: "array", items: { type: "string" }, description: "Tags to remove, the others stay" },
};
const show = (key, value) => (MONEY.has(key) ? rupees(value) : FLAGS.has(key) ? (Number(value) ? "Yes" : "No") : String(value ?? "-").slice(0, 160));

// ---- the tools ---------------------------------------------------------------------------

const TOOLS = [
  // read
  {
    name: "shop_overview", risk: "read",
    description: "Sales, orders, best sellers and alerts (low stock, failed payments) for a period. Use for 'how is business', 'today's sales'.",
    input_schema: schema({ from: S("YYYY-MM-DD"), to: S("YYYY-MM-DD") }),
    run: async (api, i, ctx) => {
      const query = new URLSearchParams(Object.entries({ from: i.from, to: i.to }).filter(([, v]) => v)).toString();
      const [analytics, alerts] = await Promise.all([api.get(`/api/admin/analytics${query ? `?${query}` : ""}`), api.get("/api/admin/alerts")]);
      const { series, ...data } = analytics.data || {};
      ctx?.card?.(salesCard(data, alerts.alerts));
      return { ...data, alerts: alerts.alerts };
    },
  },
  {
    name: "list_orders", risk: "read",
    description: "Orders, newest first. Filter by status, payment status, date or text.",
    input_schema: schema({ status: S("Order status"), payment_status: S("Payment status"), since: S("Placed on or after, YYYY-MM-DD"), until: S("Placed on or before, YYYY-MM-DD"), search: S("Order number, its last 4 characters, or customer name"), payment: S("cod or online"), limit: N("Default 20, max 50") }),
    run: async (api, i, ctx) => {
      const since = i.since ? new Date(`${i.since}T00:00:00+05:30`).getTime() : null;
      const until = i.until ? new Date(`${i.until}T23:59:59.999+05:30`).getTime() : null;
      const rows = list((await api.get("/api/orders/admin/all")).orders).filter(
        (o) =>
          (!i.status || same(o.status, i.status)) &&
          (!i.payment_status || same(o.payment_status, i.payment_status)) &&
          (!since || new Date(o.created_at).getTime() >= since) &&
          (!until || new Date(o.created_at).getTime() <= until) &&
          (!i.payment || (same(i.payment, "cod") ? /cod|cash/i : /online|razorpay|upi|card/i).test(String(o.payment_method))) &&
          (!i.search || endsLike(o.order_number, i.search) || `${o.order_number} ${o.shipping_name}`.toLowerCase().includes(String(i.search).toLowerCase()))
      );
      const shown = rows.slice(0, cap(i.limit, 20, 50));
      ctx?.card?.(ordersCard(shown, rows.length));
      return { total: rows.length, orders: shown.map(shortOrder) };
    },
  },
  {
    name: "list_products", risk: "read",
    description: "Products with price and stock per size. Use max_stock to find low or sold-out items.",
    input_schema: schema({ search: S("Name, tag or colour"), category: S("Category slug"), max_stock: N("Only products having a size with this stock or less"), limit: N("Default 20, max 100") }),
    run: async (api, i, ctx) => {
      const found = findProducts(await allProducts(api), i.search);
      const rows = found.rows.filter(
        (p) => (!i.category || same(p.category_slug, i.category)) && (i.max_stock === undefined || list(p.variants).some((v) => Number(v.inventory) <= Number(i.max_stock)))
      );
      const shown = rows.slice(0, cap(i.limit, 20, 100));
      const card = productsCard(shown, rows.length);
      // Every card can be named by its number ("number 2 ka price ..."), so more than one is numbered.
      ctx?.card?.(card && (rows.length > 1 || !found.exact) ? { ...card, numbered: true } : card);
      return { total: rows.length, exact: found.exact, products: shown.map(shortProduct) };
    },
  },
  {
    name: "get_product", risk: "read", description: "Everything about one product.",
    input_schema: schema({ slug: S("Product slug") }, ["slug"]),
    run: async (api, i, ctx) => {
      const p = await getProduct(api, i.slug);
      ctx?.card?.(productsCard([p]));
      return { ...shortProduct(p), ...Object.fromEntries(Object.keys(EDITABLE).map((k) => [k, p[k]])) };
    },
  },
  {
    name: "list_categories", risk: "read", description: "All categories.", input_schema: schema(),
    run: async (api, i, ctx) => {
      const rows = list((await api.get("/api/categories")).categories);
      ctx?.card?.(listCard("Categories", rows.map((c) => ({ title: c.name, lines: [c.description] }))));
      return rows;
    },
  },
  {
    name: "list_coupons", risk: "read", description: "All coupons.", input_schema: schema(),
    run: async (api, i, ctx) => {
      const rows = list((await api.get("/api/coupons")).coupons);
      ctx?.card?.(listCard("Coupons", rows.map((c) => {
        const over = new Date(c.expiry).getTime() < Date.now();
        return {
          title: c.code, status: over ? "Expired" : Number(c.active) ? "On" : "Off", tone: over ? "error" : Number(c.active) ? "success" : "neutral",
          lines: [`${couponText(c)}${Number(c.min_order) ? `, minimum order ${rupees(c.min_order)}` : ""}`, `Until ${String(c.expiry).slice(0, 10)}`],
        };
      })));
      return rows;
    },
  },
  {
    name: "list_banners", risk: "read", description: "Homepage banners.", input_schema: schema(),
    run: async (api, i, ctx) => {
      const rows = list((await api.get("/api/admin/banners")).banners);
      ctx?.card?.(listCard("Banners", rows.map((b) => ({ title: b.name || b.title || "Banner", image: b.imageUrl, wide: true, status: b.active ? "On" : "Off", tone: b.active ? "success" : "neutral", lines: [b.linkUrl && `Opens ${b.linkUrl}`, b.endAt && `Until ${String(b.endAt).slice(0, 10)}`] }))));
      return rows;
    },
  },
  {
    name: "list_drops", risk: "read", description: "Featured Drops.", input_schema: schema(),
    run: async (api, i, ctx) => {
      const rows = list((await api.get("/api/admin/drops")).drops);
      const tone = { live: "success", draft: "warning", ended: "neutral" };
      ctx?.card?.(listCard("Featured Drops", rows.map((d) => ({ title: d.drop_title || d.name, image: photoOf(d), status: d.drop_status, tone: tone[d.drop_status], lines: [rupees(d.price), list(d.variants).map((v) => `${v.size} ${v.inventory}`).join(", ")] }))));
      return rows.map((d) => ({ id: d.id, title: d.drop_title || d.name, name: d.name, status: d.drop_status, price: Number(d.price), mrp: Number(d.mrp), sizes: shortProduct(d).sizes }));
    },
  },
  {
    name: "list_reviews", risk: "read", description: "Customer reviews.",
    input_schema: schema({ rating: N("1 to 5"), search: S("Text"), status: S("visible or hidden", { enum: ["visible", "hidden"] }) }),
    run: async (api, i, ctx) => {
      const data = await api.get(`/api/admin/reviews?${new URLSearchParams({ limit: "30", ...(i.rating ? { rating: String(i.rating) } : {}), ...(i.search ? { search: i.search } : {}), ...(i.status ? { status: i.status } : {}) })}`);
      ctx?.card?.(listCard("Reviews", list(data.reviews).map((r) => ({ title: `${r.rating} of 5, ${r.productName || "product"}`, status: r.hidden ? "Hidden" : "Visible", tone: r.hidden ? "neutral" : "success", lines: [r.title, r.comment] })), data.pagination?.total));
      return data;
    },
  },
  {
    name: "list_returns", risk: "read", description: "Return requests.",
    input_schema: schema({ status: S("Return status, e.g. Requested") }),
    run: async (api, i, ctx) => {
      const data = await api.get(`/api/admin/returns?${new URLSearchParams({ limit: "30", ...(i.status ? { status: i.status } : {}) })}`);
      const tone = { Requested: "warning", Rejected: "error", Refunded: "success", Completed: "success" };
      ctx?.card?.(listCard("Returns", list(data.returns).map((r) => ({ title: `Order ${r.orderNumber || "-"}`, status: r.status, tone: tone[r.status] || "accent", lines: [r.reasonLabel, list(r.items).map((x) => `${x.name || x.productName || "Item"} x${x.quantity ?? 1}`).join(", ")] })), data.pagination?.total));
      return data;
    },
  },
  {
    name: "get_settings", risk: "read", description: "Store settings.", input_schema: schema(),
    run: async (api, i, ctx) => {
      const { data } = await api.get("/api/admin/settings");
      const now = data?.settings || {};
      const shown = (v) => (typeof v === "boolean" ? (v ? "On" : "Off") : v === "" || v === undefined ? "Not set" : String(v));
      ctx?.card?.(listCard("Store settings", [
        { title: "Announcement bar", status: now.brand?.announcementEnabled ? "On" : "Off", tone: now.brand?.announcementEnabled ? "success" : "neutral", lines: [now.brand?.announcement] },
        ...Object.entries(shopTools.SETTINGS).map(([section, keys]) => ({ title: { store: "Store", brand: "Brand", returns: "Returns", notifications: "Alerts" }[section], lines: Object.entries(keys).map(([k, label]) => `${label}: ${shown(now[section]?.[k])}`), own: true })),
      ], undefined, false));
      return data;
    },
  },
  {
    name: "test_site", risk: "read",
    description: "Tests the whole live shop: server, products, prices, photos, every page, login protection and the customer's bag. Takes about a minute. Report failed and skipped checks honestly.",
    input_schema: schema(),
    run: (api, i, ctx) => ctx.testSite(),
  },
  {
    name: "analyse_site", risk: "read",
    description: "Analyses the owner's whole website, read only: security, speed, shop, SEO and pending work, with fixed scores out of 100. A null score means not checked. Each problem may carry `fixes`: the tool, the coupon code or product slug (`key`) and the field to change.",
    input_schema: schema(),
    run: async (api, i, ctx) => {
      const report = await ctx.analyseSite();
      // Saved through the admin API like everything else (and so in the audit log).
      report.saved = await api.post("/api/admin/site-reports", { report: slim(report) }).then(() => true, () => false);
      ctx.keepReport?.(report);
      ctx.card?.(analysisCard(report));
      const { areas, at, ...rest } = report;
      return { ...rest, problems: report.problems.map((p) => ({ ...p, fixes: p.fixes.slice(0, 5) })) };
    },
  },
  {
    name: "compare_analysis", risk: "read", description: "What changed between the last two website analyses.", input_schema: schema(),
    run: async (api, i, ctx) => {
      const saved = await api.get("/api/admin/site-reports").then((d) => list(d.reports), () => null);
      // Without the saved results: the ones of this chat.
      const reports = saved || list(ctx.reports?.());
      if (reports.length < 2) return { have: reports.length };
      const [now, before] = reports;
      const c = compareReports(now.report, before.report);
      const areas = { security: "Security", speed: "Speed", shop: "Shop", seo: "SEO", overall: "Overall" };
      const moved = (a, b) => (a === null || b === null ? "Not checked" : a === b ? "Same" : b > a ? `Up ${b - a}` : `Down ${a - b}`);
      ctx.card?.(listCard("What changed", [
        ...Object.entries(c.scores).map(([k, s]) => ({ title: areas[k], status: moved(s.from, s.to), tone: s.from === null || s.to === null || s.from === s.to ? "neutral" : s.to > s.from ? "success" : "error", lines: [`${s.from ?? "Not checked"} to ${s.to ?? "Not checked"}`] })),
        ...c.fixed.map((p) => ({ title: p.title, status: "Solved", tone: "success" })), ...c.added.map((p) => ({ title: p.title, status: "New problem", tone: "error" })),
      ], undefined, false));
      return { have: 2, since: before.createdAt, ...c };
    },
  },

  // routine
  {
    name: "set_stock", risk: "routine", description: "Set the stock of one or more sizes of a product. Sizes not listed stay as they are.",
    input_schema: schema({ slug: S("Product slug"), sizes: { type: "array", items: schema({ size: S("Size"), color: S("Colour, needed if the size has several"), stock: N("New stock") }, ["size", "stock"]) } }, ["slug", "sizes"]),
    plan: async (api, i) => {
      const p = await getProduct(api, i.slug);
      return { title: `Stock: ${p.name}`, image: photoOf(p), rows: variantsWith(p, i.sizes).rows };
    },
    run: async (api, i) => {
      const p = await getProduct(api, i.slug);
      const { next } = variantsWith(p, i.sizes);
      return shortProduct((await api.put(`/api/products/${enc(p.id)}`, { ...productBody(p, {}), variants: next })).product);
    },
  },
  {
    name: "move_order", risk: (i) => (["Confirmed", "Packed"].includes(i.status) ? "routine" : "confirm"),
    description: "Move an order forward: Processing > Confirmed > Packed > Shipped > Delivered > Returned. The customer may get an email. To cancel use cancel_order.",
    input_schema: schema({ order: S("Order number"), status: S("New status", { enum: ["Confirmed", "Packed", "Shipped", "Delivered", "Returned"] }) }, ["order", "status"]),
    plan: async (api, i) => {
      const o = await getOrder(api, i.order);
      if (!canTransition(o.status, i.status)) throw bad(`Order ${o.order_number} is ${o.status}. It cannot go to ${i.status}.`);
      return { title: `Order ${o.order_number} (${o.shipping_name}, ${rupees(o.total_amount)})`, rows: [{ label: "Status", from: o.status, to: i.status }] };
    },
    run: async (api, i) => {
      const o = await getOrder(api, i.order);
      await api.patch(`/api/orders/admin/${enc(o.id)}/status`, { status: i.status });
      return { orderNumber: o.order_number, status: i.status };
    },
  },

  // confirm
  {
    name: "update_product", risk: "confirm", description: "Change a product's price, text, category or labels. Give only the fields that change. For stock use set_stock.",
    input_schema: schema({ slug: S("Product slug"), ...PRODUCT_FIELDS }, ["slug"]),
    plan: async (api, i) => {
      const p = await getProduct(api, i.slug);
      const changes = await cleanChanges(api, p, i);
      return { title: `Change ${p.name}`, image: photoOf(p), rows: Object.keys(changes).filter((k) => EDITABLE[k]).map((k) => ({ label: EDITABLE[k], from: show(k, p[k]), to: show(k, changes[k]) })) };
    },
    run: async (api, i) => {
      const p = await getProduct(api, i.slug);
      const changes = await cleanChanges(api, p, i);
      return shortProduct((await api.put(`/api/products/${enc(p.id)}`, productBody(p, changes))).product);
    },
  },
  {
    name: "create_product", risk: "confirm",
    description: "Add a new product. It goes on sale at once and has no photo. If the admin wants photos, tell them to say \"Naya product add karo\" instead.",
    input_schema: schema({ ...PRODUCT_FIELDS, sizes: { type: "array", items: schema({ size: S("Size"), color: S("Colour"), stock: N("Stock") }, ["size", "color", "stock"]) } }, ["name", "price", "mrp", "sizes"]),
    // `extra.photos` are the pictures of the guided talk (new-product.js).
    plan: async (api, i, extra) => {
      const changes = await cleanChanges(api, {}, i);
      const sizes = list(i.sizes);
      if (!sizes.length) throw bad("A product needs at least one size.");
      if (sizes.some((v) => !Number.isInteger(Number(v.stock)) || Number(v.stock) < 0)) throw bad("Stock must be a whole number of 0 or more.");
      const photos = list(extra?.photos).length;
      const first = { price: rupees(changes.price), mrp: rupees(changes.mrp), category_label: changes.category_label || "None" };
      return {
        title: `Add product ${i.name}`, note: photos ? "It goes on sale at once." : "It goes on sale at once, without a photo.",
        rows: [
          { label: "Price", to: first.price }, { label: "MRP", to: first.mrp }, { label: "Total stock", to: String(sizes.reduce((n, v) => n + Number(v.stock), 0)) }, { label: "Category", to: first.category_label },
          ...sizes.map((v) => ({ label: `${v.size} / ${v.color}`, to: String(v.stock) })),
          ...Object.keys(changes).filter((k) => EDITABLE[k] && !["name", "price", "mrp", "best_price", "category_slug"].includes(k)).map((k) => ({ label: EDITABLE[k], to: show(k, changes[k]) })),
          { label: "Photos", to: String(photos || "None") },
        ],
      };
    },
    run: async (api, i, extra) => {
      const changes = await cleanChanges(api, {}, i);
      // A draft keeps one slug, so a second try after a lost connection can never make a second product.
      const draft = extra?.draft;
      const slug = draft?.slug || `${slugify(i.name)}-${Date.now().toString(36).slice(-4)}`;
      if (draft) draft.slug = slug;
      // These columns cannot be null: an answer that was not given is saved as empty text, as on the Products page.
      const blank = { category_label: "", fit: "", fabric: "", coverage: "", tags: "" };
      const body = { ...productBody(blank, { best_price: Number(i.price), ...changes }), id: slug, slug, rating: 0, review_count: 0, variants: list(i.sizes).map((v) => ({ size: v.size, color: v.color, inventory: Number(v.stock) })) };
      const photos = list(extra?.photos);
      if (!photos.length) return shortProduct((await api.post("/api/products", body)).product);

      // Photos go through the same upload as on the Products page, in the same request as the product.
      const form = () => {
        const data = new FormData();
        for (const [k, v] of Object.entries(body)) if (v !== null && v !== undefined) data.append(k, k === "variants" ? JSON.stringify(v) : String(v));
        photos.forEach((p) => data.append("images", new Blob([p.buffer], { type: p.type }), p.name));
        return data;
      };
      if (draft?.tried) {
        // The first try may have saved the product but not its photos or sizes: finish that one.
        const half = (await api.request("GET", `/api/products/${enc(slug)}?fresh=${Date.now()}`)).data?.product;
        if (half) return shortProduct((await api.put(`/api/products/${enc(half.id)}`, form())).product);
      }
      if (draft) draft.tried = true;
      return shortProduct((await api.post("/api/products", form())).product);
    },
  },
  {
    name: "delete_product", risk: "confirm", description: "Delete a product for good.",
    input_schema: schema({ slug: S("Product slug") }, ["slug"]),
    plan: async (api, i) => {
      const p = await getProduct(api, i.slug);
      return { title: `Delete ${p.name}`, image: photoOf(p), note: "This cannot be undone.", danger: true, confirm: { verb: "delete", name: p.name }, rows: [{ label: "Price", from: rupees(p.price) }, { label: "Stock", from: String(p.inventory) }] };
    },
    run: async (api, i) => {
      const p = await getProduct(api, i.slug);
      await api.del(`/api/products/${enc(p.id)}`);
      return { deleted: p.name };
    },
  },
  {
    name: "cancel_order", risk: "confirm", description: "Cancel a whole order. Stock goes back, and a paid online order is refunded to the customer through Razorpay.",
    input_schema: schema({ order: S("Order number"), reason: S("Reason", { enum: reasons.ADMIN_CANCEL_REASONS.map((r) => r.code) }), note: S("Required when the reason is other") }, ["order", "reason"]),
    plan: async (api, i) => {
      const o = await getOrder(api, i.order);
      const paid = same(o.payment_status, "paid");
      return {
        title: `Cancel order ${o.order_number} (${o.shipping_name})`, danger: true, confirm: { verb: "cancel", code: String(o.order_number).replace(/[^A-Za-z0-9]/g, "").slice(-4).toUpperCase() },
        note: paid ? "This order is paid. Cancelling starts a real refund. It cannot be undone." : "This cannot be undone.",
        rows: [{ label: "Total", from: rupees(o.total_amount) }, { label: "Payment", from: `${o.payment_method}, ${o.payment_status}` }, { label: "Reason", to: i.reason === "other" && i.note ? i.note : reasons.label(reasons.ADMIN_CANCEL_REASONS, i.reason) }],
      };
    },
    run: async (api, i) => {
      const o = await getOrder(api, i.order);
      const r = await api.post(`/api/orders/admin/${enc(o.id)}/cancel`, { reasonCode: i.reason, note: i.note });
      return { orderNumber: o.order_number, message: r.message };
    },
  },
  {
    name: "create_coupon", risk: "confirm", description: "Create a coupon.",
    input_schema: schema({ code: S("3-30 letters, numbers, - or _"), ...COUPON_FIELDS }, ["code", "discount_type", "discount_value", "expiry"]),
    plan: async (api, i) => ({
      title: `Create coupon ${String(i.code).toUpperCase()}`,
      rows: [{ label: "Discount", to: couponText(i) }, { label: "Minimum order", to: rupees(i.min_order || 0) }, { label: "Highest discount", to: i.max_discount ? rupees(i.max_discount) : "No limit" }, { label: "Total uses", to: i.usage_limit ? String(i.usage_limit) : "No limit" }, { label: "Ends", to: String(i.expiry) }],
    }),
    run: async (api, i) => (await api.post("/api/coupons", { ...couponBody(null, i), code: i.code })).coupon,
  },
  {
    name: "update_coupon", risk: "confirm", description: "Change a coupon, or turn it on or off. Give only what changes.",
    input_schema: schema({ code: S("Coupon code"), ...COUPON_FIELDS }, ["code"]),
    plan: async (api, i) => {
      const c = await getCoupon(api, i.code);
      const rows = Object.keys(COUPON_FIELDS).filter((k) => i[k] !== undefined).map((k) => ({ label: COUPON_LABELS[k] || k, from: couponValue(k, c[k]), to: couponValue(k, i[k]) }));
      if (!rows.length) throw bad("Nothing to change was given.");
      return { title: `Change coupon ${c.code}`, rows };
    },
    run: async (api, i) => {
      const c = await getCoupon(api, i.code);
      return (await api.put(`/api/coupons/${enc(c.id)}`, couponBody(c, i))).coupon;
    },
  },
  {
    name: "delete_coupon", risk: "confirm", description: "Delete a coupon for good.",
    input_schema: schema({ code: S("Coupon code") }, ["code"]),
    plan: async (api, i) => {
      const c = await getCoupon(api, i.code);
      return { title: `Delete coupon ${c.code}`, danger: true, confirm: { verb: "delete", name: c.code }, note: "This cannot be undone.", rows: [{ label: "Discount", from: couponText(c) }] };
    },
    run: async (api, i) => {
      const c = await getCoupon(api, i.code);
      await api.del(`/api/coupons/${enc(c.id)}`);
      return { deleted: c.code };
    },
  },
  {
    name: "save_category", risk: "confirm", description: "Create a category, or rename an existing one by its slug.",
    input_schema: schema({ slug: S("Existing slug when renaming"), name: S("Name"), description: S("Description") }, ["name"]),
    plan: async (api, i) => {
      if (!i.slug) return { title: `Create category ${i.name}`, rows: [{ label: "Name", to: i.name }] };
      const c = await getCategory(api, i.slug);
      return { title: `Change category ${c.name}`, rows: [{ label: "Name", from: c.name, to: i.name }, ...(i.description !== undefined ? [{ label: "Description", from: c.description || "-", to: i.description }] : [])] };
    },
    run: async (api, i) => {
      if (!i.slug) return (await api.post("/api/categories", { slug: slugify(i.name), name: i.name, description: i.description })).category;
      const c = await getCategory(api, i.slug);
      return (await api.put(`/api/categories/${enc(c.slug)}`, { name: i.name, description: i.description ?? c.description })).category;
    },
  },
  {
    name: "set_banner", risk: "confirm", description: "Turn a homepage banner on or off.",
    input_schema: schema({ id: S("Banner id"), active: B("On or off") }, ["id", "active"]),
    plan: async (api, i) => {
      const b = await getById(api, "/api/admin/banners", "banners", i.id, "Banner");
      return { title: `Banner ${b.title || b.name || b.id}`, rows: [{ label: "On the homepage", from: b.active ? "Yes" : "No", to: i.active ? "Yes" : "No" }] };
    },
    run: async (api, i) => (await api.patch(`/api/admin/banners/${enc(i.id)}/active`, { active: Boolean(i.active) })).message,
  },
  {
    name: "set_drop", risk: "confirm", description: "Set a Featured Drop to draft, live or ended.",
    input_schema: schema({ id: S("Drop id"), status: S("Status", { enum: ["draft", "live", "ended"] }) }, ["id", "status"]),
    plan: async (api, i) => {
      const d = await getById(api, "/api/admin/drops", "drops", i.id, "Drop");
      return { title: `Drop ${d.dropTitle || d.drop_title || d.name || d.id}`, rows: [{ label: "Status", from: String(d.status ?? d.drop_status ?? "-"), to: i.status }] };
    },
    run: async (api, i) => {
      await api.patch(`/api/admin/drops/${enc(i.id)}/status`, { status: i.status });
      return { id: i.id, status: i.status };
    },
  },
  {
    name: "moderate_review", risk: "confirm", description: "Hide or show a review. Only hide abuse, spam or private details, never a review just because it is negative.",
    input_schema: schema({ id: S("Review id"), action: S("Action", { enum: ["hide", "unhide"] }), reason: S("Reason") }, ["id", "action", "reason"]),
    plan: async (api, i) => {
      const r = list((await api.get("/api/admin/reviews?limit=50")).reviews).find((x) => same(x.id, i.id));
      return {
        title: `${i.action === "hide" ? "Hide" : "Show"} review`,
        rows: [{ label: "Review", from: r ? `${r.rating} of 5: ${withoutContacts(r.comment || r.title).slice(0, 160)}` : String(i.id) }, ...(r ? [{ label: "Product", from: r.productName || "-" }] : []), { label: "Reason", to: i.reason }],
      };
    },
    run: async (api, i) => {
      await api.patch(`/api/admin/reviews/${enc(i.id)}/moderation`, { action: i.action, reason: i.reason });
      return { id: i.id, action: i.action };
    },
  },
  {
    name: "decide_return", risk: "confirm", description: "Approve or reject a return request. The customer gets an email. It does not refund: that stays on the Returns page after inspection.",
    input_schema: schema({ id: S("Return id"), decision: S("Decision", { enum: ["approve", "reject"] }), reason: S("Reason shown to the customer") }, ["id", "decision", "reason"]),
    plan: async (api, i) => {
      const r = list((await api.get("/api/admin/returns?limit=50")).returns).find((x) => same(x.id, i.id));
      return {
        title: `${i.decision === "approve" ? "Approve" : "Reject"} return`, note: "The customer gets an email.",
        rows: [{ label: "Return", from: r?.orderNumber ? `Order ${r.orderNumber}` : String(i.id) }, ...(r?.reasonLabel ? [{ label: "Customer's reason", from: r.reasonLabel }] : []), { label: "Reason", to: i.reason }],
      };
    },
    run: async (api, i) => {
      await api.patch(`/api/admin/returns/${enc(i.id)}/decision`, { decision: i.decision, reason: i.reason });
      return { id: i.id, decision: i.decision };
    },
  },
  {
    name: "set_announcement", risk: "confirm", description: "Change the announcement bar text at the top of the site, or turn it off.",
    input_schema: schema({ enabled: B("Show it"), text: S("Text, up to 160 characters") }, ["enabled"]),
    plan: async (api, i) => {
      const brand = (await api.get("/api/admin/settings")).data?.settings?.brand || {};
      return { title: "Announcement bar", rows: [{ label: "Shown", from: brand.announcementEnabled ? "Yes" : "No", to: i.enabled ? "Yes" : "No" }, ...(i.text !== undefined ? [{ label: "Text", from: brand.announcement || "-", to: i.text }] : [])] };
    },
    run: async (api, i) => {
      await api.put("/api/admin/settings/brand", { announcementEnabled: Boolean(i.enabled), ...(i.text !== undefined ? { announcement: i.text } : {}) });
      return { shown: Boolean(i.enabled) };
    },
  },
];

TOOLS.push(...shopTools({ enc, list, rupees, same, bad, S, N, B, schema, getProduct, getById, getCategory, productBody, variantsWith }));

const byName = new Map(TOOLS.map((t) => [t.name, t]));
const riskOf = (tool, input) => (typeof tool.risk === "function" ? tool.risk(input) : tool.risk);
const definitions = TOOLS.map(({ name, description, input_schema }) => ({ name, description, input_schema }));

module.exports = { TOOLS, byName, riskOf, definitions };
