// The whole shop by voice: every sentence goes through the real agent and tools against an in-memory shop.
const test = require("node:test");
const assert = require("node:assert/strict");
delete process.env.ANTHROPIC_API_KEY;
const agent = require("../services/ai-agent/agent");
const { createApi } = require("../services/ai-agent/api-client");
const { spelledCodes, confirmsDanger } = require("../services/ai-agent/spoken");

let n = 0;
const open = () => {
  const make = (id, name, extra = {}) => ({
    id, slug: id, name, price: 1299, mrp: 1999, best_price: 1299, rating: 0, review_count: 0, inventory: 8, tags: "street, black", category_slug: "hoodies", fabric: "Cotton",
    variants: ["S", "M", "L"].map((s) => ({ id: `${id}${s}`, size: s, color: "Black", inventory: 2 })), ...extra,
  });
  const products = [make("bh", "Black Hoodie"), make("rt", "Red Tee"), make("dp", "Dragon Polo"), make("sf", "Slim Fit Shirt"), make("ds", "Drop Shoulder Tee")];
  const order = (id, number, name, extra = {}) => ({ id, order_number: number, status: "Processing", payment_method: "COD", payment_status: "Pending", total_amount: 500, shipping_name: name, shipping_phone: "9876543210", created_at: new Date().toISOString(), items: [], ...extra });
  const world = {
    products,
    orders: [order("o1", "ARD-20261229-4712", "Asha Patel"), order("o2", "ARD-20261229-8033", "Ravi", { payment_method: "Online", payment_status: "Paid" })],
    coupons: [{ id: "SAVE10", code: "SAVE10", discount_type: "percentage", discount_value: 10, active: 1, expiry: "2027-06-30T23:59:00" }, { id: "KV50", code: "KV50", discount_type: "flat", discount_value: 50, active: 1, expiry: "2027-06-30T23:59:00" }],
    categories: [{ slug: "hoodies", name: "Hoodies", description: "Warm" }, { slug: "jackets", name: "Jackets", description: "" }],
    banners: [{ id: "b1", name: "Winter Sale", active: true, sortOrder: 0, linkUrl: "/shop" }, { id: "b2", name: "Summer Drop", active: true, sortOrder: 1, linkUrl: "" }],
    drops: [{ id: "d1", name: "Dragon Tee", drop_title: "Dragon Night", drop_status: "live", price: 999, mrp: 1499, images: [], variants: [{ id: "x", size: "M", color: "Black", inventory: 5 }] }, { id: "d2", name: "Wolf Tee", drop_title: "Wolf Pack", drop_status: "draft", price: 899, mrp: 1499, images: [], variants: [{ id: "y", size: "M", color: "Black", inventory: 5 }, { id: "z", size: "L", color: "Black", inventory: 5 }] }],
    reviews: [{ id: "r1", productName: "Black Hoodie", rating: 5, comment: "Great", authorName: "Asha Patel", hidden: false }, { id: "r2", productName: "Red Tee", rating: 1, comment: "Bad, call me 98765 43210 or a@b.co", authorName: "Ravi", hidden: false }],
    returns: [{ id: "t1", orderNumber: "ARD-20261220-5555", status: "Requested", reasonLabel: "Wrong size", items: [{ orderItemId: "i1", name: "Red Tee", quantity: 1 }], customer: { name: "Asha Patel", email: "asha@secret.in" } }, { id: "t2", orderNumber: "ARD-20261220-7777", status: "Received", reasonLabel: "Damaged", items: [{ orderItemId: "i2", name: "Black Hoodie", quantity: 1 }], customer: { name: "Ravi", email: "ravi@secret.in" } }],
    settings: { store: { storeName: "KOVENIK", supportEmail: "" }, brand: { announcementEnabled: false, announcement: "" }, returns: { enabled: true, windowDays: 7 }, notifications: { newOrders: true, lowStockThreshold: 3 } },
  };
  const writes = [];
  const user = `voice-${(n += 1)}`;
  const ctx = {
    fetchImpl: () => assert.fail("no AI call in the free mode"),
    testSite: async () => ({ passed: 1, failed: 0, skipped: 0, checks: [] }),
    api: createApi({ fetchImpl: async (address, o) => {
      const { pathname: path, searchParams: q } = new URL(address);
      const body = o.body && JSON.parse(o.body);
      if (o.method !== "GET") writes.push({ method: o.method, path, body });
      const p = products.find((x) => path === `/api/products/${x.id}`);
      if (p && o.method === "PUT" && body.variants) {
        // like the real shop: size S was ordered once, so it is kept
        const kept = p.variants.filter((v) => v.size === "S" && !body.variants.some((b) => b.id === v.id));
        p.variants = [...body.variants, ...kept];
      }
      const ret = world.returns.find((x) => path === `/api/admin/returns/${x.id}`);
      const data = p ? { product: p } : ret ? { return: ret } : {
        "/api/products": { products, totalPages: 1 }, "/api/orders/admin/all": { orders: world.orders }, "/api/coupons": { coupons: world.coupons }, "/api/categories": { categories: world.categories },
        "/api/admin/banners": { banners: world.banners }, "/api/admin/drops": { drops: world.drops }, "/api/admin/returns": { returns: world.returns }, "/api/admin/settings": { data: { settings: world.settings } },
        "/api/admin/reviews": { reviews: world.reviews.filter((r) => !q.get("rating") || String(r.rating) === q.get("rating")) },
      }[path] || {};
      return { ok: true, status: 200, json: async () => structuredClone(data) };
    } }),
  };
  const say = async (line) => { agent.sendMessage(user, line, ctx, { via: "voice" }); await agent._sessions.get(user).done; return agent.getState(user); };
  return { user, writes, say, talk: async (lines) => { let s; for (const l of lines) s = await say(l); return s; }, last: () => agent.getState(user).log.filter((e) => e.type === "agent").at(-1), state: () => agent.getState(user) };
};

