// The guided "naya product add karo" talk, through the real agent against an in-memory shop.
const test = require("node:test");
const assert = require("node:assert/strict");
delete process.env.ANTHROPIC_API_KEY;
const agent = require("../services/ai-agent/agent");
const { createApi } = require("../services/ai-agent/api-client");
const { starts } = require("../services/ai-agent/new-product");

const PHOTO = { buffer: Buffer.from("photo"), mimetype: "image/jpeg", originalname: "front.jpg" };
let n = 0;
const open = ({ failFirst } = {}) => {
  const writes = [];
  const user = `new-${(n += 1)}`;
  let saved = null;
  const categories = [{ slug: "hoodies", name: "Hoodies" }, { slug: "t-shirts", name: "T-Shirts" }, { slug: "polo", name: "Polo" }];
  const ctx = {
    fetchImpl: () => assert.fail("no AI call"),
    api: createApi({ fetchImpl: async (address, o) => {
      const { pathname: path } = new URL(address);
      const ok = (data) => ({ ok: true, status: 200, json: async () => structuredClone(data) });
      if (o.method === "GET") return path === "/api/categories" ? ok({ categories }) : path === "/api/orders/admin/all" ? ok({ orders: [] }) : saved && path === `/api/products/${saved.id}` ? ok({ product: saved }) : path === "/api/products" ? ok({ products: [], totalPages: 1 }) : { ok: false, status: 404, json: async () => ({}) };
      const form = o.body instanceof FormData;
      const body = form ? { ...Object.fromEntries([...o.body].filter(([k]) => k !== "images")), variants: JSON.parse(o.body.get("variants")), images: o.body.getAll("images").map((f) => [f.name, f.type, f.size]) } : JSON.parse(o.body);
      writes.push({ method: o.method, path, body, type: o.headers["content-type"] });
      saved = { ...body, id: body.id };
      if (failFirst && writes.length === 1) return { ok: false, status: 400, json: async () => ({ success: false, message: "Photo upload failed." }) };
      return ok({ product: saved });
    } }),
  };
  const settle = async () => (await agent._sessions.get(user).done, agent.getState(user));
  const say = async (line) => (agent.sendMessage(user, line, ctx, { via: "voice" }), settle());
  const a = { user, ctx, writes, say, settle, draft: () => agent.getState(user).draft, state: () => agent.getState(user), photo: (k = 1) => agent.addPhotos(user, Array(k).fill(PHOTO)), last: () => agent.getState(user).log.filter((e) => e.type === "agent").at(-1)?.text };
  a.talk = async (lines) => { let s; for (const l of lines) s = l === "[photo]" ? a.photo() : await say(l); return s; };
  return a;
};
const FULL = ["Naya product add karo", "midnight hoodie", "hoodies", "chaudah sau ninyanve", "1999", "small medium large", "black", "das", "cotton fleece", "haan"];

test("adding and removing photos says how many there are now", async () => {
  const a = open();
  await a.talk(FULL);
  a.photo(2);
  assert.match(a.last(), /^2 photo lagi hai/);
  agent.removePhoto(a.user, a.draft().photos[0].id);
  assert.match(a.last(), /^1 photo lagi hai/);
  agent.removePhoto(a.user, a.draft().photos[0].id);
  assert.match(a.last(), /koi photo nahi/);
});

test("the complete talk makes one product, with its photos, only after haan", async () => {
  const a = open();
  const asks = [/naam/, /Kaunsi category\?.*1 Hoodies/, /Price kitna/, /MRP kitna/, /Kaunse size/, /Kaunsa colour/, /stock kitna/, /Fabric/, /Description ye rakhun/, /photo lagao/];
  for (const [i, line] of FULL.entries()) {
    await a.say(line);
    assert.match(a.last(), asks[i], line);
  }
  a.photo(2);
  const state = await a.say("ho gaya");
  assert.equal(a.writes.length, 0);
  const rows = Object.fromEntries(state.pending.actions[0].rows.map((r) => [r.label, r.to]));
  assert.deepEqual([rows.Price, rows.MRP, rows.Category, rows["Total stock"], rows["S / Black"], rows.Fabric, rows.Photos], ["₹1,499", "₹1,999", "Hoodies", "30", "10", "Cotton Fleece", "2"]);
  assert.match(rows.Description, /^Midnight Hoodie in black, made from cotton fleece\. Available in sizes S, M, L\.$/);
  await a.say("haan");
  assert.equal(a.writes.length, 1);
  const [w] = a.writes;
  assert.deepEqual([w.method, w.path, w.type, w.body.name, w.body.price, w.body.mrp, w.body.category_slug, w.body.images.length], ["POST", "/api/products", undefined, "Midnight Hoodie", "1499", "1999", "hoodies", 2]);
  assert.deepEqual(w.body.variants.map((v) => [v.size, v.color, v.inventory]), [["S", "Black", 10], ["M", "Black", 10], ["L", "Black", 10]]);
  assert.equal(a.draft(), null);
  assert.match(a.last(), /Midnight Hoodie ab shop par live hai/);
});

