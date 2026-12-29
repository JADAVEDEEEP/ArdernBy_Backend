// The AI agent with a scripted stand-in for Claude and a small in-memory shop. No network.
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

process.env.ANTHROPIC_API_KEY = "test-key";
const agent = require("../services/ai-agent/agent");
const { createApi } = require("../services/ai-agent/api-client");
const { runSiteTest } = require("../services/ai-agent/site-test");
const { TOOLS } = require("../services/ai-agent/tools");

const use = (name, input, id = name) => ({ stop_reason: "tool_use", content: [{ type: "tool_use", id, name, input }] });
const say = (text) => ({ stop_reason: "end_turn", content: [{ type: "text", text }] });

const shop = () => {
  const product = {
    id: "p1", slug: "black-hoodie", name: "Black Hoodie", category_slug: "hoodies", category_label: "Hoodies", fit: "Oversized",
    fabric: "Cotton", coverage: "Full", price: "1299.00", mrp: "1999.00", best_price: "1299.00", rating: "4.5", review_count: 2,
    description: "Warm", fabric_details: null, wash_care: "Cold", tags: "hoodie", best_seller: 1, new_arrival: 0, trending: 0,
    limited_edition: 0, inventory: 8, images: [{ image_url: "x" }],
    variants: [{ id: "v1", size: "M", color: "Black", inventory: 5, sku: "a" }, { id: "v2", size: "L", color: "Black", inventory: 3, sku: null }],
  };
  const order = { id: "o1", order_number: "KV-1", status: "Processing", payment_method: "Online", payment_status: "Paid", total_amount: "1299", shipping_name: "Asha", shipping_phone: "9876543210", shipping_address: "12 Secret Street", payment_id: "pay_1", created_at: "2026-12-29T05:00:00Z", items: [] };
  const coupon = { id: "c1", code: "SAVE10", description: null, discount_type: "percentage", discount_value: "10", min_order: "0", max_discount: null, expiry: "2027-01-31T10:00:00.000Z", active: 1, usage_limit: null, per_user_limit: 1 };
  const writes = [];
  const seen = [];
  const answer = (method, url, body) => {
    if (method !== "GET") writes.push({ method, url, body });
    if (url.startsWith("/api/products/") && method === "GET") return { product };
    if (url.startsWith("/api/products/") && method === "PUT") {
      Object.assign(product, body, { variants: body.variants || product.variants });
      return { product };
    }
    if (url.startsWith("/api/products?")) return { products: [product], totalPages: 1 };
    if (url === "/api/orders/admin/all") return { orders: [order] };
    if (url.startsWith("/api/admin/returns")) return { returns: [{ id: "r1", customer: { name: "Asha", email: "a@secret.in", phone: "9876543210" } }] };
    if (url === "/api/coupons") return { coupons: [coupon] };
    return { message: "ok", coupon };
  };
  const api = createApi({
    headers: { authorization: "Bearer admin", host: "evil", cookie: "kv_at=1", "x-csrf-token": "t" },
    fetchImpl: async (url, options) => {
      seen.push(options.headers);
      const path = url.replace("http://127.0.0.1:5000", "");
      return { ok: true, status: 200, json: async () => ({ success: true, ...structuredClone(answer(options.method, path, options.body && JSON.parse(options.body))) }) };
    },
  });
  return { api, writes, seen, product, order };
};

let n = 0;
const run = (script) => {
  const s = shop();
  const sent = [];
  const queue = [...script];
  const ctx = {
    api: s.api,
    testSite: async () => ({ passed: 1, failed: 0, skipped: 1, checks: [{ area: "A", name: "B", status: "skipped", detail: "why" }] }),
    fetchImpl: async (_url, options) => {
      sent.push(JSON.parse(options.body));
      const next = queue.shift();
      if (next?.http) return { ok: false, status: next.http, json: async () => ({ error: { type: "x", message: next.message || "" } }) };
      return { ok: true, status: 200, json: async () => next };
    },
  };
  const user = `admin-${(n += 1)}`;
  const settle = async () => {
    await agent._sessions.get(user).done;
    return agent.getState(user);
  };
  return {
    ...s, sent, user, ctx, settle,
    ask: async (text) => (agent.sendMessage(user, text, ctx), settle()),
    decide: async (approve) => (agent.decide(user, { id: agent.getState(user).pending.id, approve }, ctx), settle()),
  };
};
// Every tool_use must be answered in the very next message, or the API rejects the whole chat.
const assertPaired = (messages) => {
  messages.forEach((m, i) => {
    if (i) assert.notEqual(m.role, messages[i - 1].role, "roles alternate");
    if (m.role !== "assistant" || !Array.isArray(m.content)) return;
    const calls = m.content.filter((b) => b.type === "tool_use").map((b) => b.id);
    if (calls.length) assert.deepEqual(messages[i + 1]?.content.map((b) => b.tool_use_id), calls);
  });
};

