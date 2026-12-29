// The free brain's rules for everything beyond product price, stock and labels: product texts, sizes,
// orders, coupons, categories, banners, Featured Drops, reviews, returns, settings, and which admin
// page to open. Each rule returns a step like basic-brain.js ({ reply }, { call } or { find, then }),
// or null when the sentence is about something else.
//
// A question is answered by the next sentence. basic-brain.js joins the two: " ; answer" for a short
// fact, " :: answer" when the words are to be kept exactly as they were said.

const { closeTo, normalise } = require("./words");
const { heard, split, spelledCodes, choiceNumber, sizeKey } = require("./spoken");
const reasons = require("../../utils/reasons");

const list = (v) => (Array.isArray(v) ? v : []);
const reply = (text) => ({ reply: text });
const call = (name, input = {}) => ({ call: [name, input] });
const rupees = (v) => `₹${Number(v || 0).toLocaleString("en-IN")}`;
const flat = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9]/g, "");

const OFF = /\b(off|band|hatao|disable|stop)\b/;
const ON = /\b(on|chalu|enable|start)\b/;
const REMOVE = /\b(delete|hatao|hata|remove|nikalo|nikal)\b/;
const CHANGE = /\b(karo|set|change|badlo|badal|badle|update|delete|hatao|hata|remove|nikalo|band|chalu|on|off|cancel|banao|add|jodo|rakho|likho|lao|approve|reject|hide|unhide)\b/;

// ---- the words the owner wants kept --------------------------------------------------------------

const LEAD = /^(?:ko|ka|ki|ke|to|mein|me|main|se|is|ye|yeh|naya|nayi|new|badal ?kar|badal ?ke|change kar ?ke|change|badlo|set|likho|likh do|[:,-])\s+/i;
const TAIL = /\s*(?:\b(?:set|update|change|karo|kar|do|de|rakho|rakh|badlo|badal|badalna|badalni|badaldo|karna|chahiye|dikhao|batao|bana|banao|please|pls|dijiye|dena|add|laga|lagao|likho|likh|hai|ji)\b|[.!])\s*$/i;
const trimmed = (text) => {
  let v = ` ${text} `.trim();
  for (let i = 0; i < 6 && LEAD.test(`${v} `); i += 1) v = `${v} `.replace(LEAD, "").trim();
  for (let i = 0; i < 8 && TAIL.test(v); i += 1) v = v.replace(TAIL, "").trim();
  return v;
};
const titled = (v) => (/[A-Z]/.test(v) ? v : /\d/.test(v) ? sentence(v) : v.replace(/\b[a-z]/g, (c) => c.toUpperCase()));
const sentence = (v) => v.charAt(0).toUpperCase() + v.slice(1);
const spokenEmail = (v) => v.toLowerCase().replace(/\s*(?:\bat the rate\b|\bat\b|@)\s*/, "@").replace(/\s+dot\s+/g, ".").replace(/\s+/g, "");

// ---- dates -------------------------------------------------------------------------------------------

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const indiaDay = (offset = 0) => new Date(Date.now() + 5.5 * 3600e3 + offset * 864e5).toISOString().slice(0, 10);
const real = (y, m, d) => {
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? date.toISOString().slice(0, 10) : null;
};
/** { iso, text } for "31-01-2027", "31 january", "10 din", "2 hafte", "kal"; null when there is none. */
const dateIn = (t) => {
  let hit = t.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/);
  if (hit) return { iso: real(+hit[1], +hit[2], +hit[3]), text: hit[0] };
  hit = t.match(/\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})\b/);
  if (hit) return { iso: real(+hit[3], +hit[2], +hit[1]), text: hit[0] };
  hit = t.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?(?:,?\s+(\d{4}))?/) || null;
  if (!hit) {
    const us = t.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{1,2})(?:st|nd|rd|th)?\b(?:,?\s+(\d{4}))?/);
    if (us) hit = [us[0], us[2], us[1], us[3]];
  }
  if (hit) {
    const m = MONTHS.indexOf(hit[2]) + 1;
    if (hit[3]) return { iso: real(+hit[3], m, +hit[1]), text: hit[0] };
    const year = Number(indiaDay().slice(0, 4));
    const soon = real(year, m, +hit[1]);
    return { iso: soon && soon >= indiaDay() ? soon : real(year + 1, m, +hit[1]), text: hit[0] };
  }
  hit = t.match(/\b(\d{1,3})\s+(din|days?|hafte|mahine)\b/);
  if (hit) return { iso: indiaDay(Number(hit[1]) * (/^(din|day)/.test(hit[2]) ? 1 : hit[2] === "hafte" ? 7 : 30)), text: hit[0] };
  return null;
};

// ---- one of a list ("banner 2", "summer wala banner", the one just pointed at) ---------------------------

const KINDS = {
  banner: { tool: "list_banners", rows: (d) => list(d), id: (r) => r.id, name: (r) => r.name || r.title || "" },
  drop: { tool: "list_drops", rows: (d) => list(d), id: (r) => r.id, name: (r) => `${r.title || ""} ${r.name || ""}` },
  review: { tool: "list_reviews", rows: (d) => list(d?.reviews), id: (r) => r.id, name: () => "" },
  return: { tool: "list_returns", rows: (d) => list(d?.returns), id: (r) => r.id, name: () => "", code: (r) => r.orderNumber },
  coupon: { tool: "list_coupons", rows: (d) => list(d), id: (r) => r.code, name: (r) => r.code },
  category: { tool: "list_categories", rows: (d) => list(d), id: (r) => r.slug, name: (r) => r.name },
};
// The exact row that was pointed at. Written as plain hex so that no rule reads a word inside it.
const idToken = (kind, id) => `${kind} id:x${Buffer.from(String(id)).toString("hex")}`;
const idIn = (t) => {
  const hex = t.match(/\bid:x([0-9a-f]+)\b/i)?.[1];
  return hex ? Buffer.from(hex, "hex").toString() : null;
};
const numberFor = (t, kind) => {
  const near = t.match(new RegExp(`\\b${kind}s?\\s+(?:number\\s+|no\\s+)?(\\d{1,2})\\b`))?.[1] || t.match(/\bnumber\s+(\d{1,2})\b/)?.[1];
  if (near) return Number(near);
  const place = t.match(/\b(\S+)\s+(?:wala|wale|wali|number|banners?|drops?|reviews?|returns?|coupons?|category)\b/)?.[1];
  const n = place && !/^\d/.test(place) ? choiceNumber(place) : null;
  return n;
};
const PLAIN = new Set("ko ka ki ke se mein me main par pe the of to a karo kar do de set change badlo badal update band chalu on off hatao delete dikhao kholo wala wale wali banner banners drop drops coupon coupons category categories naam name link title price mrp stock size number id live draft end ended khatam add lao rakho homepage aur is wo woh ye yeh please percent discount code approve reject hide unhide review reviews return returns".split(" "));

