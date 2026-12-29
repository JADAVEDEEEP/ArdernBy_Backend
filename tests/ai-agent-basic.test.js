// The free, no-key mode: real agent loop and tools, an in-memory shop, and no AI at all.
const test = require("node:test");
const assert = require("node:assert/strict");
delete process.env.ANTHROPIC_API_KEY;
const agent = require("../services/ai-agent/agent");
const { createApi } = require("../services/ai-agent/api-client");
const { parse } = require("../services/ai-agent/basic-brain");

let n = 0;
const open = () => {
  const make = (id, name, colours = ["Black"]) => ({
    id, slug: id, name, price: 1299, mrp: 1999, best_price: 1299, rating: 0, review_count: 0, inventory: 8, tags: "",
    variants: colours.flatMap((c) => ["M", "L"].map((s) => ({ id: `${id}${c}${s}`, size: s, color: c, inventory: 2 }))),
  });
  const products = [make("bh", "Black Hoodie"), make("rh", "Red Hoodie", ["Red", "Maroon"]), make("polo", "Dragon Polo")];
  const order = { id: "o1", order_number: "ARD-7-AB", status: "Processing", payment_method: "COD", payment_status: "Pending", total_amount: 500, shipping_name: "Asha", created_at: new Date().toISOString(), items: [] };
  const writes = [];
  const user = `free-${(n += 1)}`;
  const ctx = {
    fetchImpl: () => assert.fail("the free mode must never call an AI service"),
    testSite: async () => ({ passed: 5, failed: 1, skipped: 1, checks: [{ area: "Pages", name: "/shop", status: "fail", detail: "HTTP 500" }, { area: "Bag", name: "Bag", status: "skipped", detail: "no test customer" }] }),
    api: createApi({ fetchImpl: async (url, o) => {
      const path = new URL(url).pathname;
      if (o.method !== "GET") writes.push({ method: o.method, path, body: o.body && JSON.parse(o.body) });
      const p = products.find((x) => path === `/api/products/${x.id}`);
      const data = p ? { product: p } : path === "/api/products" ? { products, totalPages: 1 } : path === "/api/orders/admin/all" ? { orders: [order] } : path === "/api/admin/analytics" ? { data: { summary: { revenue: 5000, orders: 4, cancelled: 1 } } } : path === "/api/admin/alerts" ? { alerts: [] } : {};
      return { ok: true, status: 200, json: async () => structuredClone(data) };
    } }),
  };
  const settle = async () => (await agent._sessions.get(user).done, agent.getState(user));
  return {
    writes, last: () => agent.getState(user).log.at(-1).text,
    card: () => agent.getState(user).log.filter((e) => e.card).at(-1)?.card,
    ask: async (t) => (agent.sendMessage(user, t, ctx), settle()),
    answer: async (approve) => (agent.decide(user, { id: agent.getState(user).pending.id, approve }, ctx), settle()),
  };
};

test("works without a key: price change, Yes, done", async () => {
  const a = open();
  const state = await a.ask("Black hoodie ka price 1499 karo");
  assert.equal(state.brain, "basic");
  assert.deepEqual(state.pending.actions[0].rows[0], { label: "Price", from: "₹1,299", to: "₹1,499" });
  assert.equal(a.writes.length, 0);
  await a.answer(true);
  assert.equal(a.writes[0].body.price, 1499);
  assert.match(a.last(), /Ho gaya/);
  await a.ask("black hoodie ka price 1599 karo");
  await a.answer(false);
  assert.equal(a.writes.length, 1);
  assert.match(a.last(), /kuch nahi badla/);
});

test("an unclear product, size or colour gets a question, never a change", async () => {
  for (const [command, reply] of [
    ["hoodie ka price 1499 karo", /Kaunsa product/],
    ["jacket ka price 1499 karo", /nahi mila/],
    ["dragon polo ka stock 20 karo", /Kaunsa size/],
    ["red hoodie size M ka stock 20 karo", /Kaunsa colour/],
    ["black hoodie size XXL ka stock 20 karo", /no size XXL/],
    ["order ARD-7-AB cancel karo", /reason/],
    ["dragon polo ka price 2500 karo", /MRP kitna/],
  ]) {
    const a = open();
    const state = await a.ask(command);
    assert.equal(state.pending, null, command);
    assert.match(a.last(), reply, command);
    assert.equal(a.writes.length, 0);
  }
});