test("a price change waits for Yes, shows live before / after, and keeps the rest of the product", async () => {
  const r = run([use("update_product", { slug: "black-hoodie", price: 1499 }), say("Done")]);
  let state = await r.ask("hoodie ka price 1499 karo");
  assert.equal(state.status, "waiting");
  assert.equal(r.writes.length, 0);
  assert.deepEqual(state.pending.actions[0].rows, [{ label: "Price", from: "₹1,299", to: "₹1,499" }, { label: "Best price", from: "₹1,299", to: "₹1,499" }]);

  state = await r.decide(true);
  assert.equal(state.status, "idle");
  assert.equal(r.writes.length, 1);
  const { body } = r.writes[0];
  assert.equal(body.price, 1499);
  for (const [key, value] of Object.entries({ name: "Black Hoodie", slug: "black-hoodie", description: "Warm", wash_care: "Cold", rating: "4.5", best_seller: true, category_slug: "hoodies" })) assert.equal(body[key], value, key);
  assert.equal(body.variants, undefined, "stock is not touched");
  assertPaired(r.sent.at(-1).messages);
});

test("No changes nothing, and a second click cannot run a change twice", async () => {
  const no = run([use("delete_product", { slug: "black-hoodie" }), say("Theek hai")]);
  await no.ask("delete hoodie");
  await no.decide(false);
  assert.equal(no.writes.length, 0);
  assertPaired(no.sent.at(-1).messages);

  const yes = run([use("delete_product", { slug: "black-hoodie" }), say("Deleted")]);
  const { pending } = await yes.ask("delete hoodie");
  agent.decide(yes.user, { id: pending.id, approve: true }, yes.ctx);
  assert.throws(() => agent.decide(yes.user, { id: pending.id, approve: true }, yes.ctx), /no longer waiting/);
  await yes.settle();
  assert.equal(yes.writes.length, 1);
});

test("a new message instead of an answer means No", async () => {
  const r = run([use("delete_product", { slug: "black-hoodie" }), say("Hello")]);
  await r.ask("delete hoodie");
  const state = await r.ask("rehne do");
  assert.equal(state.pending, null);
  assert.equal(r.writes.length, 0);
  assertPaired(r.sent.at(-1).messages);
});

test("an approval older than 10 minutes is refused", async () => {
  const r = run([use("delete_product", { slug: "black-hoodie" }), say("Expired")]);
  await r.ask("delete hoodie");
  agent._sessions.get(r.user).pending.createdAt -= 11 * 60 * 1000;
  await r.decide(true);
  assert.equal(r.writes.length, 0);
});

test("Auto covers stock and packing only, never price, delete, shipping or cancelling", async () => {
  const stock = run([use("set_stock", { slug: "black-hoodie", sizes: [{ size: "m", stock: 20 }] }), say("Done")]);
  agent.setAuto(stock.user, true);
  assert.equal((await stock.ask("M stock 20")).status, "idle");
  assert.deepEqual(stock.writes[0].body.variants.map((v) => [v.id, v.inventory]), [["v1", 20], ["v2", 3]]);

  for (const [name, input] of [
    ["update_product", { slug: "black-hoodie", price: 1500 }],
    ["delete_product", { slug: "black-hoodie" }],
    ["move_order", { order: "KV-1", status: "Shipped" }],
    ["cancel_order", { order: "KV-1", reason: "out_of_stock" }],
  ]) {
    const r = run([use(name, input)]);
    agent.setAuto(r.user, true);
    assert.equal((await r.ask("go")).status, "waiting", name);
    assert.equal(r.writes.length, 0, name);
  }
});

test("cancelling a paid order warns about the real refund", async () => {
  const r = run([use("cancel_order", { order: "#kv-1", reason: "customer_request" })]);
  const { pending } = await r.ask("cancel");
  assert.match(pending.actions[0].note, /real refund/);
  assert.equal(pending.actions[0].danger, true);
});

test("impossible changes go back to the model instead of the Yes / No card", async () => {
  for (const [name, input, message] of [
    ["update_product", { slug: "black-hoodie", price: 2500 }, /higher than MRP/],
    ["update_product", { slug: "black-hoodie", price: 0 }, /more than 0/],
    ["move_order", { order: "KV-1", status: "Delivered" }, /cannot go to/],
    ["set_stock", { slug: "black-hoodie", sizes: [{ size: "XXL", stock: 1 }] }, /no size XXL/],
  ]) {
    const r = run([use(name, input), say("Nahi ho sakta")]);
    const state = await r.ask("go");
    assert.equal(state.pending, null);
    const result = r.sent[1].messages.at(-1).content[0];
    assert.equal(result.is_error, true);
    assert.match(result.content, message);
  }
});

test("customer phone, address and payment id are never sent to the AI", async () => {
  const r = run([use("list_orders", {}), use("list_returns", {}), say("1 order")]);
  await r.ask("orders dikhao");
  const text = JSON.stringify(r.sent);
  for (const secret of ["9876543210", "Secret Street", "pay_1", "a@secret.in"]) assert.ok(!text.includes(secret), secret);
  assert.ok(text.includes("KV-1") && text.includes("r1"));
});

