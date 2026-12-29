// "Naya product add karo": a guided talk, one question at a time, that fills a draft. Nothing is saved
// until the summary card gets a Yes (agent.js); the product is then made by the normal create_product
// tool. Plain rules, no AI, so it works the same with and without a key.

const { closeTo, normalise } = require("./words");
const { heard, split, choiceNumber, answerWord } = require("./spoken");
const { trimmed, titled, sentence, sizesIn } = require("./brain-rules");

const list = (v) => (Array.isArray(v) ? v : []);
const flat = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const rupees = (v) => `₹${Number(v || 0).toLocaleString("en-IN")}`;

const STEPS = ["name", "category", "price", "mrp", "sizes", "colours", "stock", "fabric", "description", "photos"];
const OPTIONAL = new Set(["category", "mrp", "fabric", "description"]);
const LABELS = [
  ["description", /\b(?:description|discription|varnan)\b/], ["category", /\b(?:category|categories|categary)\b/], ["mrp", /\bm\.? ?r\.? ?p\b\.?/],
  ["price", /\b(?:price|prize|rate|daam|keemat|kimat)\b/], ["sizes", /\bsizes?\b/], ["colours", /\b(?:colou?rs?|rang)\b/], ["stock", /\b(?:stock|quantity|qty)\b/],
  ["fabric", /\b(?:fabric|material)\b/], ["photos", /\b(?:photos?|images?|tasveer)\b/], ["name", /\b(?:naam|name)\b/],
];
const START = /^(?:(?:mujhe|muje|chalo|please|ab|jarvis|haan)\s+)*(?:(?:ek|1|aur)\s+)*(?:(?:naya|nayi|naye|new)\s+products(?!\s+(?:mein|me|ko|ka|ki|ke)\b)(?:\s+(?:add|jodo|banao|daalo|dalo|lagao|create|karo|kar|do|karna|hai|chahiye))*|(?:add|create|banao)\s+(?:a\s+|ek\s+)?(?:(?:new|naya)\s+)?products(?!\s+(?:mein|me|ko|ka|ki|ke)\b)|products\s+(?:add|jodo|banao|daalo|dalo|create)(?:\s+(?:karo|kar|do|karna|hai))*)(?=\s|$|[,.])/;
const CANCEL = /^(?:product )?(?:cancel|rehne do|rahne do|chhod do|chod do|chhodo|band karo)(?: (?:karo|kar do|do))?$/;
const BACK = /^(?:go back|back|(?:wapas|vapas|peeche|piche|pichhe)(?: (?:jao|chalo|karo))?|(?:pichla|pichhla) sawal)$/;
const SKIP = /^(?:skip|aage|agla|next|chhodo aage|baad mein)(?: (?:karo|kar do|badho|chalo|jao))?$/;
const DONE = /^(?:ho gaya|hogaya|ho gayi|lag gayi|lag gaya|laga di|laga diya|done|bas|bas itni|itna hi|finish|complete)(?: hai)?$/;
const NO_PHOTO = /\b(?:bina|without)\s+(?:kisi\s+)?(?:photos?|images?)\b|\b(?:photos?|images?)\s+ke\s+bina\b/;
const CORRECTION = /^(?:(?:nahi|nahin|nai|no|are|arre|galat)[\s,.]+)*(?:maine|mene|main ne|mane|i)\s+(?:kaha|kha|bola|said)(?:\s+(?:tha|thi|ki|ke|that))*[\s,:]+(.+)$/i;
const COLOURS = { kala: "Black", kaala: "Black", kali: "Black", safed: "White", laal: "Red", lal: "Red", neela: "Blue", nila: "Blue", hara: "Green", peela: "Yellow", pila: "Yellow", gulabi: "Pink", bhura: "Brown", grey: "Grey", gray: "Grey" };
const SIZE_ORDER = ["XXS", "XS", "S", "M", "L", "XL", "XXL", "XXXL"];