test("facts already said are not asked again", async () => {
  const a = open();
  await a.say("Naya product add karo, Fire Polo, category polo, price 999, MRP 1499, size M L XL, colour black aur white, stock 5");
  assert.match(a.last(), /Fabric/);
  const d = a.draft();
  assert.deepEqual([d.name, d.category, d.price, d.mrp, d.sizes, d.colours, d.stock.length, d.stock[5].stock], ["Fire Polo", "Polo", 999, 1499, ["M", "L", "XL"], ["Black", "White"], 6, 5]);
  const b = open();
  await b.talk(["naya product add karo", "Two Tigers price 1299"]);
  assert.deepEqual([b.draft().name, b.draft().price], ["Two Tigers", 1299]);
});

test("change, back, skip and a correction work in the middle", async () => {
  const a = open();
  await a.talk(["naya product banao", "blackudi", "nahi, maine kaha Black Hoodie"]);
  assert.equal(a.draft().name, "Black Hoodie");
  await a.talk(["hoodies", "1499"]);
  await a.say("peeche jao");
  assert.match(a.last(), /Price kitna/);
  await a.talk(["1599", "mrp 1999", "S se XL tak"]);
  assert.deepEqual(a.draft().sizes, ["S", "M", "L", "XL"]);
  await a.say("price badlo");
  assert.match(a.last(), /Price kitna/);
  await a.say("1699");
  assert.match(a.last(), /colour/);
  await a.talk(["kala", "S 10, M 20"]);
  assert.match(a.last(), /L, XL ka stock kitna/);
  await a.say("5");
  assert.deepEqual(a.draft().stock.map((s) => s.stock), [10, 20, 5, 5]);
  await a.talk(["skip", "skip"]);
  assert.match(a.last(), /photo/);
  assert.deepEqual([a.draft().fabric, a.draft().description, a.draft().price], [null, null, 1699]);
  a.photo();
  await a.say("ho gaya");
  const again = await a.say("price 1799 karo");
  assert.equal(again.pending.actions[0].rows[0].to, "₹1,799", "the card is made again with the new price");
  await a.say("naam badlo");
  assert.equal(a.state().pending, null);
  assert.equal((await a.say("Raat Hoodie")).pending.actions[0].title, "Add product Raat Hoodie");
  assert.equal(a.writes.length, 0);
});

test("each number of a list belongs to its size", async () => {
  const a = open();
  await a.talk(["naya product add karo", "Test Tee", "t shirts", "999", "same", "s m l", "black"]);
  assert.equal(a.draft().category, "T-Shirts");
  assert.equal(a.draft().mrp, 999);
  await a.say("paanch paanch das");
  assert.deepEqual(a.draft().stock.map((s) => s.stock), [5, 5, 10]);
  await a.say("size M ka stock 30 karo");
  assert.deepEqual(a.draft().stock.map((s) => s.stock), [5, 30, 10]);
});

test("cancelling midway, or saying nahi at the end, saves nothing", async () => {
  for (let stop = 1; stop <= FULL.length; stop += 1) {
    const a = open();
    await a.talk(FULL.slice(0, stop));
    await a.say("cancel");
    assert.equal(a.draft(), null, `after "${FULL[stop - 1]}"`);
    assert.match(a.last(), /nahi banaya/);
    assert.equal(a.writes.length, 0);
  }
  const a = open();
  await a.talk([...FULL, "[photo]", "ho gaya", "nahi"]);
  assert.equal(a.state().pending, null);
  assert.ok(a.draft(), "the draft stays, to change something");
  assert.match(a.last(), /Kya badalna hai/);
  await a.say("cancel");
  assert.equal(a.draft(), null);
  assert.equal(a.writes.length, 0);
});