test("size and colour pick exactly one stock line", async () => {
  const a = open();
  await a.ask("red hoodie maroon size L ka stock 20 karo");
  await a.answer(true);
  assert.deepEqual(a.writes[0].body.variants.map((v) => v.inventory), [2, 2, 2, 20]);
});

test("percentages, two numbers and 'mat karo' never become a price", () => {
  for (const t of ["hoodie price 10% kam karo", "hoodie price 200 badhao", "hoodie price 1299 se 1499 karo", "hoodie delete mat karo", "price 1499 karo", "hoodie price kam karo"]) assert.ok(parse(t).reply, t);
});

test("orders, sales and the site test are answered in plain words", async () => {
  const a = open();
  await a.ask("aaj ke orders dikhao");
  assert.match(a.last(), /1 order/);
  assert.equal(a.card().orders[0].orderNumber, "ARD-7-AB");
  await a.ask("is hafte ki sale batao");
  assert.match(a.last(), /₹5,000/);
  await a.ask("pura site test karo");
  assert.match(a.last(), /1 fail[\s\S]*\/shop: HTTP 500[\s\S]*no test customer/);
  assert.equal((await a.ask("order ARD-7-AB ko packed karo")).pending.actions[0].rows[0].to, "Packed");
});

test("the ways people really write 'show me all products' all work, and never answer with the help list", async () => {
  for (const t of ["products dikhav muje sare ?", "sare product batao", "mane badha products batav", "prodcts dikhao", "kitne products hai", "price list dikhao", "kitna stock hai", "products"]) {
    const a = open();
    await a.ask(t);
    assert.match(a.last(), /^\*\*3 products/, t);
    assert.ok(!a.last().includes("\n"), "one short line, the list is on the cards");
    assert.equal(a.card().products.length, 3, t);
  }
  for (const [t, tool] of [["orders dikhav", "list_orders"], ["aaj kitne order aaye", "list_orders"], ["site check karo", "test_site"], ["website test kro", "test_site"], ["aaj kitni sale hui", "shop_overview"], ["kitna paisa kamaya", "shop_overview"], ["coupan dikhav", "list_coupons"]]) {
    assert.equal(parse(t).call?.[0], tool, t);
  }
  const lost = parse("kuch bhi karo xyz").reply;
  assert.ok(lost.length < 250 && /samajh nahi aaya/.test(lost));
});

test("a short answer to the agent's question finishes the first command", async () => {
  for (const [talk, check] of [
    [["hoodie ka price 1499 karo", "Black Hoodie"], (w) => w.path === "/api/products/bh" && w.body.price === 1499],
    [["blak hoodie ka price 1499 karo", "black hoodie"], (w) => w.path === "/api/products/bh" && w.body.price === 1499],
    [["dragon polo ka stock 20 karo", "M"], (w) => w.body.variants[0].inventory === 20 && w.body.variants[1].inventory === 2],
    [["price badlo", "dragon polo", "1599"], (w) => w.path === "/api/products/polo" && w.body.price === 1599],
    [["order ARD-7-AB cancle karo", "out of stock"], (w) => w.body.reasonCode === "out_of_stock"],
  ]) {
    const a = open();
    let state;
    for (const line of talk) state = await a.ask(line);
    assert.ok(state.pending, talk.join(" > "));
    assert.equal(a.writes.length, 0);
    await a.ask(state.pending.actions[0].confirm || "haan");
    assert.ok(check(a.writes[0]), talk.join(" > "));
  }
});

test("a misspelt product name is asked about, and typing 'nahi' cancels", async () => {
  const a = open();
  agent.setAuto(`free-${n}`, true);
  assert.equal((await a.ask("drgon polo size M ka stock 20 karo")).pending, null);
  assert.match(a.last(), /Shayad/);
  assert.deepEqual(a.card().products.map((p) => p.name), ["Dragon Polo"]);
  await a.ask("black hoodie ka price 1499 karo");
  await a.ask("nahi");
  assert.equal(a.writes.length, 0);
});