const low = (text) => text.toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, " ").replace(/[.!?]+$/, "").trim();
const starts = (message) => {
  const t = normalise(low(message));
  return START.test(t) && !/\b(dikhao|kholo|kitne|kitna|kaunse)\b/.test(t);
};
/** "Nahi, maine kaha X" means X. */
const corrected = (message) => message.trim().match(CORRECTION)?.[1].trim() || message;

const create = () => ({ step: "name", last: null, fields: {}, stock: {}, photos: [], photosDone: false, noPhoto: false, offer: null });

// ---- what is still open ---------------------------------------------------------------------------

const keys = (f) => list(f.colours).flatMap((color) => list(f.sizes).map((size) => ({ color, size, key: `${color}|${size}` })));
const missingStock = (d) => keys(d.fields).filter((k) => d.stock[k.key] === undefined);
const isDone = (d, step) => {
  if (step === "photos") return d.photosDone && (d.photos.length > 0 || d.noPhoto);
  if (step === "stock") return keys(d.fields).length > 0 && !missingStock(d).length;
  return d.fields[step] !== undefined;
};
const nextStep = (d) => STEPS.find((s) => !isDone(d, s)) || "summary";

// ---- one answer for one field: { said } when it is set, { ask } when it has to be asked again --------

const numbersIn = (text) => [...heard(`price ${text}`).slice(6).replace(/(\d),(?=\d)/g, "$1").matchAll(/(?<![\w.-])(?:₹|rs\.?\s*)?(\d+)(?![\w.-])/gi)].map((m) => Number(m[1]));
const sizesFrom = (text) => {
  let t = ` ${heard(`size ${text}`).toLowerCase()} `.replace(/\bsml(xl)?(xxl)?\b/g, (_, xl, xxl) => ["s m l", xl, xxl].filter(Boolean).join(" ")).replace(/[,/]/g, " ");
  if (/\b(sab|sabhi|saare|all)\b/.test(t)) return ["S", "M", "L", "XL"];
  const range = t.match(/\b(xxs|xs|s|m|l|xl|xxl|xxxl)\s+(?:se|to)\s+(?:lekar\s+)?(xxs|xs|s|m|l|xl|xxl|xxxl)\b/);
  if (range) {
    const [a, b] = [range[1], range[2]].map((s) => SIZE_ORDER.indexOf(s.toUpperCase()));
    if (a < b) return SIZE_ORDER.slice(a, b + 1);
  }
  return sizesIn(t);
};
const coloursFrom = (text) =>
  trimmed(text.replace(/\b(colou?rs?|rang|mein|sirf|only)\b/gi, " ").replace(/\s+/g, " ")).split(/\s*,\s*|\s+(?:aur|and|or)\s+/i).map((c) => c.trim()).filter(Boolean)
    .map((c) => COLOURS[c.toLowerCase()] || titled(c.toLowerCase())).filter((c, i, all) => all.indexOf(c) === i);

