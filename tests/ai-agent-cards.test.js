// The cards on the AI Agent page: what they show, and what they and the brain must never see.
const test = require("node:test");
const assert = require("node:assert/strict");
const agent = require("../services/ai-agent/agent");
const { createApi } = require("../services/ai-agent/api-client");

const SECRETS = ["9876543210", "asha@secret.in", "12 Secret Street", "Near Temple", "395007", "pay_SECRET", "order_SECRET", "asha@upi", "Surat"];
const PHOTO = "https://res.cloudinary.com/x/image/upload/v1/main.png";

let n = 0;
const open = () => {
  const products = Array.from({ length: 3 }, (_, i) => ({
    id: `p${i}`, slug: `p${i}`, name: ["Black Hoodie", "Red Tee", "Dragon Polo"][i], price: "1299.00", mrp: "1999.00", best_price: "1299.00", inventory: 5, tags: "",
    supplier_phone: "9876543210",
    images: i === 2 ? [] : [{ image_url: "https://res.cloudinary.com/x/image/upload/v1/back.png", is_primary: 0 }, { image_url: PHOTO, is_primary: 1 }],
    variants: [{ id: `v${i}`, size: "M", color: "Black", inventory: 2 }, { id: `w${i}`, size: "L", color: "Black", inventory: 0 }],
  }));
  const order = {
    id: "o1", order_number: "ARD-7-AB", status: "Processing", payment_method: "Online", payment_status: "Paid", total_amount: "1299.00", created_at: new Date().toISOString(),
    shipping_name: "Asha", shipping_phone: "9876543210", phone: "9876543210", customer_email: "asha@secret.in", email: "asha@secret.in",
    shipping_address: "12 Secret Street", shipping_address_line2: "Near Temple", shipping_pincode: "395007", shipping_city: "Surat",
    payment_id: "pay_SECRET", razorpay_payment_id: "pay_SECRET", razorpay_order_id: "order_SECRET", refund_upi: "asha@upi",
    items: [{ product_name: "Black Hoodie", size: "M", quantity: 2, customer_email: "asha@secret.in" }],
  };
  const analytics = {
    range: { from: "2026-12-23", to: "2026-12-29" }, summary: { revenue: 5000, orders: 4, averageOrderValue: 1250, cancelled: 1, topCustomerEmail: "asha@secret.in" },
    topProducts: [{ id: "p0", name: "Black Hoodie", image: PHOTO, units: 3, revenue: 3897, buyer_phone: "9876543210" }],
  };
  const writes = [];
  const user = `cards-${(n += 1)}`;
  const ctx = {
    fetchImpl: () => assert.fail("no AI call in the free mode"),
    api: createApi({ fetchImpl: async (address, o) => {
      const path = new URL(address).pathname;
      if (o.method !== "GET") writes.push({ method: o.method, path });
      const p = products.find((x) => path === `/api/products/${x.id}`);
      const data = p ? { product: p } : path === "/api/products" ? { products, totalPages: 1 } : path === "/api/orders/admin/all" ? { orders: [order] } : path === "/api/admin/analytics" ? { data: analytics } : path === "/api/admin/alerts" ? { alerts: [{ title: "2 sizes low", email: "asha@secret.in" }] } : {};
      return { ok: true, status: 200, json: async () => structuredClone(data) };
    } }),
  };
  const settle = async () => (await agent._sessions.get(user).done, agent.getState(user));
  return { writes, user, ctx, settle, session: () => agent._sessions.get(user), ask: async (t, extra) => (agent.sendMessage(user, t, ctx, extra), settle()) };
};
const cards = (state) => state.log.filter((e) => e.card).map((e) => e.card);
const free = (t) => {
  const key = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  t.after(() => key !== undefined && (process.env.ANTHROPIC_API_KEY = key));
};