const oneOf = (kind, t, then, from = {}) => {
  const { tool, rows, id, name, code } = KINDS[kind];
  return { find: [tool, from], then: (data) => {
    const all = rows(data);
    if (!all.length) return reply(`Abhi koi ${kind} nahi hai.`);
    const wanted = idIn(t);
    if (wanted) {
      const row = all.find((r) => String(id(r)).toLowerCase() === wanted.toLowerCase());
      return row ? then(row) : reply(`Wo ${kind} ab nahi mila. List dobara kholo.`);
    }
    const n = numberFor(t, kind);
    if (n) {
      const row = all.at(n < 0 ? n : n - 1);
      return row ? then(row) : reply(`Kaunsa ${kind}? Sirf ${all.length} hain, 1 se ${all.length} tak number bolo.`);
    }
    if (code) {
      const said = spelledCodes(t).filter((c) => c.length >= 4);
      const hits = all.filter((r) => said.some((c) => flat(code(r)).endsWith(c.toLowerCase())));
      if (hits.length === 1) return then(hits[0]);
    }
    const words = split(t).filter((w) => !PLAIN.has(w) && !/^\d+$/.test(w));
    const named = all.filter((r) => {
      const own = split(name(r));
      return own.length && words.length && own.some((o) => o.length > 2 && words.some((w) => closeTo(w, o)));
    });
    const best = named.filter((r) => split(name(r)).filter((o) => words.some((w) => closeTo(w, o))).length === Math.max(...named.map((x) => split(name(x)).filter((o) => words.some((w) => closeTo(w, o))).length)));
    if (best.length === 1) return then(best[0]);
    if (all.length === 1 && kind !== "coupon") return then(all[0]);
    return reply(`Kaunsa ${kind}? 1 se ${all.length} tak number bolo${name(all[0]) ? ", ya naam" : ""}.`);
  } };
};

// ---- products: texts, tags, sizes ----------------------------------------------------------------------

const FIELDS = [
  ["fabric_details", /\bfabric details?\b/, "fabric details", sentence],
  ["wash_care", /\b(?:wash ?care|washing instructions?|dhone ka tarika)\b/, "wash care", sentence],
  ["description", /\b(?:description|discription|descripshan|varnan|vivaran)\b/, "description", sentence],
  ["fabric", /\b(?:fabric|fabrik|material)\b/, "fabric", titled],
  ["coverage", /\bcoverage\b/, "coverage", titled],
  ["fit", /\b(?:fit|fitting)\b/, "fit", titled],
  ["category_slug", /\b(?:category|categary|kategory)\b/, "category", titled],
  ["tags", /\b(?:tags?)\b/, "tags", (v) => v.toLowerCase()],
  ["name", /\b(?:naam|name)\b/, "naam", titled],
];
const LABEL = /\b(best\s*seller|new\s*arrival|trending|limited(\s*edition)?)\b/;

const productText = ({ said, value, product, one }) => {
  const low = said.toLowerCase();
  const field = FIELDS.map((f) => ({ f, at: low.match(f[1]) })).filter((x) => x.at).sort((a, b) => a.at.index - b.at.index)[0];
  if (!field || (LABEL.test(low) && value === null)) return null;
  const [key, , label, polish] = field.f;
  const about = low.slice(0, field.at.index).trimEnd();
  // "black slim fit tee ka price": there "fit" is part of a name
  if (/\b(price|mrp|stock|rate|daam)\b/.test(low) || (["fit", "name", "category_slug"].includes(key) && about && !/(\b(ka|ki|ke|ko|the|change|set|update|badlo|naya|nayi)|:|id:x\S+)$/.test(about))) return null;
  const english = low.match(new RegExp(`^(?:please )?(?:change|set|update)\\s+(?:the\\s+)?${field.f[1].source}\\s+(?:of|for)\\s+(.+?)(?:\\s+to\\s+(.+))?$`));
  let who, text;
  if (english) {
    who = english[1];
    text = english[2] ? said.slice(said.length - english[2].length) : "";
  } else {
    who = low.slice(0, field.at.index).replace(/\b(naya|nayi)\b/g, " ");
    text = said.slice(field.at.index + field.at[0].length);
  }
  const asksOnly = value === null && (/\b(kya hai|kya he|kaisa|kaunsa|batao|bata|dikhao|kholo|what)\b/.test(low) || (!text.trim() && !CHANGE.test(normalise(low))));
  if (asksOnly) return one(who, (p) => call("get_product", { slug: p.slug }));
  if (!CHANGE.test(normalise(low)) && value === null) return null;

  if (key === "tags" && value === null) {
    // "hoodie mein winter tag add karo": the tag is said before the word "tag"
    const early = who.match(/^(.*?)\b(?:mein|me|se|ko|par|pe)\b\s*(.+)$/);
    if (early && !/\w/.test(text.replace(/\b(hatao|hata|remove|nikalo|delete|jodo|jod|daalo|dalo|lagao|laga|add|karo|kar|do|de)\b/gi, ""))) [who, text] = [early[1], `${early[2]} ${text}`];
    const act = REMOVE.test(low) ? "remove_tags" : /\b(add|jodo|jod|lagao|daalo|dalo)\b/.test(low) ? "add_tags" : null;
    const tags = trimmed(text.replace(/\b(hatao|hata|remove|nikalo|delete|jodo|jod|daalo|dalo|lagao|add)\b/gi, " ").replace(/\s+/g, " ")).toLowerCase().split(/,| aur | and /).map((x) => x.trim()).filter(Boolean);
    if (act && tags.length) return one(who, (p) => call("update_product", { slug: p.slug, [act]: tags }));
  }
  const final = value !== null ? value.trim().replace(/\s+/g, " ") : trimmed(text);
  return one(who, (p) => (final ? call("update_product", { slug: p.slug, [key]: polish(final) }) : reply(`Bolo, naya ${label} kya rakhna hai?`)));
};