const setStock = (d, text) => {
  const all = keys(d.fields);
  if (!all.length) return { ask: d.fields.sizes ? "Pehle colour batao. Kaunsa colour?" : "Pehle size batao. Kaunse size?", step: d.fields.sizes ? "colours" : "sizes" };
  if (/\b(minus|percent|kam|zyada)\b|(?<!\w)-\d/.test(text)) return { ask: "Kul stock ek number mein bolo." };
  const t = heard(`stock size ${text}`).slice(11).toLowerCase();
  const { sizes } = d.fields;
  const colours = d.fields.colours.filter((c) => t.includes(c.toLowerCase()));
  const forColours = colours.length === 1 ? colours : d.fields.colours;
  const put = (size, n) => forColours.forEach((c) => { d.stock[`${c}|${size}`] = n; });
  const unknown = sizesIn(t).filter((s) => !sizes.includes(s));
  if (unknown.length) return { ask: `Size ${unknown.join(", ")} is product mein nahi hai. Stock kitna rakhna hai?` };

  // "S ka 10, M ka 20" or "S aur M ka 10"
  const parts = [...t.matchAll(/((?:(?<![\w'-])(?:xxs|xs|s|m|l|xl|xxl|xxxl|[2-5]xl|free size)(?![\w'-])[\s,]*(?:aur|and|size|ka|ke|ki|mein|me|stock|=|:)?[\s,]*)+)(\d+)(?!\w)/g)];
  if (parts.length) {
    for (const p of parts) sizesIn(p[1]).forEach((s) => put(s, Number(p[2])));
  } else {
    if (sizesIn(t).length) return { ask: "Stock kitna rakhna hai? Ek number bolo." };
    // One word at a time, so that "paanch paanch paanch" is three numbers and not 555.
    const each = text.split(/[\s,]+/).map((w) => heard(`stock ${w}`).slice(6)).filter((w) => /^\d+$/.test(w)).map(Number);
    const whole = [...t.matchAll(/(?<![\w.])(\d+)(?![\w.])/g)].map((m) => Number(m[1]));
    if (sizes.length > 1 && each.length === sizes.length && !/\b(sau|hundred|hazaar|hazar|thousand)\b/.test(text.toLowerCase())) sizes.forEach((s, i) => put(s, each[i]));
    else if (whole.length === 1) {
      const open = missingStock(d).filter((k) => forColours.includes(k.color));
      (open.length ? open : all.filter((k) => forColours.includes(k.color))).forEach((k) => { d.stock[k.key] = whole[0]; });
    } else return { ask: "Stock kitna rakhna hai? Sab size ke liye ek number bolo, ya **S 10, M 20** jaise." };
  }
  return { said: `Stock ${stockText(d)}.` };
};
const stockText = (d) => {
  const { sizes = [], colours = [] } = d.fields;
  const have = keys(d.fields).filter((k) => d.stock[k.key] !== undefined);
  if (have.length === keys(d.fields).length && new Set(have.map((k) => d.stock[k.key])).size === 1) return `sab size mein ${d.stock[have[0].key]}`;
  return colours.flatMap((c) => sizes.filter((s) => d.stock[`${c}|${s}`] !== undefined).map((s) => `${colours.length > 1 ? `${c} ` : ""}${s} ${d.stock[`${c}|${s}`]}`)).join(", ");
};

const setField = async (d, step, text, api) => {
  const f = d.fields;
  if (step === "name") {
    const name = titled(trimmed(text.replace(/^\s*(?:iska|product ka|uska)?\s*(?:naam|name)\s+/i, "")));
    if (name.length < 2 || !/[a-z]/i.test(name)) return { ask: "Product ka naam kya hai?" };
    f.name = name.slice(0, 120);
    return { said: `Naam ${f.name}.` };
  }
  if (step === "category") {
    const all = list((await api.get("/api/categories")).categories);
    const said = flat(trimmed(text.replace(/\b(category|categories|wali|wala)\b/gi, " ")));
    const n = choiceNumber(text);
    const own = (c) => [flat(c.name), flat(c.slug)];
    const row = (n && all.at(n < 0 ? n : n - 1)) || all.find((c) => own(c).includes(said)) || all.find((c) => own(c).some((o) => o === `${said}s` || `${o}s` === said || closeTo(said, o)));
    if (!row) return { ask: `Ye category nahi mili. ${await question(d, "category", api)}` };
    Object.assign(f, { category: row.slug, categoryName: row.name });
    return { said: `Category ${row.name}.` };
  }
  if (step === "price" || step === "mrp") {
    const label = step === "price" ? "Price" : "MRP";
    if (step === "mrp" && f.price && /\b(same|wahi|vahi|barabar|price jitna|utna hi)\b/i.test(text)) f.mrp = f.price;
    else {
      const all = numbersIn(text);
      if (all.length !== 1 || !(all[0] > 0)) return { ask: `${label} kitna? Ek number bolo.` };
      if (step === "mrp" && f.price && all[0] < f.price) return { ask: `MRP price ${rupees(f.price)} se kam nahi ho sakta. MRP kitna?` };
      f[step] = all[0];
    }
    if (step === "price" && f.mrp && f.mrp < f.price) {
      delete f.mrp;
      return { said: `Price ${rupees(f.price)}, ye purane MRP se zyada hai.` };
    }
    return { said: `${label} ${rupees(f[step])}.` };
  }
  if (step === "sizes") {
    const said = sizesFrom(text);
    if (!said.length) return { ask: "Kaunse size? Jaise **S M L XL**." };
    const t = normalise(text.toLowerCase());
    const now = list(f.sizes);
    const next = now.length && /\b(hatao|hata|remove|delete|nikalo)\b/.test(t) ? now.filter((s) => !said.includes(s)) : now.length && /\b(add|jodo|bhi)\b/.test(t) ? [...new Set([...now, ...said])] : said;
    if (!next.length) return { ask: "Kam se kam ek size chahiye. Kaunse size?" };
    const rank = (s) => SIZE_ORDER.indexOf(s) + 1 || 99;
    f.sizes = next.sort((a, b) => rank(a) - rank(b));
    return { said: `Size ${f.sizes.join(", ")}.` };
  }
  if (step === "colours") {
    const colours = coloursFrom(text);
    if (!colours.length || colours.some((c) => c.length > 40 || /\d/.test(c))) return { ask: "Kaunsa colour? Jaise **Black** ya **Black aur White**." };
    f.colours = colours;
    return { said: `Colour ${colours.join(", ")}.` };
  }
  if (step === "stock") return setStock(d, text);
  if (step === "fabric") {
    const fabric = titled(trimmed(text));
    if (!fabric) return { ask: "Fabric kya hai? Ya **skip** bolo." };
    f.fabric = fabric.slice(0, 120);
    return { said: `Fabric ${f.fabric}.` };
  }
  if (step === "description") {
    f.description = sentence(text.trim()).slice(0, 2000);
    return { said: "Description likh liya." };
  }
  return { ask: "Upar photo wale box ko dabao, photo chuno. Phir **ho gaya** bolo." };
};