test("API calls carry only the admin's own session", async () => {
  const r = run([use("list_products", {}), say("ok")]);
  await r.ask("products");
  assert.deepEqual(r.seen[0], { authorization: "Bearer admin", cookie: "kv_at=1", "x-csrf-token": "t" });
});

test("turning a coupon off keeps its date in the stored format", async () => {
  const r = run([use("update_coupon", { code: "save10", active: false }), say("Off")]);
  await r.ask("SAVE10 band karo");
  await r.decide(true);
  assert.match(r.writes[0].body.expiry, /^2027-01-31T\d\d:\d\d:00$|^2027-02-01T\d\d:\d\d:00$/);
  assert.equal(r.writes[0].body.active, false);
  assert.equal(r.writes[0].body.per_user_limit, 1);
});

test("an AI failure or cut-off answer changes nothing and the chat still works after", async () => {
  const cut = { stop_reason: "max_tokens", content: [{ type: "tool_use", id: "x", name: "delete_product", input: {} }] };
  for (const failure of [{ http: 529 }, { http: 401 }, cut]) {
    const r = run([failure, say("Back")]);
    const state = await r.ask("hi");
    assert.equal(state.status, "idle");
    assert.equal(state.log.at(-1).type, "error");
    assert.equal(r.writes.length, 0);
    assert.equal((await r.ask("again")).log.at(-1).text, "Back");
    assertPaired(r.sent.at(-1).messages);
  }
});

test("the daily limit stops AI calls", async () => {
  const r = run([say("no")]);
  agent._usage.day = new Date().toISOString().slice(0, 10);
  const before = agent._usage.count;
  agent._usage.count = 1e6;
  assert.match((await r.ask("hi")).log.at(-1).text, /limit/);
  agent._usage.count = before;
  assert.equal(r.sent.length, 0);
});

test("long chats keep working after old turns are dropped", async () => {
  const r = run(Array.from({ length: 12 }, (_, i) => [use("list_categories", {}, `c${i}`), say(`a${i}`)]).flat());
  for (let i = 0; i < 12; i += 1) await r.ask(`m${i}`);
  const { messages } = r.sent.at(-1);
  assert.equal(typeof messages[0].content, "string");
  assertPaired(messages);
});

test("no refund, user, role or email-sending tool exists, and every change tool has a plan", () => {
  for (const t of TOOLS) {
    assert.ok(!/refund|user|role|invite|newsletter/.test(t.name), t.name);
    if (t.risk !== "read") assert.equal(typeof t.plan, "function", t.name);
  }
});

test("the site test finds real problems, checks the bag and leaves it empty", async (t) => {
  let items = [];
  const world = { price: 100, lock: true, cartPrice: 100 };
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const send = (status, data) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(data)));
    const path = req.url.split("?")[0];
    const signedIn = Boolean(req.headers.authorization);
    const v = { id: "v", size: "M", color: "Black", inventory: 4 };
    const p = { id: "p", slug: "tee", name: "Tee", price: world.price, mrp: 200, images: [{ image_url: "local" }], variants: [v] };
    if (path === "/api/products") return send(200, { products: [p] });
    if (path === "/api/categories") return send(200, { categories: [{}] });
    if (path === "/api/cart" && signedIn) return send(200, { items });
    if (path === "/api/cart/items" && signedIn) return (items = [{ id: "i", variant_id: "v", quantity: 1, price_snapshot: world.cartPrice }]), send(200, {});
    if (path === "/api/cart/items/i" && signedIn) {
      if (req.method === "DELETE") items = [];
      else items[0].quantity = JSON.parse(raw).quantity;
      return send(200, {});
    }
    if (/admin|superadmin|cart|coupons/.test(path)) return send(world.lock ? (path === "/admin" ? 404 : 401) : 200, {});
    return send(200, { ok: true, banners: [] });
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const go = () => runSiteTest({ apiUrl: base, siteUrl: "", testUser: { id: "t" }, signToken: () => "tok" });
  const failed = (r) => r.checks.filter((c) => c.status === "fail").map((c) => c.name);

  const good = await go();
  assert.deepEqual(failed(good), []);
  assert.ok(good.checks.find((c) => c.area === "Bag").status === "pass");
  assert.ok(good.checks.find((c) => c.area === "Checkout").status === "skipped");

  Object.assign(world, { price: 300, lock: false, cartPrice: 1 });
  const badRun = failed(await go());
  assert.ok(badRun.includes("No price is higher than its MRP"));
  assert.ok(badRun.includes("Locked without login: /api/orders/admin/all"));
  assert.ok(badRun.includes("Add to bag, change quantity, remove"));
  assert.deepEqual(items, [], "a failed bag test still cleans up");
});