const SIZE_ALL = /(?:\bsize\s+)?(?<!['\w-])(xxs|xs|s|m|l|xl|xxl|xxxl|[4-5]xl|free size)(?!['\w-])(?:\s+size)?/g;
const sizesIn = (t) => [...new Set([...t.matchAll(SIZE_ALL)].map((m) => m[1].toUpperCase()))];
const COLOURS = "black white red green blue yellow orange pink purple brown grey gray cream beige maroon navy olive charcoal plum burgundy teal lavender mustard khaki off-white".split(" ");

const productSizes = ({ t, numbers, one }) => {
  if (!/\bsizes?\b/.test(t) && !/\bcolou?rs?\b/.test(t)) return null;
  const add = /\b(add|jodo|jod|(naya|nayi|new) (size|colou?r))\b/.test(t);
  const remove = REMOVE.test(t) && !/\bstock\b/.test(t);
  const sizes = sizesIn(t);
  if (!add && !remove) return null;
  if (!sizes.length) return /\bsizes?\b/.test(t) ? reply("Kaunsa size? Jaise **S**, **M**, **double XL**.") : null;
  const who = t.replace(SIZE_ALL, " ").replace(/\b(colou?rs?|add|jodo|jod|naya|nayi|new|opening|se|remove|nikalo|hatao|hata|delete)\b/g, " ");
  const colour = COLOURS.find((c) => new RegExp(`\\b${c}\\s+colou?r|colou?r\\s+${c}\\b`).test(t));
  const names = colour ? who.replace(new RegExp(`\\b${colour}\\b`), " ") : who;
  if (remove) return one(names, (p) => {
    const several = sizes.some((s) => list(p.sizes).filter((v) => sizeKey(v.size) === sizeKey(s)).length > 1);
    if (several && !colour) return reply(`Kaunsa colour? ${[...new Set(list(p.sizes).map((v) => v.color))].join(", ")}.`);
    return call("remove_sizes", { slug: p.slug, sizes: sizes.map((size) => ({ size, ...(colour ? { color: colour } : {}) })) });
  });
  const all = numbers(t);
  if (!all.length) return reply("Kitna stock rakhna hai? Ek number bolo.");
  if (all.length !== 1 && all.length !== sizes.length) return reply("Har size ke liye ek number bolo, ya sab ke liye ek hi.");
  return one(names, (p) => {
    const own = [...new Set(list(p.sizes).map((v) => v.color))];
    const color = colour ? colour.replace(/^./, (c) => c.toUpperCase()) : own.length === 1 ? own[0] : own.find((c) => t.includes(String(c).toLowerCase()));
    if (!color) return reply(`Kaunsa colour? ${own.join(", ") || "Colour ka naam bolo"}.`);
    const there = sizes.find((s) => list(p.sizes).some((v) => sizeKey(v.size) === sizeKey(s) && String(v.color).toLowerCase() === color.toLowerCase()));
    if (there) return reply(`${p.name} mein size ${there} pehle se hai. Stock badalna ho to bolo: **size ${there} ka stock ${all[0]} karo**.`);
    return call("add_sizes", { slug: p.slug, sizes: sizes.map((size, i) => ({ size, color, stock: all.length === 1 ? all[0] : all[i] })) });
  });
};

// ---- orders ------------------------------------------------------------------------------------------------

const STATUSES = [[/\bconfirm(ed)?\b/, "Confirmed"], [/\bpack(ed)?\b/, "Packed"], [/\b(ship|shipped|dispatch|dispatched|bhej do)\b/, "Shipped"], [/\bdeliver(ed)?\b/, "Delivered"], [/\breturns?(ed)?\b/, "Returned"]];
const CANCEL_REASONS = [[/out of stock|stock (nahi|khatam)/, "out_of_stock"], [/fraud|fake/, "suspected_fraud"], [/address|pata/, "address_issue"], [/payment/, "payment_issue"], [/\b(customer|grahak)( ne)? (bola|kaha|mana|request|cancel)|^(customer|grahak)$/, "customer_request"]];