// ---- the questions ----------------------------------------------------------------------------------

// Only what the owner said is in it: no claims about quality that nobody made.
const offerFor = ({ fields: f }) => {
  const first = `${f.name}${f.colours ? ` in ${f.colours.join(" and ").toLowerCase()}` : ""}${f.fabric ? `, made from ${f.fabric.toLowerCase()}` : ""}.`;
  return `${first}${f.sizes ? ` Available in ${f.sizes.length > 1 ? "sizes" : "size"} ${f.sizes.join(", ")}.` : ""}`;
};
const question = async (d, step, api) => {
  if (step === "category") {
    const all = list((await api.get("/api/categories")).categories);
    return `Kaunsi category?${all.length ? ` ${all.map((c, i) => `${i + 1} ${c.name}`).join(", ")}.` : " Abhi koi category nahi hai, **skip** bolo."}`;
  }
  if (step === "stock") {
    const open = missingStock(d);
    const some = open.length && open.length < keys(d.fields).length;
    return some ? `${open.map((k) => (d.fields.colours.length > 1 ? `${k.color} ${k.size}` : k.size)).join(", ")} ka stock kitna?` : "Har size ka stock kitna? Ek number, ya **S 10, M 20** jaise.";
  }
  if (step === "description") {
    d.offer = offerFor(d);
    return `Description ye rakhun, ya apna bologe?\n“${d.offer}”\n**Haan** bolo, apna description bolo, ya **skip**.`;
  }
  return {
    name: "Product ka naam kya hai?", price: "Price kitna rakhna hai?", mrp: "MRP kitna? Ya **same** bolo.", sizes: "Kaunse size? Jaise **S M L XL**.", colours: "Kaunsa colour?",
    fabric: "Fabric kya hai? Ya **skip** bolo.",
    photos: d.photos.length ? `${d.photos.length} photo lagi hai. Aur lagao, ya **ho gaya** bolo.` : "Ab photo lagao, box ko dabao. Phir **ho gaya** bolo.",
  }[step];
};

// ---- labelled facts in one sentence: "Black Hoodie, price 1499, size S M L" ---------------------------