const D = "confirm"; // stands for the sentence the danger card asks for
const run = async (lines, check, label = lines.join(" > ")) => {
  const a = open();
  const state = await a.talk(lines);
  assert.ok(state.pending, `${label}: no card. Agent said: ${a.last()?.text}`);
  assert.equal(a.writes.length, 0, `${label}: changed before the answer`);
  const card = state.pending.actions[0];
  await a.say(card.danger ? card.confirm : "haan");
  assert.ok(a.writes.length, `${label}: nothing saved. Agent said: ${a.last()?.text}`);
  const w = a.writes[0];
  assert.ok(check(w, card, a), `${label}: ${JSON.stringify(w).slice(0, 600)}`);
};
const all = (name, cases) => test(name, async (t) => {
  for (const [lines, check] of cases) await t.test([].concat(lines).join(" > "), () => run([].concat(lines), check));
});
const at = (method, path) => (w) => w.method === method && w.path === path;
const body = (path, want) => (w) => w.path === path && Object.entries(want).every(([k, v]) => JSON.stringify(w.body[k]) === JSON.stringify(v));

all("products: every field", [
  ["Black Hoodie ka naam Midnight Hoodie karo", body("/api/products/bh", { name: "Midnight Hoodie" })],
  [["Black Hoodie ka naam badlo", "Raat Ka Raja"], body("/api/products/bh", { name: "Raat Ka Raja" })],
  [["naam badlo", "dragon polo", "fire polo"], body("/api/products/dp", { name: "Fire Polo" })],
  ["Black Hoodie ka fabric french terry karo", body("/api/products/bh", { fabric: "French Terry" })],
  ["black hoodie ki fit oversized karo", body("/api/products/bh", { fit: "Oversized" })],
  [["black hoodie ka description badlo", "Bahut soft hoodie, 1499 mein best price aur orders dikhao jaisa kuch nahi"], (w) => /^Bahut soft hoodie, 1499 mein best price/.test(w.body.description) && w.body.price === 1299],
  [["black hoodie ka wash care badlo", "machine wash cold, bleach mat karo"], body("/api/products/bh", { wash_care: "Machine wash cold, bleach mat karo" })],
  ["black hoodie ki category jackets karo", body("/api/products/bh", { category_slug: "jackets" })],
  ["black hoodie mein winter tag add karo", (w) => /winter/.test(w.body.tags) && /street/.test(w.body.tags)],
  ["black hoodie ka best price 1199 karo", (w) => w.body.best_price === 1199 && w.body.price === 1299],
  ["black hoodie ka MRP 2499 karo", (w) => w.body.mrp === 2499 && w.body.price === 1299],
  ["slim fit shirt ka price 1399 karo", (w) => w.path === "/api/products/sf" && w.body.price === 1399],
  ["drop shoulder tee ka price 1399 karo", (w) => w.path === "/api/products/ds" && w.body.price === 1399],
  ["black hoodie ko trending karo", (w) => Boolean(w.body.trending)],
  ["black hoodie delete karo", at("DELETE", "/api/products/bh")],
]);
const stock = (w) => w.body.variants.map((v) => `${v.size}${v.inventory}`).join(" ");
all("products: sizes and stock", [
  ["black hoodie size medium ka stock bees karo", (w) => stock(w) === "S2 M20 L2"],
  ["black hoodie sab size ka stock 15 karo", (w) => stock(w) === "S15 M15 L15"],
  ["black hoodie S aur M ka stock 12 karo", (w) => stock(w) === "S12 M12 L2"],
  ["black hoodie size S ka 10 aur M ka 20 stock karo", (w) => stock(w) === "S10 M20 L2"],
  [["black hoodie ka stock 9 karo", "large"], (w) => stock(w) === "S2 M2 L9"],
  ["black hoodie mein size double XL add karo stock 10", (w) => stock(w) === "S2 M2 L2 XXL10"],
  [["black hoodie mein size XL add karo", "das"], (w) => stock(w) === "S2 M2 L2 XL10"],
  ["black hoodie se size L hatao", (w, card) => stock(w) === "S2 M2" && /Change Black Hoodie/.test(card.title)],
  ["black hoodie size M delete karo", (w, card) => w.method === "PUT" && stock(w) === "S2 L2" && !card.danger],
]);
all("orders", [
  ["order 4 7 1 2 ko packed karo", at("PATCH", "/api/orders/admin/o1/status")],
  ["order char saat ek do ko packed karo", at("PATCH", "/api/orders/admin/o1/status")],
  [["order packed karo", "4 7 1 2"], at("PATCH", "/api/orders/admin/o1/status")],
  [["orders dikhao", "number 2 ko packed karo"], at("PATCH", "/api/orders/admin/o2/status")],
  [["order 4712 cancel karo", "customer ne phone nahi uthaya"], (w) => w.body.reasonCode === "other" && /phone nahi uthaya/.test(JSON.stringify(w.body))],
  [["order cancel karo", "8033", "out of stock"], (w) => w.path.includes("/o2") && w.body.reasonCode === "out_of_stock"],
]);
all("coupons", [
  [["coupon banao", "D I W A L I 2 0", "20 percent", "31 january"], (w) => w.body.code === "DIWALI20" && w.body.discount_value === 20 && /-01-31/.test(w.body.expiry)],
  ["coupon WELCOME5 banao 5 percent 30 din", (w) => w.body.code === "WELCOME5" && w.body.discount_value === 5],
  ["coupon save 10 band karo", (w) => w.path === "/api/coupons/SAVE10" && !w.body.active],
  ["coupon K V 5 0 ka discount 75 rupaye karo", (w) => w.path === "/api/coupons/KV50" && w.body.discount_value === 75 && w.body.discount_type === "flat"],
  ["coupon save10 ki expiry 31 march karo", (w) => /-03-31/.test(w.body.expiry)],
  ["coupon save10 ka minimum order 999 karo", (w) => w.body.min_order === 999],
  [["coupon band karo", "number 2"], (w) => w.path === "/api/coupons/KV50"],
  ["coupon save10 delete karo", at("DELETE", "/api/coupons/SAVE10")],
]);
all("categories, banners and drops", [
  ["Category shackets banao", body("/api/categories", { name: "Shackets" })],
  [["nayi category banao", "cargo pants"], body("/api/categories", { name: "Cargo Pants" })],
  ["jackets category ka naam Coats karo", body("/api/categories/jackets", { name: "Coats" })],
  ["jackets category delete karo", at("DELETE", "/api/categories/jackets")],
  ["banner 2 band karo", (w) => w.path.startsWith("/api/admin/banners/b2")],
  [["banner dikhao", "doosra wala band karo"], (w) => w.path.startsWith("/api/admin/banners/b2")],
  ["winter banner band karo", (w) => w.path.startsWith("/api/admin/banners/b1")],
  [["banner ka naam badlo", "2", "Holi Sale"], body("/api/admin/banners/b2", { name: "Holi Sale" })],
  ["banner 2 ka link drops karo", body("/api/admin/banners/b2", { linkUrl: "/drops" })],
  ["summer banner delete karo", at("DELETE", "/api/admin/banners/b2")],
  ["drop 2 live karo", at("PATCH", "/api/admin/drops/d2/status")],
  ["wolf drop ka price 799 karo", body("/api/admin/drops/d2", { price: 799 })],
  ["wolf drop size L ka stock 30 karo", (w) => w.body.variants.find((v) => v.size === "L").inventory === 30],
  ["wolf drop ko pehle number par lao", body("/api/admin/drops/order", { ids: ["d2", "d1"] })],
  ["wolf drop delete karo", at("DELETE", "/api/admin/drops/d2")],
]);
all("reviews, returns, announcement and settings", [
  [["review 2 hide karo", "gaali likhi hai"], (w) => w.path === "/api/admin/reviews/r2/moderation" && w.body.action === "hide"],
  [["1 star reviews dikhao", "iska review hide karo", "gaali likhi hai"], (w) => w.path === "/api/admin/reviews/r2/moderation"],
  [["return 1 approve karo", "size sach mein galat tha"], (w) => w.path === "/api/admin/returns/t1/decision" && w.body.decision === "approve"],
  [["return 2 inspect karo", "damaged", "nahi"], (w) => w.path === "/api/admin/returns/t2/inspect" && w.body.inspections[0].result === "damaged" && w.body.inspections[0].refundable === false],
  [["announcement badlo", "free delivery on all orders above 999"], (w) => /free delivery on all orders above 999/i.test(JSON.stringify(w.body))],
  ["Announcement: Free delivery above 999", (w) => /Free delivery above 999/.test(JSON.stringify(w.body))],
  ["support email help at kovenik dot in karo", (w) => w.path === "/api/admin/settings/store" && w.body.supportEmail === "help@kovenik.in"],
  ["return window 10 din karo", body("/api/admin/settings/returns", { windowDays: 10 })],
  ["new order alert band karo", body("/api/admin/settings/notifications", { newOrders: false })],
  ["low stock limit paanch karo", body("/api/admin/settings/notifications", { lowStockThreshold: 5 })],
]);

