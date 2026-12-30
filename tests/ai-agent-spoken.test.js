// Commands as a browser really writes down speech: number words, spoken sizes, no punctuation.
// An in-memory shop shaped like the real one (price equals MRP, long names); no database, no AI.
const test = require("node:test");
const assert = require("node:assert/strict");
delete process.env.ANTHROPIC_API_KEY;
const agent = require("../services/ai-agent/agent");
const { createApi } = require("../services/ai-agent/api-client");
const { spokenNumbers, spokenSizes, answerWord, choiceNumber } = require("../services/ai-agent/spoken");

let n = 0;
const open = () => {
  const make = (id, name, color, price = 1099, mrp = price) => ({
    id: `id-${id}`, slug: id, name, price: `${price}.00`, mrp: `${mrp}.00`, best_price: `${price}.00`, tags: "streetwear", rating: 0, review_count: 0, inventory: 20,
    variants: ["S", "M", "L", "XL", "XXL"].map((s) => ({ id: `${id}${s}`, size: s, color, inventory: 4 })),
  });
  const products = [
    make("dragon-guardian", "Dragon Guardian Oversized T-Shirt", "Black"), make("dragon-polo", "Dragon Oversized Polo", "Brown"),
    make("racing-black", "Racing Club Oversized T-Shirt", "Black"), make("racing-green", "Racing Club Oversized T-Shirt", "Green"),
    make("koi", "Koi Oversized Polo", "Cream", 999, 1499),
  ];
  const writes = [];
  const user = `spoken-${(n += 1)}`;
  const ctx = {
    fetchImpl: () => assert.fail("the free mode must never call an AI service"),
    api: createApi({ fetchImpl: async (url, o) => {
      const path = decodeURIComponent(new URL(url).pathname);
      if (o.method !== "GET") writes.push({ method: o.method, path, body: o.body && JSON.parse(o.body) });
      const p = products.find((x) => [x.id, x.slug].some((k) => path === `/api/products/${k}`));
      return { ok: true, status: 200, json: async () => structuredClone(p ? { product: p } : { products, totalPages: 1 }) };
    } }),
  };
  const say = async (...lines) => {
    for (const line of lines) {
      agent.sendMessage(user, line, ctx, { via: "voice" });
      await agent._sessions.get(user).done;
    }
    return agent.getState(user);
  };
  return { writes, say, last: () => agent.getState(user).log.at(-1).text, card: () => agent.getState(user).log.filter((e) => e.card).at(-1)?.card, rows: (s) => Object.fromEntries(s.pending.actions[0].rows.map((r) => [r.label, r.to])) };
};

test("spoken numbers become digits", () => {
  for (const [said, wanted] of [
    ["price fourteen ninety nine karo", "price 1499 karo"], ["price fourteen ninety-nine", "price 1499"], ["price chaudah sau ninyanve karo", "price 1499 karo"],
    ["price chauda so ninyanave", "price 1499"], ["price one thousand four hundred and ninety nine", "price 1499"], ["price ek hazaar chaar sau ninyanve", "price 1499"],
    ["price 14 99 karo", "price 1499 karo"], ["price 14 sau 99", "price 1499"], ["price 1 thousand 500", "price 1500"], ["price one four nine nine", "price 1499"], ["price 1 4 9 9", "price 1499"],
    ["price nau sau ninyanve", "price 999"], ["price dedh hazaar", "price 1500"], ["price dhai sau", "price 250"], ["price sadhe paanch sau", "price 550"], ["price sava do sau", "price 225"],
    ["price nineteen hundred", "price 1900"], ["price do hazaar", "price 2000"], ["stock bees karo", "stock 20 karo"], ["stock pachees", "stock 25"], ["stock do karo", "stock 2 karo"],
    ["stock bees kar do", "stock 20 kar do"], ["price 1499 kar do", "price 1499 kar do"], ["bees stock karo", "20 stock karo"],
    ["mrp do hazaar aur price chaudah sau ninyanve", "mrp 2000 aur price 1499"], ["two tigers ka stock bees karo", "two tigers ka stock 20 karo"],
    // unclear stays unclear: two numbers, never a made-up one
    ["price teen chaar sau", "price 3 400"], ["price 1299 1499", "price 1299 1499"], ["price 999", "price 999"], ["two tigers dikhao", "two tigers dikhao"],
    ["order KOV-14-99 dikhao", "order KOV-14-99 dikhao"],
  ]) assert.equal(spokenNumbers(said), wanted, said);
});