const labelled = (text) => {
  const t = text.toLowerCase();
  const found = [];
  for (const [key, re] of LABELS) {
    const m = t.match(re);
    if (m && !found.some((x) => m.index < x.end && m.index + m[0].length > x.at)) found.push({ key, at: m.index, end: m.index + m[0].length });
  }
  found.sort((a, b) => a.at - b.at);
  const parts = found.map((x, i) => ({ key: x.key, value: text.slice(x.end, found[i + 1]?.at ?? text.length).replace(/^[\s,:.-]+|[\s,]+$/g, "") }));
  return { before: found.length ? text.slice(0, found[0].at).replace(/[\s,]+$/, "").trim() : text, parts };
};
const bare = (value) => trimmed(value.replace(/^(?:ka|ki|ke|ko)\b/i, "").replace(/\b(?:badlo|badalna|badal|change|galat|phir se|dobara|wapas|bolo|batao)\b/gi, " ").trim());

/**
 * One sentence of the talk. Returns { text } to say, { cancelled } or { summary: true } when the card with
 * everything is due. `first`: the sentence that started it, which may already hold some answers.
 */
const turn = async (d, message, api, { first = false } = {}) => {
  let text = message.trim();
  const go = async (said = "") => {
    d.step = nextStep(d);
    return d.step === "summary" ? { summary: true } : { text: [said, await question(d, d.step, api)].filter(Boolean).join(" ") };
  };
  const goTo = async (step, said = "") => {
    d.step = step;
    if (step === "photos") d.photosDone = false;
    return { text: [said, await question(d, step, api)].filter(Boolean).join(" ") };
  };
  const apply = async (step, value) => {
    const result = await setField(d, step, value, api);
    if (result.ask) d.step = result.step || step;
    else d.last = step;
    return result;
  };

  if (first) {
    const lead = normalise(low(text)).match(START)?.[0].split(" ").length ?? 0;
    text = text.split(/\s+/).slice(lead).join(" ").replace(/^[\s,.]+/, "");
    if (!text) return go();
  } else {
    const fixed = text.match(CORRECTION)?.[1];
    if (fixed) {
      if (d.last) d.step = d.last;
      text = fixed.trim();
    }
  }
  const plain = low(text);
  const t = normalise(plain);
  const at = d.step;

  if (!first) {
    if (CANCEL.test(t) || CANCEL.test(plain)) return { cancelled: true };
    if (BACK.test(plain)) {
      const i = at === "summary" ? STEPS.length : STEPS.indexOf(at);
      return i > 0 ? goTo(STEPS[i - 1]) : { text: `Ye pehla sawal hai. ${await question(d, "name", api)}` };
    }
    if (/^(help|madad)$/.test(plain)) return { text: `Sawal ka jawab bolo, ya **price badlo**, **peeche jao**, **skip**, **cancel**.\n${at === "summary" ? "" : await question(d, at, api)}` };
    if (NO_PHOTO.test(plain)) {
      Object.assign(d, { noPhoto: true, photosDone: true });
      return go("Theek hai, bina photo ke.");
    }
    const yes = answerWord(text);
    if (at === "photos" && (DONE.test(plain) || SKIP.test(plain) || yes)) {
      if (d.photos.length && yes !== "no") {
        d.photosDone = true;
        return go();
      }
      return { text: "Abhi koi photo nahi lagi. Photo lagao, ya pakka ho to **bina photo ke banao** bolo." };
    }
    if (at === "description" && yes === "yes") {
      d.fields.description = d.offer;
      d.last = at;
      return go();
    }
    if (at === "description" && yes === "no") return { text: "Theek hai, apna description bolo, ya **skip**." };
    if (SKIP.test(plain) || (yes === "no" && OPTIONAL.has(at))) {
      if (isDone(d, at)) return go();
      if (!OPTIONAL.has(at)) return at === "summary" ? go() : { text: `Ye zaroori hai, skip nahi hoga. ${await question(d, at, api)}` };
      d.fields[at] = at === "mrp" ? d.fields.price : null;
      if (at === "mrp" && !d.fields.mrp) return goTo("price", "Pehle price batao.");
      return go(at === "mrp" ? `MRP ${rupees(d.fields.mrp)}.` : "");
    }
    if (yes) return at === "summary" ? (yes === "yes" ? go() : { text: "Theek hai, abhi nahi banaya. Kya badalna hai? Jaise **price badlo**, ya **cancel** bolo." }) : { text: await question(d, at, api) };
  }

  // Which facts carry their own label? In a name or a description a word like "size" may be just a word.
  const { before, parts } = labelled(text);
  const leads = parts.length > 0 && !before;
  const wantsChange = /\b(badlo|change|update)\b/.test(t);
  const counted = parts.some((p) => ["price", "mrp", "stock"].includes(p.key) && numbersIn(p.value).length) || parts.some((p) => p.key === "sizes" && sizesFrom(p.value).length);
  const asked = parts.length > 0 && (at === "description" ? leads && (wantsChange || counted) : first || at === "summary" || leads || wantsChange || counted);
  if (asked) {
    // "size S ka stock 10" is about stock once the sizes are known
    const stockOnly = d.fields.sizes && parts.some((p) => p.key === "stock") && parts.some((p) => p.key === "sizes");
    const facts = stockOnly ? [{ key: "stock", value: text.replace(/\b(?:stock|sizes?)\b/gi, " ") }] : parts;
    const said = [];
    const early = trimmed(before.replace(/^(?:iska|uska|product ka)\b/i, ""));
    if (early && !d.fields.name && facts[0].key !== "name") said.push((await apply("name", early)).said);
    for (const { key, value } of facts) {
      const own = bare(value);
      if (key === "photos") return goTo("photos", said.join(" "));
      if (!own) {
        if (key === "colours" && early && !said.length) { said.push((await apply(key, early)).said); continue; }
        if (first) continue;
        return goTo(key, said.join(" "));
      }
      const result = await apply(key, key === "sizes" || key === "stock" || key === "description" ? value : own);
      if (result.ask) return { text: [...said, result.ask].filter(Boolean).join(" ") };
      said.push(result.said);
    }
    return go(said.filter(Boolean).slice(0, 1).join(" "));
  }
  if (at === "summary") return { text: "Kya badalna hai? Jaise **price badlo** ya **naam badlo**. Sab sahi hai to **haan** bolo." };
  const result = await apply(at, text);
  return result.ask ? { text: result.ask } : go(result.said);
};