test("private customer and payment fields never appear in any card", async (t) => {
  free(t);
  const a = open();
  for (const line of ["products dikhao", "aaj ke orders dikhao", "is hafte ki sale batao", "black hoodie dikhao"]) await a.ask(line);
  const state = agent.getState(a.user);
  assert.deepEqual(cards(state).map((c) => c.type), ["products", "orders", "sales", "products"]);
  const sent = JSON.stringify(state);
  for (const secret of SECRETS) assert.ok(!sent.includes(secret), secret);
  assert.deepEqual(Object.keys(cards(state)[1].orders[0]).sort(), ["customer", "items", "orderNumber", "payment", "paymentStatus", "placedAt", "status", "total"]);
});

test("cards carry the primary photo, prices, stock per size and sales numbers", async (t) => {
  free(t);
  const a = open();
  for (const line of ["products dikhao", "is hafte ki sale batao"]) await a.ask(line);
  const [products, sales] = cards(agent.getState(a.user));
  assert.deepEqual(products.products[0], { slug: "p0", name: "Black Hoodie", image: PHOTO, price: 1299, mrp: 1999, sizes: [{ size: "M", color: "Black", stock: 2 }, { size: "L", color: "Black", stock: 0 }] });
  assert.equal(products.products[2].image, null, "no photo is an honest null");
  assert.deepEqual([sales.revenue, sales.orders, sales.topProducts[0].units, sales.alerts[0]], [5000, 4, 3, "2 sizes low"]);
});

test("the brain never reads card data", async (t) => {
  free(t);
  const a = open();
  await a.ask("products dikhao");
  const chat = JSON.stringify(a.session().messages);
  assert.ok(chat.includes("Black Hoodie"));
  assert.ok(!chat.includes("cloudinary") && !chat.includes('"card"'));
});

test("a product change shows that product's photo on the Yes / No card, and no lookup cards", async (t) => {
  free(t);
  for (const line of ["black hoodie ka price 1499 karo", "black hoodie size M ka stock 20 karo", "black hoodie delete karo"]) {
    const a = open();
    const state = await a.ask(line);
    assert.equal(state.pending.actions[0].image, PHOTO, line);
    assert.equal(cards(state).length, 0, line);
  }
});

test("only recent cards are kept", async (t) => {
  free(t);
  const a = open();
  for (let i = 0; i < 13; i += 1) await a.ask("products dikhao");
  assert.equal(cards(agent.getState(a.user)).length, 10);
});

test("danger actions cannot be approved by voice, by decision or by saying haan", async (t) => {
  free(t);
  for (const line of ["black hoodie delete karo", "order ARD-7-AB cancel karo, out of stock"]) {
    const a = open();
    const { pending } = await a.ask(line, { via: "voice" });
    assert.equal(pending.actions[0].danger, true);
    assert.throws(() => agent.decide(a.user, { id: pending.id, approve: true, via: "voice" }, a.ctx), (e) => e.statusCode === 403);
    for (const said of ["haan", "haan ji kar do", "confirm", "confirm delete", "confirm cancel", "confirm delete red tee", "confirm cancel 9 9 9 9", "delete karo", "hmm", ...(/^order/.test(line) ? ["cancel karo"] : [])]) {
      const still = await a.ask(said, { via: "voice" });
      assert.equal(still.pending?.id, pending.id, `${line} > ${said}`);
    }
    await a.ask("haan");
    const still = agent.getState(a.user);
    assert.equal(still.pending.id, pending.id, "the card stays open for the button");
    assert.match(still.log.at(-1).text, /confirm (delete Black Hoodie|cancel D 7 A B)/);
    assert.equal(a.writes.length, 0);
    agent.decide(a.user, { id: pending.id, approve: true }, a.ctx);
    await a.settle();
    assert.equal(a.writes.length, 1, "a click still works");
  }
});

test("voice may refuse a danger card and approve an ordinary one", async (t) => {
  free(t);
  const a = open();
  await a.ask("black hoodie delete karo");
  await a.ask("nahi", { via: "voice" });
  assert.equal(agent.getState(a.user).pending, null);
  assert.equal(a.writes.length, 0);
  await a.ask("black hoodie ka price 1499 karo", { via: "voice" });
  await a.ask("haan", { via: "voice" });
  assert.equal(a.writes.length, 1);
});