test("spoken sizes become the shop's sizes", () => {
  for (const [said, wanted] of [
    ["size medium ka stock", "size m ka stock"], ["double xl ka stock", "xxl ka stock"], ["double extra large stock", "xxl stock"], ["double excel ka stock", "xxl ka stock"], ["triple xl stock", "xxxl stock"],
    ["extra large stock", "xl stock"], ["2 xl stock", "xxl stock"], ["2xl stock", "xxl stock"], ["x l ka stock", "xl ka stock"], ["large size stock", "l size stock"], ["size em ka stock", "size m ka stock"],
    ["large logo tee dikhao", "large logo tee dikhao"],
  ]) assert.equal(spokenSizes(said), wanted, said);
});

test("a spoken price change reaches the save, in every way of saying it", async () => {
  for (const said of [
    "dragon guardian ka price fourteen ninety nine karo", "dragon guardian ka price chaudah sau ninyanve kar do", "Dragon Guardian ka price 1,499 rupees kar dijiye",
    "dragon guardian oversized t shirt ka rate 1499 rupaye kar dena", "please change the price of dragon guardian to 1499", "dragon guardian ka daam ₹1,499 set kar do please",
  ]) {
    const a = open();
    const state = await a.say(said);
    assert.ok(state.pending, `${said} > ${a.last()}`);
    assert.equal(a.rows(state).Price, "₹1,499", said);
    assert.equal(a.writes.length, 0);
    await a.say("haan ji kar do");
    assert.equal(a.writes.length, 1, said);
    assert.equal(a.writes[0].path, "/api/products/id-dragon-guardian");
    assert.equal(a.writes[0].body.price, 1499);
    assert.match(a.last(), /Ho gaya/);
  }
});

test("a product without a discount keeps MRP equal to the price; with one, the MRP is asked", async () => {
  const a = open();
  assert.equal(a.rows(await a.say("dragon guardian ka price 1499 karo")).MRP, "₹1,499");
  const b = open();
  assert.equal(a.rows(await b.say("dragon guardian ka price 999 karo")).MRP, undefined, "a lower price is a discount: MRP stays");
  const c = open();
  assert.equal((await c.say("koi ka price 1999 karo")).pending, null);
  assert.match(c.last(), /MRP kitna/);
  const state = await c.say("do hazaar paanch sau");
  assert.deepEqual([a.rows(state).Price, a.rows(state).MRP], ["₹1,999", "₹2,500"]);
  assert.equal(c.writes.length, 0);
});

test("spoken size and stock change exactly one size", async () => {
  for (const [said, index] of [["dragon guardian size medium ka stock bees karo", 1], ["dragon guardian double XL ka stock 20 kar do", 4], ["dragon guardian mein 2 XL ka stock bees kar do", 4]]) {
    const a = open();
    assert.ok((await a.say(said)).pending, `${said} > ${a.last()}`);
    await a.say("haan");
    assert.deepEqual(a.writes[0].body.variants.map((v) => v.inventory), [4, 4, 4, 4, 4].map((v, i) => (i === index ? 20 : v)), said);
  }
});

test("an unclear product is picked by number, by place or by name", async () => {
  for (const [answer, slug] of [["pehla wala", "racing-black"], ["number two", "racing-green"], ["doosra", "racing-green"], ["2", "racing-green"], ["number to", "racing-green"], ["green wala", "racing-green"], ["last wala", "racing-green"]]) {
    const a = open();
    assert.equal((await a.say("racing club ka price 1499 karo")).pending, null);
    assert.match(a.last(), /Kaunsa product\?/);
    assert.equal(a.card().numbered, true);
    assert.ok((await a.say(answer)).pending, `${answer} > ${a.last()}`);
    await a.say("haan");
    assert.equal(a.writes[0].path, `/api/products/id-${slug}`, answer);
  }
  const a = open();
  await a.say("racing club ka price 1499 karo", "number seven");
  assert.match(a.last(), /Kaunsa product\?/);
  await a.say("pehla");
  assert.ok((await a.say("haan")).log && a.writes.length === 1, "a wrong number is asked again");
});

test("the chosen product is remembered through the next question", async () => {
  const a = open();
  await a.say("racing club ka stock bees karo", "doosra wala");
  assert.match(a.last(), /Kaunsa size\?/);
  await a.say("medium");
  await a.say("haan");
  assert.equal(a.writes[0].path, "/api/products/id-racing-green");
  assert.equal(a.writes[0].body.variants[1].inventory, 20);
});

test("one likely match is confirmed with a plain haan, then still needs the Yes card", async () => {
  const a = open();
  await a.say("dragn gardian ka price 1499 karo");
  assert.match(a.last(), /Kaunsa product\?/);
  const state = await a.say("haan");
  assert.ok(state.pending, a.last());
  assert.equal(a.writes.length, 0);
});