const orderRule = ({ t, said, value, period }) => {
  if (!/\borders?\b/.test(t)) return null;
  const typed = said.match(/#([A-Za-z0-9-]+)/)?.[1] || said.match(/\b([A-Za-z]{2,}-[A-Za-z0-9-]*\d[A-Za-z0-9-]*)\b/)?.[1] || said.match(/\border\s+(?:no\.?\s*|number\s*)?((?=[A-Za-z0-9-]*\d)[A-Za-z0-9-]{3,})\b/i)?.[1];
  const spelled = spelledCodes(said.replace(/ka reason.*$/i, "")).filter((c) => c.length >= 4 && !/^(19|20)\d\d$/.test(c)).sort((a, b) => b.length - a.length)[0];
  // "order number 47 AB": the browser may write one code as two words
  const number = spelled && (!typed || flat(spelled).length > flat(typed).length) ? spelled : typed || spelled;
  const status = STATUSES.find(([re]) => re.test(t))?.[1];
  const move = CHANGE.test(t) && !/\b(dikhao|kholo)\b/.test(t);
  if (/\bcancel\b/.test(t) && (number || move)) {
    if (!number) return reply("Order number? Aakhri 4 characters bolo.");
    const known = CANCEL_REASONS.find(([re]) => re.test(value ? normalise(value.toLowerCase()) : t))?.[1];
    if (known) return call("cancel_order", { order: number, reason: known });
    if (value && value.trim().length >= 5) return call("cancel_order", { order: number, reason: "other", note: sentence(value.trim()) });
    return reply("Cancel ka reason bolo: **out of stock**, **customer ne bola**, **address problem**, **payment problem**, **fraud**, ya apne shabdon mein.");
  }
  if (number) return status && move ? call("move_order", { order: number, status }) : call("list_orders", { search: number });
  if (status && move) return reply("Order number? Aakhri 4 characters bolo.");
  if (move && !/\b(cod|online|paid|unpaid)\b/.test(t)) return reply("Order ke saath kya karna hai? Jaise: **Order 4 7 1 2 ko packed karo**.");
  const when = period(t);
  const query = {};
  if (when) Object.assign(query, { since: when.from }, when.label === "Kal" ? { until: when.to } : {});
  const wanted = /\bcancel/.test(t) ? "Cancelled" : /\b(pending|processing|baaki|baki|naye)\b/.test(t) && !/\bpayment\b/.test(t) ? "Processing" : status;
  if (wanted) query.status = wanted;
  if (/\bcod\b|cash on delivery/.test(t)) query.payment = "cod";
  else if (/\bonline\b/.test(t)) query.payment = "online";
  if (/\bpayment (fail|failed)|failed payment/.test(t)) query.payment_status = "Failed";
  else if (/\b(unpaid|payment pending)\b/.test(t)) query.payment_status = "Pending";
  else if (/\bpaid\b/.test(t)) query.payment_status = "Paid";
  const person = said.match(/^(?:mujhe\s+)?([A-Za-z]+(?:\s+[A-Za-z]+)?)\s+(?:ka|ke|ki)\s+orders?\b/i)?.[1];
  if (person && !Object.keys(query).length && !/\b(aaj|kal|is|us|sab|sabhi|sare|saare|kitne|naye|customer|shop|abhi)\b/i.test(person)) query.search = person;
  return call("list_orders", query);
};

// ---- coupons --------------------------------------------------------------------------------------------------

const STOP_CODE = /^(banao|bana|create|karo|kar|do|naya|nayi|new|with|jo|ka|ki|ke|ko|se|aur|percent|discount|flat|rupees|rupaye|off|on|band|chalu|delete|hatao|dikhao|mein|tak|min|minimum|max|maximum|expiry|;)$/;
const codeFrom = (said) => {
  const words = said.replace(/;/g, " ; ").split(/\s+/).filter(Boolean);
  let at = words.findLastIndex((w) => /^code$/i.test(w));
  if (at < 0) at = words.findIndex((w) => /^(coupons?|coupan|cupon|kupon|coupen)$/i.test(w));
  const out = [];
  for (const w of words.slice(at + 1)) {
    const l = w.toLowerCase().replace(/[.,]$/, "");
    if (STOP_CODE.test(l)) { if (out.length) break; continue; }
    out.push(l);
  }
  if (!out.length) return null;
  const text = out.join(" ");
  const spelled = spelledCodes(text).join("");
  const joined = text.split(" ").map((w) => heard(`number ${w}`).slice(7)).join("");
  const code = (spelled.length >= 3 && out.every((w) => spelledCodes(`a ${w}`)[0]?.length > 1) ? spelled : joined).toUpperCase().replace(/[^A-Z0-9_-]/g, "");
  return code.length >= 3 && code.length <= 30 ? code : null;
};
const discountIn = (t) => {
  const percent = t.match(/(\d+(?:\.\d+)?)\s*(?:%|percent|pratishat|takka)/);
  if (percent) return { discount_type: "percentage", discount_value: Number(percent[1]) };
  const flatOff = t.match(/\bflat\s*(?:₹|rs\.?)?\s*(\d+)/) || t.match(/(?:₹|rs\.?\s*)(\d+)/) || t.match(/\b(\d+)\s*(?:rupees?|rupaye|rupay|rs)\b/);
  return flatOff ? { discount_type: "flat", discount_value: Number(flatOff[1]) } : null;
};
const amountAfter = (t, name) => {
  const hit = t.match(new RegExp(`\\b${name}\\s*(?:order|discount|limit)?\\s*(?:ka|ko|value)?\\s*(?:₹|rs\\.?)?\\s*(\\d+)`));
  return hit ? { value: Number(hit[1]), text: hit[0] } : null;
};

const couponRule = ({ t, said, value }) => {
  if (!/\bcoupons?\b/.test(t)) return null;
  const min = amountAfter(t, "min(?:imum)?"), max = amountAfter(t, "max(?:imum)?");
  const when = dateIn(t);
  const rest = [when?.text, min?.text, max?.text].filter(Boolean).reduce((x, part) => x.replace(part, " "), t);
  if (/\b(banao|naya|nayi|new)\b/.test(t) && !/\bdikhao\b/.test(t)) {
    const code = codeFrom(said);
    if (!code) return reply("Coupon ka code bolo. Akshar alag-alag bhi bol sakte ho, jaise **S A V E 1 0**.");
    const discount = discountIn(rest);
    if (!discount) return reply("Kitna discount? Jaise **10 percent** ya **200 rupaye**.");
    if (!when?.iso) return reply("Kab tak chalega? Jaise **31 January** ya **30 din**.");
    return call("create_coupon", { code, ...discount, expiry: `${when.iso}T23:59:00`, ...(min ? { min_order: min.value } : {}), ...(max && discount.discount_type === "percentage" ? { max_discount: max.value } : {}) });
  }
  const own = () => {
    if (/\bdelete\b/.test(t) || (/\bhatao\b/.test(t) && !/\b(limit|description)\b/.test(t))) return (c) => call("delete_coupon", { code: c.code });
    const change = {};
    if (/\bdescription\b/.test(t)) {
      const text = value ?? trimmed(said.replace(/^.*?\bdescription\b/i, ""));
      if (!text) return () => reply("Bolo, naya description kya rakhna hai?");
      return (c) => call("update_coupon", { code: c.code, description: sentence(text) });
    }
    if (when?.iso) change.expiry = `${when.iso}T23:59:00`;
    if (min) change.min_order = min.value;
    if (max) change.max_discount = max.value;
    const each = t.match(/\b(?:per user|per customer|har customer|ek customer)\D*(\d+)/), uses = !each && t.match(/\b(?:usage limit|use limit|limit|total uses?)\D*(\d+)/);
    if (each) change.per_user_limit = Number(each[1]);
    if (uses) change.usage_limit = Number(uses[1]);
    const discount = !Object.keys(change).length || /\b(percent|%|discount)\b/.test(rest) ? discountIn(rest) : null;
    if (discount) Object.assign(change, discount);
    if (Object.keys(change).length) return (c) => call("update_coupon", { code: c.code, ...change });
    if (/\b(expiry|date|tarikh)\b/.test(t)) return () => reply("Kab tak chalega? Jaise **31 January** ya **30 din**.");
    if (/\bdiscount\b/.test(t)) return () => reply("Kitna discount? Jaise **10 percent** ya **200 rupaye**.");
    if (OFF.test(t)) return (c) => call("update_coupon", { code: c.code, active: false });
    if (ON.test(t)) return (c) => call("update_coupon", { code: c.code, active: true });
    return null;
  };
  const act = own();
  if (!act) return CHANGE.test(t) && !/\b(dikhao|kholo)\b/.test(t) ? reply("Coupon mein kya karna hai? **band karo**, **chalu karo**, **delete karo**, ya naya discount bolo.") : call("list_coupons");
  // Real codes are looked for inside what was said, however the browser spaced it.
  const heardAs = [flat(said), spelledCodes(said).join("").toLowerCase(), flat(heard(`number ${said}`).slice(7)), flat(said.split(/\s+/).map((w) => heard(`number ${w}`).slice(7)).join(""))];
  const step = oneOf("coupon", t, act);
  return { find: step.find, then: (data) => {
    if (idIn(t)) return step.then(data);
    const hits = list(data).filter((c) => heardAs.some((h) => h.includes(flat(c.code)))).sort((a, b) => b.code.length - a.code.length);
    return hits.length ? act(hits[0]) : step.then(data);
  } };
};

// ---- categories ---------------------------------------------------------------------------------------------------

const categoryRule = ({ t, said, value }) => {
  if (!/\b(categories|category)\b/.test(t)) return null;
  if (/\b(banao|naya|nayi|new)\b/.test(t) || (/\badd\b/.test(t) && !/\b(ki|ka) category\b/.test(t))) {
    const name = trimmed(said.replace(/\b(naya|nayi|new|ek|category|categories|banao|banav|bana|create|add|naam|name|ki|;)\b/gi, " ").replace(/[;:]/g, " ").replace(/\s+/g, " "));
    return name ? call("save_category", { name: titled(name) }) : reply("Category ka naam bolo.");
  }
  if (!CHANGE.test(t) || /\bdikhao\b/.test(t)) return call("list_categories");
  const low = said.toLowerCase();
  const field = low.match(/\b(naam|name|description)\b/);
  if (field) {
    const text = value ?? trimmed(said.slice(field.index + field[0].length));
    const who = low.slice(0, field.index);
    const key = field[0] === "description" ? "description" : "name";
    return oneOf("category", idIn(t) ? t : who, (c) => (text ? call("save_category", { slug: c.slug, name: key === "name" ? titled(text) : c.name, ...(key === "description" ? { description: sentence(text) } : {}) }) : reply(`Bolo, naya ${key === "name" ? "naam" : "description"} kya rakhna hai?`)));
  }
  if (REMOVE.test(t)) return oneOf("category", t, (c) => call("delete_category", { slug: c.slug }));
  return reply("Category mein kya karna hai? **naam badlo**, **description badlo** ya **delete karo**.");
};

// ---- banners and drops -----------------------------------------------------------------------------------------------

const PLACE = /\b(\S+)\s+(?:number|no|jagah|place|position)\s+(?:par|pe|mein)\b|\b(?:number|position|place)\s+(\d+)\s+(?:par|pe)\b/;
const placeIn = (t) => {
  const hit = t.match(PLACE);
  if (!hit) return null;
  const n = hit[2] ? Number(hit[2]) : choiceNumber(hit[1]);
  return n && n > 0 ? { n, text: hit[0] } : null;
};
const PAGES_LINK = [[/new arrival/, "/shop?filter=new"], [/\bshop\b/, "/shop"], [/\bdrops?\b/, "/drops"], [/\bhome\b/, "/"]];

const bannerRule = ({ t, said, value }) => {
  if (!/\bbanners?\b/.test(t)) return null;
  if (/\b(banao|add|naya|nayi|new)\b/.test(t) && CHANGE.test(t) && !/\b(naam|name|title|link)\b/.test(t)) return { reply: "Naye banner ke liye photo chahiye. Banners page khol raha hoon.", open: "/admin/banners" };
  if (!CHANGE.test(t) || /\b(dikhao|kholo)\b/.test(t)) return call("list_banners");
  const low = said.toLowerCase();
  const field = low.match(/\b(naam|name|title|link)\b/);
  if (field) {
    const who = low.slice(0, field.index);
    const text = value ?? trimmed(said.slice(field.index + field[0].length));
    if (field[0] === "link") {
      const link = PAGES_LINK.find(([re]) => re.test(text.toLowerCase()))?.[1] || (/^(\/|https?:)/.test(text) ? text : null);
      return oneOf("banner", who, (b) => (link ? call("update_banner", { id: b.id, link }) : reply("Bolo, naya link kya rakhna hai? **shop**, **drops** ya **new arrivals**.")));
    }
    return oneOf("banner", who, (b) => (text ? call("update_banner", { id: b.id, name: titled(text) }) : reply("Bolo, naya naam kya rakhna hai?")));
  }
  const place = placeIn(t);
  if (place) return oneOf("banner", t.replace(place.text, " "), (b) => call("update_banner", { id: b.id, order: place.n - 1 }));
  const when = dateIn(t);
  if (when?.iso) return oneOf("banner", t.replace(when.text, " "), (b) => call("update_banner", { id: b.id, [/\b(se|from|start)\b/.test(t) ? "start" : "end"]: when.iso }));
  if (REMOVE.test(t) && /\bdelete\b/.test(t)) return oneOf("banner", t, (b) => call("delete_banner", { id: b.id }));
  if (OFF.test(t)) return oneOf("banner", t, (b) => call("set_banner", { id: b.id, active: false }));
  if (ON.test(t)) return oneOf("banner", t, (b) => call("set_banner", { id: b.id, active: true }));
  return reply("Banner mein kya karna hai? **band karo**, **chalu karo**, **naam badlo**, **link badlo** ya **delete karo**.");
};

const dropRule = ({ t, said, value, numbers }) => {
  if (!/\bdrops?\b/.test(t.replace(/\bdrop(ped)?[ -]shoulders?\b/g, " "))) return null;
  if (/\b(banao|naya|nayi|new)\b/.test(t) && !/\b(naam|name|title|price|stock)\b/.test(t)) return { reply: "Naye drop ke liye photo chahiye. Products page khol raha hoon.", open: "/admin/products" };
  const status = /\blive\b/.test(t) || ON.test(t) ? "live" : /\bdraft\b/.test(t) ? "draft" : /\b(end|ended|khatam|band)\b/.test(t) ? "ended" : null;
  if (/\b(dikhao|kholo)\b/.test(t) || (!CHANGE.test(t) && !status)) return call("list_drops");
  const low = said.toLowerCase();
  const field = low.match(/\b(naam|name|title)\b/);
  if (field) {
    const text = value ?? trimmed(said.slice(field.index + field[0].length));
    return oneOf("drop", low.slice(0, field.index), (d) => (text ? call("update_drop", { id: d.id, title: titled(text) }) : reply("Bolo, naya naam kya rakhna hai?")));
  }
  const place = placeIn(t);
  if (place) return oneOf("drop", t.replace(place.text, " "), (d) => call("move_drop", { id: d.id, position: place.n }));
  const cut = t.search(/\b(price|mrp|stock|size)\b/);
  if (cut >= 0) {
    const all = numbers(t.slice(cut).replace(SIZE_ALL, " "));
    if (!all.length) return reply(/\b(stock|size)\b/.test(t) ? "Kitna stock rakhna hai? Ek number bolo." : "Naya price kitna? Jaise **1499**.");
    if (all.length > 1) return reply("Ek baar mein ek hi number bolo.");
    if (/\bstock\b/.test(t)) {
      const sizes = sizesIn(t);
      return oneOf("drop", t.slice(0, cut), (d) => {
        if (!sizes.length && list(d.sizes).length > 1) return reply(`Kaunsa size? ${list(d.sizes).map((v) => v.size).join(", ")}.`);
        return call("update_drop", { id: d.id, sizes: (sizes.length ? sizes : [d.sizes[0]?.size]).map((size) => ({ size, stock: all[0] })) });
      });
    }
    return oneOf("drop", t.slice(0, cut), (d) => call("update_drop", { id: d.id, [/\bmrp\b/.test(t) && !/\bprice\b/.test(t) ? "mrp" : "price"]: all[0] }));
  }
  if (/\bdelete\b/.test(t)) return oneOf("drop", t, (d) => call("delete_drop", { id: d.id }));
  if (status) return oneOf("drop", t, (d) => call("set_drop", { id: d.id, status }));
  return reply("Drop mein kya karna hai? **live karo**, **draft karo**, **band karo**, **price** ya **stock** badlo.");
};

// ---- reviews and returns ----------------------------------------------------------------------------------------------

const because = (said) => said.match(/\b(?:kyunki|kyonki|because|reason)\s+(.{5,})$/i)?.[1] || null;

const reviewRule = ({ t, said, value, from }) => {
  if (!/\breviews?\b/.test(t)) return null;
  const action = /\bunhide\b|\b(wapas|vapas) (lao|dikhao|chalu)|\bchalu\b/.test(t) ? "unhide" : /\bhide\b/.test(t) && !/\bdikhao\b/.test(t) ? "hide" : null;
  if (/\bdelete\b/.test(t)) return reply("Review delete nahi hota, sirf chhupta hai. Bolo: **Review 2 hide karo**.");
  if (!action) {
    const stars = t.match(/\b([1-5])\s*(?:star|stars|sitara)\b/)?.[1];
    return call("list_reviews", { ...(stars ? { rating: Number(stars) } : {}), ...(/\bhide\b/.test(t) ? { status: "hidden" } : {}) });
  }
  const reason = value ?? because(said);
  return oneOf("review", t, (r) => {
    if (Boolean(r.hidden) === (action === "hide")) return reply(action === "hide" ? "Ye review pehle se chhupa hai." : "Ye review pehle se dikh raha hai.");
    if (!reason || reason.trim().length < 5) return reply("Bolo, review ka reason kya likhna hai? Thoda pura bolo.");
    return call("moderate_review", { id: r.id, action, reason: sentence(reason.trim()) });
  }, from);
};

const CONDITIONS = [[/\b(unused|original|sahi|theek)\b/, "unused_original"], [/\bdamaged?\b|\btoota|phata\b/, "damaged"], [/\b(defective|kharab)\b/, "defective"], [/\b(used|washed|dhula|pehna)\b/, "used_washed"], [/\b(wrong|galat|incorrect)\b/, "incorrect_item"]];
const returnRule = ({ t, said, value, answer, from }) => {
  if (!/\breturns\b/.test(t) && !(/\breturn\b/.test(t) && !/\border\b/.test(t))) return null;
  const decision = /\breject\b/.test(t) ? "reject" : /\bapprove\b/.test(t) ? "approve" : null;
  if (decision) {
    const reason = value ?? because(said);
    return oneOf("return", t, (r) => {
      if (r.status !== "Requested") return reply(`Ye return pehle se ${r.status} hai.`);
      if (!reason || reason.trim().length < 5) return reply("Bolo, return ka reason kya likhna hai? Customer ko dikhega.");
      return call("decide_return", { id: r.id, decision, reason: sentence(reason.trim()) });
    }, from);
  }
  if (/\b(inspect|jaanch|inspection|condition)\b/.test(t)) {
    const result = CONDITIONS.find(([re]) => re.test(t.replace(/^.*?\b(inspect|inspection|jaanch|condition)\b/, "")))?.[1];
    return oneOf("return", t, (r) => {
      if (r.status !== "Received") return reply(r.status === "Inspected" ? "Ye return pehle se check ho chuka hai." : `Ye return abhi ${r.status} hai. Pehle **return mil gaya** bolo.`);
      if (!result) return reply("Kaisi condition hai? **unused**, **damaged**, **defective**, **used** ya **galat item**.");
      const refund = t.match(/\brefund\b.*?\b(haan|han|yes|milega|dena|nahi|no|mat)\b/)?.[1];
      if (!refund) return reply("Refund milega ya nahi? Haan ya nahi bolo.");
      return call("inspect_return", { id: r.id, result, refundable: !/\brefund\b.*\b(nahi|no|mat)\b/.test(t) });
    }, from);
  }
  if (/\b(mil gaya|mil gayi|aa gaya|aa gayi|received?|receive)\b/.test(t)) return oneOf("return", t, (r) => call("receive_return", { id: r.id }), from);
  if (/\btracking\b/.test(t)) {
    const code = answer ? spelledCodes(answer, { only: true }).join("") : spelledCodes(said.replace(/^.*\btracking\b/i, "")).join("");
    return oneOf("return", t.replace(/\btracking\b.*$/, ""), (r) => (code.length >= 4 ? call("ship_return", { id: r.id, tracking: code }) : reply("Tracking number bolo.")), from);
  }
  const status = /\b(pending|naye|new|baaki|requested)\b/.test(t) ? "Requested" : /\bapproved\b/.test(said.toLowerCase()) ? "Approved" : null;
  return call("list_returns", status ? { status } : {});
};

// ---- announcement and settings --------------------------------------------------------------------------------------------

const announcementRule = ({ t, said, raw, value }) => {
  if (!/\bannouncement\b/.test(t)) return null;
  const colon = value === null ? raw.match(/announcement[^:]*:\s*(.+)$/is)?.[1]?.trim() : null;
  const text = value ?? colon ?? trimmed(said.replace(/^.*?\bannouncements?\b(\s+bar)?/i, "").replace(/\bmein\b/i, " "));
  const only = /^(band|bandh|chalu|on|off|hatao|hata|start|stop|enable|disable|dikhao|text|badlo)?$/i.test(text);
  if (text && !only) return call("set_announcement", { enabled: true, text: value !== null || !/[A-Z]/.test(text) ? sentence(text) : text });
  if (OFF.test(t)) return call("set_announcement", { enabled: false });
  if (ON.test(t)) return call("set_announcement", { enabled: true });
  if (/\b(dikhao|kya)\b/.test(t)) return call("get_settings");
  return reply("Bolo, announcement mein kya likhna hai?");
};

const TEXTS = [
  [/\bsupport (?:hours|time|timing)\b/, "store", "supportHours"], [/\bsupport (?:email|mail)\b/, "store", "supportEmail"], [/\bsupport (?:phone|number|mobile)\b/, "store", "supportPhone"],
  [/\bcontact (?:email|mail)\b/, "store", "contactEmail"], [/\bcontact (?:phone|number|mobile)\b/, "store", "contactPhone"], [/\b(?:store|shop|dukan) (?:ka |ki )?description\b/, "store", "description"],
  [/\b(?:store|shop|dukan) (?:ka )?(?:naam|name)\b/, "store", "storeName"], [/\bbrand (?:ka )?(?:naam|name)\b/, "brand", "displayName"], [/\bmeta title\b/, "brand", "metaTitle"], [/\bmeta description\b/, "brand", "metaDescription"],
];
const SWITCHES = [[/\bnew order\b/, "newOrders"], [/\b(?:low )?stock\b/, "lowStock"], [/\bpayment\b/, "failedPayments"], [/\bcancel/, "cancellations"]];

const settingRule = ({ said, value, numbers }) => {
  const low = said.toLowerCase();
  const set = (section, key, v) => call("update_setting", { section, key, value: v });
  const t = normalise(heard(low));
  const hit = TEXTS.map((x) => ({ x, at: low.match(x[0]) })).find((x) => x.at);
  if (hit) {
    const [, section, key] = hit.x;
    const text = value ?? trimmed(said.slice(hit.at.index + hit.at[0].length));
    if (!CHANGE.test(t) && value === null) return call("get_settings");
    if (!text) return reply("Bolo, nayi setting kya rakhni hai?");
    if (/Email$/.test(key)) return set(section, key, spokenEmail(text));
    if (/Phone$/.test(key)) return set(section, key, spelledCodes(text, { only: true }).join("") || text);
    return set(section, key, key === "storeName" || key === "displayName" ? titled(text) : sentence(text));
  }
  if (/\blow stock\b.*\blimit\b|\bstock limit\b|\bthreshold\b/.test(low)) {
    const [n] = numbers(t);
    return n ? set("notifications", "lowStockThreshold", n) : reply("Kitna stock limit? Ek number bolo.");
  }
  if (/\b(alerts?|notifications?)\b/.test(low) && (ON.test(t) || OFF.test(t))) {
    const key = SWITCHES.find(([re]) => re.test(low))?.[1];
    return key ? set("notifications", key, ON.test(t) && !OFF.test(t)) : reply("Kaunsa alert? **new order**, **low stock**, **failed payment** ya **cancellation**.");
  }
  if (/\breturns?\b/.test(t)) {
    const days = t.match(/\b(\d{1,3})\s*(din|days?)\b/)?.[1];
    if (days && CHANGE.test(t) && !/\bdikhao\b/.test(t)) return set("returns", "windowDays", Number(days));
    if (/\b(lena|leni|accept|requests?|policy)\b/.test(low) && (ON.test(t) || OFF.test(t))) return set("returns", "enabled", ON.test(t) && !OFF.test(t));
  }
  if (/\bsettings?\b/.test(low)) return call("get_settings");
  return null;
};

// ---- pages, and what is never done by voice ----------------------------------------------------------------------------------

const PAGES = [
  [/\b(stock history|inventory history)\b/, "/admin/inventory/history", "Stock history"], [/\binventory\b|\bstock page\b/, "/admin/inventory", "Inventory"],
  [/\b(product images?|product photos?|images)\b/, "/admin/images", "Product images"], [/\borders?\b/, "/admin/orders", "Orders"], [/\bproducts?\b/, "/admin/products", "Products"], [/\b(category|categories)\b/, "/admin/categories", "Categories"],
  [/\bbanners?\b/, "/admin/banners", "Banners"], [/\b(membership|members?)\b/, "/admin/membership", "Membership"], [/\bcoupons?\b/, "/admin/coupons", "Coupons"], [/\breviews?\b/, "/admin/reviews", "Reviews"], [/\breturns?\b/, "/admin/returns", "Returns"],
  [/\bsubscribers?\b/, "/admin/newsletter/subscribers", "Subscribers"], [/\bcampaigns?\b/, "/admin/newsletter/campaigns", "Campaigns"], [/\btemplates?\b/, "/admin/newsletter/templates", "Email templates"], [/\bnewsletter\b/, "/admin/newsletter", "Newsletter"],
  [/\bexports?\b/, "/admin/exports", "Exports"], [/\bsecurity\b/, "/admin/security", "Security"], [/\bsettings?\b/, "/admin/settings", "Settings"], [/\b(analytics|sale|sales|report)\b/, "/admin/analytics", "Analytics"],
  [/\baudit\b/, "/superadmin/audit", "Audit log"], [/\b(finance|financial)\b/, "/superadmin/finance", "Financial report"], [/\b(users?|customers?)\b/, "/superadmin/users", "Users"], [/\bsuper ?admin\b/, "/superadmin", "Super Admin"], [/\b(dashboard|home)\b/, "/admin", "Dashboard"],
];
const NEVER = [
  [/\b(password|passcode)\b/, "/admin/security", "Password awaaz se nahi badalta. Security page khol raha hoon."],
  [/\b(2fa|two factor|two step|otp|authenticator)\b/, "/admin/security", "2FA awaaz se nahi badalta. Security page khol raha hoon."],
  [/\b(role|invite|admin banao|naya admin|new admin|admin hatao|superadmin banao|block user|user block)\b/, "/superadmin/users", "Admin aur roles awaaz se nahi badalte. Users page khol raha hoon."],
  [/\b(api key|secret key|razorpay key|payment key|jwt|secret)\b/, "/admin/settings", "Keys awaaz se nahi badalti, wo Render ki settings mein hain. Settings page khol raha hoon."],
  [/\brefund\b/, "/admin/returns", "Refund awaaz se nahi hota. Returns page khol raha hoon."],
];
/** { text, open } when the sentence only asks for a page, or for something voice must not do. */
const navigation = (message) => {
  const low = message.toLowerCase().replace(/[.!?]+$/, "");
  const t = normalise(low);
  const never = NEVER.find(([re]) => re.test(low));
  if (never && !(/\brefund\b/.test(low) && /\b(inspect|jaanch|condition)\b/.test(low))) return { open: never[1], text: never[2] };
  if (!/\b(kholo|page|jao|chalo)\b/.test(`${t} ${low}`)) return null;
  if (/\d|\b(number|wala|wale|wali)\b/.test(heard(low)) || split(low).length > 7) return null;
  const page = PAGES.find(([re]) => re.test(low));
  // "black hoodie kholo" is a product, not a page
  if (!page || (!/\bpage\b/.test(low) && split(low.replace(page[0], " ")).some((w) => !/^(kholo|khol|do|open|karo|the|admin|ka|ki|mera|please|jao|par|pe|wapas|kholna|hai)$/.test(w)))) return null;
  return { open: page[1], text: `${page[2]} page khol raha hoon.` };
};

module.exports = { trimmed, titled, sentence, idToken, idIn, oneOf, REMOVE, CHANGE, orderRule, couponRule, categoryRule, bannerRule, dropRule, reviewRule, returnRule, announcementRule, settingRule, productText, productSizes, navigation, sizesIn, dateIn, KINDS };