test("no photo means no product, unless it is said clearly", async () => {
  const a = open();
  await a.talk(FULL);
  for (const line of ["ho gaya", "haan", "skip", "aage", "nahi"]) {
    assert.equal((await a.say(line)).pending, null, line);
    assert.match(a.last(), /bina photo ke/, line);
  }
  const state = await a.say("bina photo ke banao");
  assert.match(state.pending.actions[0].note, /without a photo/);
  await a.say("haan");
  assert.equal(a.writes.length, 1);
  assert.equal(a.writes[0].body.price, 1499);
});

test("unclear or impossible answers are asked again", async () => {
  const a = open();
  await a.talk(["naya product add karo", "Test Tee"]);
  await a.say("jackets");
  assert.match(a.last(), /nahi mili.*1 Hoodies/);
  await a.talk(["doosra", "sasta wala"]);
  assert.match(a.last(), /Price kitna/);
  await a.say("999 ya 1099");
  assert.equal(a.draft().price, null);
  await a.talk(["999", "500"]);
  assert.match(a.last(), /kam nahi ho sakta/);
  assert.equal(a.draft().mrp, null);
  await a.say("skip");
  assert.equal(a.draft().mrp, 999);
  await a.say("skip");
  assert.match(a.last(), /zaroori/);
});

test("other shop questions do not end up in the draft", async () => {
  const a = open();
  await a.talk(["naya product add karo", "orders dikhao"]);
  assert.equal(a.draft().name, null);
  await a.say("Test Tee");
  assert.equal(a.draft().name, "Test Tee");
  await a.say("naya product add karo");
  assert.match(a.last(), /Test Tee.*adhura/);
  await a.say("hoodies");
  assert.match(a.last(), /Price/);
  agent.reset(a.user);
  assert.equal(a.draft().name, "Test Tee", "a new chat keeps the draft");
});

test("a try that saved only half is finished, never doubled", async () => {
  const a = open({ failFirst: true });
  await a.talk([...FULL, "[photo]", "ho gaya", "haan"]);
  assert.ok(a.draft(), "the draft is kept after a failure");
  await a.say("haan");
  await a.say("haan");
  assert.deepEqual(a.writes.map((w) => w.method), ["POST", "PUT"]);
  assert.equal(a.writes[1].path, `/api/products/${a.writes[0].body.id}`);
  assert.equal(a.draft(), null);
});

test("photos belong to one admin and a limit", () => {
  const a = open();
  assert.throws(() => a.photo(), (e) => e.statusCode === 409);
  agent.sendMessage(a.user, "naya product add karo", a.ctx);
  return a.settle().then(() => {
    const { draft } = a.photo(6);
    assert.throws(() => a.photo(), /6 photos/);
    assert.throws(() => agent.getPhoto("someone-else", draft.photos[0].id), (e) => e.statusCode === 404);
    assert.equal(agent.getPhoto(a.user, draft.photos[0].id).type, "image/jpeg");
    assert.ok(!JSON.stringify(a.state()).includes("front.jpg"));
    assert.equal(agent.removePhoto(a.user, draft.photos[0].id).draft.photos.length, 5);
  });
});

test("what starts the talk, and what does not", () => {
  for (const t of ["naya product add karo", "Nayi product jodo", "ek naya product banana hai", "new product", "add a new product", "product add karo", "mujhe naya product add karna hai"]) assert.ok(starts(t), t);
  for (const t of ["products dikhao", "naye products dikhao", "product ko trending karo", "naya product ka price 999 karo", "black hoodie mein size XL add karo", "naya coupon banao"]) assert.ok(!starts(t), t);
});

test("a new product never sends null for a column that must have a value, with or without photos", async () => {
  const tool = require("../services/ai-agent/tools").TOOLS.find((t) => t.name === "create_product");
  const input = { name: "Plain Tee", price: 1200, mrp: 1300, sizes: [{ size: "M", color: "Black", stock: 5 }] };
  const sent = [];
  const api = { post: async (_path, body) => { sent.push(body); return { product: { id: "x", name: "Plain Tee", variants: [], images: [] } }; } };
  await tool.run(api, input);
  await tool.run(api, input, { photos: [{ buffer: Buffer.from("x"), type: "image/png", name: "a.png" }] });
  for (const key of ["category_label", "fit", "fabric", "coverage", "tags"]) {
    assert.equal(sent[0][key], "", key);
    assert.equal(sent[1].get(key), "", `${key} with photos`);
  }
});