test("words that are not an answer leave the card open and change nothing", async () => {
  const a = open();
  await a.say("dragon guardian ka price 1499 karo");
  for (const noise of ["hmm", "haan nahi", "kya bola", "haan matlab woh"]) {
    const state = await a.say(noise);
    assert.ok(state.pending, noise);
    assert.match(a.last(), /haan.*nahi/i, noise);
  }
  assert.equal(a.writes.length, 0);
  await a.say("haan bilkul");
  assert.equal(a.writes.length, 1);

  const b = open();
  await b.say("dragon guardian ka price 1499 karo", "nahi rehne do");
  assert.equal(b.writes.length, 0);
  assert.match(b.last(), /kuch nahi badla/);
  const c = open();
  const next = await c.say("dragon guardian ka price 1499 karo", "dragon polo ka price 1299 karo");
  assert.equal(next.pending.actions[0].title, "Change Dragon Oversized Polo", "a new command replaces the old card");
  assert.equal(c.writes.length, 0);
});

test("yes, no and choices are read strictly", () => {
  for (const t of ["haan", "Haan ji.", "ha kar do", "yes please", "ok", "theek hai", "haan sahi hai kar do", "bilkul", "confirm"]) assert.equal(answerWord(t), "yes", t);
  for (const t of ["nahi", "No", "nahi mat karo", "rehne do", "cancel", "cancel karo", "nahi ji"]) assert.equal(answerWord(t), "no", t);
  for (const t of ["haan nahi", "haan products dikhao", "ok 1599", "", "hai", "karo price"]) assert.equal(answerWord(t), null, t);
  for (const [t, want] of [["pehle wala", 1], ["the first one", 1], ["number 3", 3], ["teesra wala karo", 3], ["ek", 1], ["dragon", null], ["1499", null], ["price 2", null], ["aakhri", -1]]) assert.equal(choiceNumber(t), want, t);
});

test("\"product badalna hai\" asks which product and what, then makes the change", async () => {
  const body = async (...lines) => {
    const a = open();
    const s = await a.say(...lines);
    assert.ok(s.pending, `${lines.join(" > ")}: ${a.last()}`);
    await a.say("haan");
    return a.writes.at(-1);
  };
  const shown = open();
  await shown.say("dragon guardian dikhao", "product badalna hai");
  assert.match(shown.last(), /^Dragon Guardian Oversized T-Shirt mein kya badalna hai\?/);
  for (const start of ["product badalna hai", "product edit karna hai", "isko change karna hai", "mujhe product update karna hai"]) {
    const w = await body("dragon guardian dikhao", start, "price", "1499");
    assert.deepEqual([w.path, w.body.price], ["/api/products/id-dragon-guardian", 1499], start);
  }
  assert.equal((await body("dragon guardian dikhao", "product badalna hai", "price chaudah sau ninyanve")).body.price, 1499);
  assert.equal((await body("koi polo badalna hai", "naam badlo", "Koi Fish Polo")).body.name, "Koi Fish Polo");
  assert.equal((await body("koi polo edit karo", "fabric cotton")).body.fabric, "Cotton");
  assert.equal((await body("koi polo edit karo", "best seller")).body.best_seller, true);

  const none = open();
  await none.say("product badalna hai");
  assert.match(none.last(), /^Kaunsa product\?/);
  await none.say("racing club", "doosra");
  assert.match(none.last(), /mein kya badalna hai\?/);
  await none.say("mrp 1999", "haan");
  assert.deepEqual([none.writes[0].path, none.writes[0].body.mrp], ["/api/products/id-racing-green", 1999]);

  const stock = open();
  await stock.say("dragon guardian dikhao", "product badalna hai", "stock", "bees", "medium", "haan");
  assert.equal(stock.writes[0]?.body.variants[1].inventory, 20, stock.last());

  const other = await body("dragon guardian dikhao", "product badalna hai", "dragon polo", "price 1299");
  assert.equal(other.path, "/api/products/id-dragon-polo");
  const full = await body("dragon guardian dikhao", "product badalna hai", "dragon polo ka price 1299 karo");
  assert.equal(full.path, "/api/products/id-dragon-polo");

  const photo = open();
  await photo.say("dragon guardian dikhao", "product badalna hai", "photo");
  assert.match(photo.last(), /Photo awaaz se nahi badalti/);
  const size = open();
  await size.say("dragon guardian dikhao", "product badalna hai", "size");
  assert.match(size.last(), /size XXL add karo/);
  const no = open();
  await no.say("dragon guardian dikhao", "product badalna hai", "nahi");
  assert.equal(no.writes.length, 0);
});