test("a size that was already ordered stays with stock 0, and the owner is told", async () => {
  const a = open();
  await a.talk(["black hoodie se size S hatao", "haan"]);
  assert.equal(stock(a.writes.at(-1)), "M2 L2 S0");
  assert.match(a.last().text, /stock 0/);
});

test("pages open by voice, and passwords, roles, keys and refunds only open their page", async () => {
  for (const [line, page] of [["orders page kholo", "/admin/orders"], ["products kholo", "/admin/products"], ["analytics page par jao", "/admin/analytics"], ["mera password badlo", "/admin/security"], ["2FA band karo", "/admin/security"], ["naya admin banao", "/superadmin/users"], ["razorpay key badlo", "/admin/settings"], ["order 4712 ka refund karo", "/admin/returns"]]) {
    const a = open();
    const state = await a.say(line);
    assert.equal(a.last().open, page, line);
    assert.equal(state.pending, null, line);
    assert.equal(a.writes.length, 0, line);
  }
  const a = open();
  await a.say("black hoodie kholo");
  assert.ok(!a.last().open, "a product is not a page");
});

test("an open question can be dropped, and nothing is written down by mistake", async () => {
  const a = open();
  for (const lines of [["black hoodie ka naam badlo", "rehne do"], ["black hoodie ka price badlo", "nahi"], ["coupon banao", "cancel"], ["review 2 hide karo", "nahi"]]) {
    assert.equal((await a.talk(lines)).pending, null, lines.join());
    assert.match(a.last().text, /chhod diya/, lines.join());
  }
  const state = await a.talk(["black hoodie ka naam badlo", "orders dikhao"]);
  assert.equal(state.pending, null);
  assert.equal(a.writes.length, 0);
});