/** A sentence about the rest of the shop, said in the middle of the talk: the draft waits. */
const isOther = (d, message) => {
  const t = normalise(low(message));
  const words = split(t).length;
  if (/\b(dikhao|kholo)$/.test(t) && words <= 6) return true;
  if (d.step === "description" || CORRECTION.test(message)) return false;
  return /\b(orders?|coupons?|banners?|reviews?|returns|announcement)\b/.test(t) && /\b(karo|banao|delete|cancel|band|chalu|badlo|kitne)\b/.test(t);
};

/** The input of the create_product tool. */
const toInput = (d) => {
  const f = d.fields;
  return {
    name: f.name, price: f.price, mrp: f.mrp, ...(f.category ? { category_slug: f.category } : {}), ...(f.fabric ? { fabric: f.fabric } : {}), ...(f.description ? { description: f.description } : {}),
    sizes: keys(f).map((k) => ({ size: k.size, color: k.color, stock: d.stock[k.key] })),
  };
};
/** What the page draws as the live preview. */
const view = (d) =>
  d && {
    step: d.step, noPhoto: d.noPhoto, photos: d.photos.map((p) => ({ id: p.id })),
    name: d.fields.name || null, category: d.fields.categoryName || null, price: d.fields.price ?? null, mrp: d.fields.mrp ?? null, fabric: d.fields.fabric || null, description: d.fields.description || null,
    sizes: list(d.fields.sizes), colours: list(d.fields.colours), stock: keys(d.fields).map((k) => ({ size: k.size, color: k.color, stock: d.stock[k.key] ?? null })),
  };

module.exports = { starts, corrected, create, turn, isOther, toInput, view };