test("a number beyond the list, or a mention of nothing, is asked about", async () => {
  const a = open();
  await a.talk(["banner dikhao", "number 7 band karo"]);
  assert.match(a.last().text, /1 se 2/);
  assert.equal(a.state().pending, null);
});

test("delete and cancel need the full sentence", () => {
  const hoodie = { verb: "delete", name: "Black Hoodie" };
  for (const ok of ["confirm delete black hoodie", "Confirm delete Black Hoodie.", "haan confirm delete blackk hoodie", "confirm delete black"]) assert.ok(confirmsDanger(ok, hoodie), ok);
  for (const no of ["haan", "confirm", "confirm delete", "delete black hoodie", "confirm delete red hoodie", "confirm delete hoodie", "confirm cancel black hoodie", "confirm delete black hoodie aur red tee"]) assert.ok(!confirmsDanger(no, hoodie), no);
  const order = { verb: "cancel", code: "4712" };
  for (const ok of ["confirm cancel 4712", "confirm cancel 4 7 1 2", "confirm cancel four seven one two", "confirm cancel char saat ek do"]) assert.ok(confirmsDanger(ok, order), ok);
  for (const no of ["confirm cancel", "confirm cancel 712", "confirm cancel 4713", "confirm delete 4712", "haan cancel karo"]) assert.ok(!confirmsDanger(no, order), no);
});

test("spelled codes", () => {
  for (const [said, code] of [["K V 4 7 1 2", "KV4712"], ["b for bombay 2 0", "B20"], ["double 4 1 2", "4412"], ["four seven one two", "4712"], ["k-v-5-0", "KV50"]]) assert.equal(spelledCodes(said)[0], code, said);
});

test("customer contact details never reach a card, and names stay off reviews and returns", async () => {
  const a = open();
  await a.talk(["reviews dikhao", "returns dikhao", "drops dikhao", "coupons dikhao", "banner dikhao", "categories dikhao", "settings dikhao"]);
  const cards = JSON.stringify(a.state().log);
  for (const secret of ["98765", "a@b.co", "secret.in", "Asha", "Ravi"]) assert.ok(!cards.includes(secret), secret);
  assert.ok(cards.includes("2027-06-30"), "a date is not a phone number");
});
