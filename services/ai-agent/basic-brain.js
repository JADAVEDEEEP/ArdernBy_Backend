// The free brain: understands shop commands in Hinglish / English with plain rules. No AI, no key,
// no cost, nothing leaves the server. Used whenever ANTHROPIC_API_KEY is not set.
//
// It answers in the same shape as the Claude API, so everything around it (tools, live before/after,
// Yes / No card, Auto, site test) is exactly the same code. It never guesses: an unclear command
// gets a question or an example back, not a change.

const { randomUUID } = require("crypto");
const { closeTo, normalise } = require("./words");
const { heard, sizeKey, answerWord, choiceNumber } = require("./spoken");

const say = (text) => ({ stop_reason: "end_turn", content: [{ type: "text", text }] });
const use = (name, input = {}) => ({ stop_reason: "tool_use", content: [{ type: "tool_use", id: `cmd_${randomUUID()}`, name, input }] });
const rupees = (v) => `₹${Number(v || 0).toLocaleString("en-IN")}`;
const list = (v) => (Array.isArray(v) ? v : []);

const HELP = `Mujhe aise bolo:
• Pura site test karo
• Aaj ke orders dikhao / Pending orders dikhao
• Is hafte ki sale batao
• Kaunsa stock khatam ho raha hai
• Black Hoodie dikhao
• Black Hoodie ka price 1499 karo
• Black Hoodie size M ka stock 20 karo
• Black Hoodie ko best seller karo
• Order ORDER-NUMBER ko packed karo
• Order ORDER-NUMBER cancel karo, out of stock
• Coupon SAVE10 banao 10% 31-01-2027 tak
• Coupon SAVE10 band karo
• Banner dikhao / Banner 1 band karo
• Announcement: Free delivery above 999
• Returns dikhao / Reviews dikhao`;

const OFF = /\b(off|band|bandh|hatao|hata|disable|remove|stop)\b/;
const ON = /\b(on|chalu|shuru|chalao|enable|start|activate)\b/;
const DELETE = /\b(delete|mita|mitao|uda|udao)\b/;
const NOT = /\b(mat|nahi|nahin|nhi|dont|don't|do not|not)\b/;
const RELATIVE = /%|\b(percent|kam|zyada|jyada|badha|badhao|badhana|ghata|ghatao|increase|decrease|reduce|less|more|half|aadha|double|plus|minus)\b/;
const FLAGS = [[/\bbest\s*seller\b/, "best_seller", "best seller"], [/\bnew\s*arrival\b/, "new_arrival", "new arrival"], [/\btrending\b/, "trending", "trending"], [/\blimited(\s*edition)?\b/, "limited_edition", "limited edition"]];
const STATUSES = [[/\bconfirm(ed)?\b/, "Confirmed"], [/\bpack(ed)?\b/, "Packed"], [/\b(ship|shipped|dispatch|dispatched)\b/, "Shipped"], [/\bdeliver(ed)?\b/, "Delivered"], [/\breturn(ed)?\b/, "Returned"]];
const REASONS = [[/out of stock|stock (nahi|khatam)/, "out_of_stock"], [/fraud|fake/, "suspected_fraud"], [/address|pata/, "address_issue"], [/payment/, "payment_issue"], [/customer|grahak/, "customer_request"]];

const SIZE = /(?:\bsize\s+)?(?<!['\w-])\b(xxs|xs|s|m|l|xl|xxl|xxxl|[2-5]xl|free size)\b(?:\s+size)?/;
const FILLER = new Set(
  ("muje mujhe mujko mujhko mane mne hame hamko humko hume sab sabhi sare saare saari sari sara all badha badhi badhe total pura puri pure poora poori pls yaar yar bro bhadve bhadva sir ji are arre oye ek baar jara zara kya kaise kaisa kaun kaunsa kaunse konsa konse which what how much many " +
    "abhi abhi ke liye wo woh ye yeh is us isko usko iska uska unka unke inka jo jitne jitna jitni website shop store dukan ma na nu ni no aur bhi sirf only please thoda jaldi chahiye chaiye current latest new naye naya nayi recent dikhao check " +
    "ka ki ke ko kaa se me mein main par pe aur and the a an of to for is it in on off mera meri mere apna wala wali wale karo kar kardo krdo kr do de dena dikhao dikha batao bata " +
    "show me set change badlo badal update price rate daam mrp stock quantity qty size product products item kitna kitni kitne hai hain he h rupees rupaye rs inr banao please pls plz bhai now ab " +
    "dijiye dijiyega dena kariye kijiye kariyega laga lagao lagana rupay rupaya rupaiye can could you want would like it be should will put give isse use hello haan matlab theek mein bolo sun suno " +
    "delete hatao hata band chalu best seller bestseller new arrival trending limited edition label tag details detail search dhundo wise colour color ho hona chahiye rakho rakh").split(" ")
);

const day = (offset = 0) => new Date(Date.now() + 5.5 * 3600e3 + offset * 864e5).toISOString().slice(0, 10);
const period = (t) => {
  if (/\b(kal|yesterday)\b/.test(t)) return { from: day(-1), to: day(-1), label: "Kal" };
  if (/\b(hafte|hafta|week)\b/.test(t)) return { from: day(-6), to: day(), label: "Pichle 7 din" };
  if (/\b(mahine|mahina|month)\b/.test(t)) return { from: day(-29), to: day(), label: "Pichle 30 din" };
  if (/\b(aaj|aj|today)\b/.test(t)) return { from: day(), to: day(), label: "Aaj" };
  return null;
};

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const dateIn = (t) => {
  let y, m, d;
  let hit = t.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/);
  if (hit) [, y, m, d] = hit.map(Number);
  else if ((hit = t.match(/\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})\b/))) [, d, m, y] = hit.map(Number);
  else if ((hit = t.match(/\b(\d{1,2})\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{4})\b/))) {
    [d, m, y] = [Number(hit[1]), MONTHS.indexOf(hit[2]) + 1, Number(hit[3])];
  } else return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return { iso: date.toISOString().slice(0, 10), text: hit[0] };
};

const numbers = (t) => [...t.replace(/(\d),(?=\d)/g, "$1").matchAll(/(?<![\w-])(?:₹|rs\.?\s*)?(\d+(?:\.\d+)?)(?![\w-])/g)].map((m) => Number(m[1]));
const productWords = (t) =>
  t.replace(/[₹,?!:"()]/g, " ").replace(/\.(\s|$)/g, " ").split(/\s+/).filter((w) => w && !FILLER.has(w) && !/^\d+(\.\d+)?$/.test(w));

// Which kind of command is it? Returns { reply } to answer at once, { call } to run one tool, or
// { find, then } to look something up first and decide with the live result.
// `product` is the name given in answer to "Kaunsa product?"; it replaces the unclear one.
const parse = (raw, product = "") => {
  const typed = heard(raw).toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, " ").trim();
  // "check karo" means "show me", except for the site itself, where it means "test".
  const t = normalise(typed)
    .replace(/\b(website|sab kuch)\b(.*)\b(check|chek|chk)\b/, "$1$2test")
    .replace(/\b(check|chek|chk)\b(.*)\bwebsite\b/, "test$2website")
    .replace(/\b(check|chek|chk)(\s+karo)?\b/g, "dikhao")
    .replace(/\bdikhao karo\b/g, "dikhao");
  const reply = (text) => ({ reply: text });
  const call = (name, input) => ({ call: [name, input] });
  const changes = /\b(karo|set|change|badlo|badal|update|delete|hatao|band|chalu|cancel|banao|add|rakho)\b/.test(t);

  if (/^(hi+|hello|hey|hii|namaste|ram ram|jay)\b/.test(typed) && typed.split(" ").length <= 3) return reply("Namaste! Bolo kya karna hai. Saare commands ke liye **help** likho.");
  if (/^(help|madad|commands?)\b/.test(typed) || /\bkya kya? ?(kar|karega|karoge|kr) ?(sakt|sakte)?/.test(typed)) return reply(HELP);
  if (/^(thanks?|thank you|shukriya|dhanyavaad|ok|okay|theek hai|thik hai|badhiya|mast|good|nice)\b/.test(typed) && !changes) return reply("Aur kuch karna ho to bolo.");
  if (/\b(customers?|users?|grahak)\b/.test(t) && !/\border/.test(t)) return reply("Customers ki list Super Admin ke **Users** page par hai. Main orders aur products sambhalta hoon.");
  if (changes && NOT.test(t)) return reply("Theek hai, maine kuch nahi badla.");

  if (/\b(test|testing|jaanch)\b/.test(t)) return call("test_site");

  // announcement keeps the owner's own capital letters
  if (/\bannouncement\b/.test(t)) {
    const text = raw.match(/announcement[^:]*:\s*(.+)$/is)?.[1]?.trim();
    if (text) return call("set_announcement", { enabled: true, text });
    if (OFF.test(t)) return call("set_announcement", { enabled: false });
    if (ON.test(t)) return call("set_announcement", { enabled: true });
    return reply("Aise likho: **Announcement: Free delivery above 999**, ya **Announcement band karo**.");
  }

  if (/\bcoupons?\b/.test(t)) {
    const code = raw.match(/(?:coupons?|coupan|cupon|kupon|coupen)\s+(?:code\s+)?([A-Za-z0-9_-]{3,30})/i)?.[1];
    const named = code && !/^(code|kitne|hatao|sab|all|off|on|hai|he|ko|ka|ke|mujhe|muje|sare|saare)$/i.test(code) && !["dikhao", "band", "chalu", "delete", "banao", "karo"].includes(normalise(code.toLowerCase())) ? code.toUpperCase() : null;
    const create = /\b(banao|bana|create|naya)\b/.test(t);
    if (!named) return changes ? reply("Coupon ka code bhi likho. Jaise: **Coupon SAVE10 band karo**.") : call("list_coupons");
    if (DELETE.test(t)) return call("delete_coupon", { code: named });
    if (create) {
      const when = dateIn(t);
      const rest = (when ? t.replace(when.text, " ") : t).replace(named.toLowerCase(), " ");
      const percent = rest.match(/(\d+(?:\.\d+)?)\s*(?:%|percent)/);
      const min = rest.match(/\bmin(?:imum)?(?:\s*order)?\s*(?:₹|rs\.?)?\s*(\d+)/);
      const max = rest.match(/\bmax(?:imum)?(?:\s*discount)?\s*(?:₹|rs\.?)?\s*(\d+)/);
      const flat = percent ? null : numbers(rest.replace(min?.[0] || "\0", " ").replace(max?.[0] || "\0", " "));
      if (!when || (!percent && flat.length !== 1)) return reply("Discount aur aakhri date dono likho. Jaise: **Coupon SAVE10 banao 10% 31-01-2027 tak min 999**.");
      return call("create_coupon", {
        code: named, discount_type: percent ? "percentage" : "flat", discount_value: percent ? Number(percent[1]) : flat[0], expiry: `${when.iso}T23:59:00`,
        ...(min ? { min_order: Number(min[1]) } : {}), ...(max && percent ? { max_discount: Number(max[1]) } : {}),
      });
    }
    if (OFF.test(t)) return call("update_coupon", { code: named, active: false });
    if (ON.test(t)) return call("update_coupon", { code: named, active: true });
    return changes ? reply("Coupon mein kya karna hai? **band karo**, **chalu karo** ya **delete karo** likho.") : call("list_coupons");
  }

  if (/\bbanners?\b/.test(t)) {
    const on = ON.test(t), off = OFF.test(t);
    if (!on && !off) return call("list_banners");
    const [n] = numbers(t);
    if (!n) return reply("Banner ka number likho. Pehle **Banner dikhao** bolo, phir **Banner 1 band karo**.");
    return { find: ["list_banners", {}], then: (rows) => {
      const banner = list(rows)[n - 1];
      return banner ? call("set_banner", { id: banner.id, active: on && !off }) : reply(`Banner ${n} nahi mila. **Banner dikhao** se list dekho.`);
    } };
  }

  if (/\b(categories|category)\b/.test(t)) {
    const name = raw.match(/category\s+(.+?)\s+(?:banao|banav|bana do|create|add)\b/i)?.[1];
    if (name) return call("save_category", { name: name.trim() });
    return changes && !/\bdikhao\b/.test(t) ? reply("Nayi category ke liye: **Category Jackets banao**. Baaki badlav Categories page par karo.") : call("list_categories");
  }
  if (/\breviews?\b/.test(t)) return changes ? reply("Review chhupane ke liye Admin ka **Reviews** page kholo.") : call("list_reviews");
  if (/\brefunds?\b/.test(t)) return reply("Refund main nahi karta. Admin ka **Returns** ya **Orders** page kholo.");
  if (/\breturns\b/.test(t) || (/\breturn\b/.test(t) && !/\border\b/.test(t))) return changes ? reply("Return approve ya reject karne ke liye Admin ka **Returns** page kholo.") : call("list_returns");

  if (/\borders?\b/.test(t)) {
    const number = raw.match(/#([A-Za-z0-9-]+)/)?.[1] || raw.match(/\b((?=[A-Za-z0-9-]*\d)[A-Za-z]+-?[A-Za-z0-9-]*\d[A-Za-z0-9-]*)\b/)?.[1] || raw.match(/\border\s+(?:no\.?\s*|number\s*)?(\d{3,})\b/i)?.[1];
    const status = STATUSES.find(([re]) => re.test(t))?.[1];
    if (number) {
      if (/\bcancel\b/.test(t)) {
        const reason = REASONS.find(([re]) => re.test(t))?.[1];
        return reason ? call("cancel_order", { order: number, reason }) : reply(`Cancel ka reason bhi likho: **out of stock**, **customer ne bola**, **address problem**, **payment problem** ya **fraud**. Jaise: **Order ${number} cancel karo, out of stock**.`);
      }
      return status ? call("move_order", { order: number, status }) : call("list_orders", { search: number });
    }
    if (changes && !/\bdikhao\b/.test(t)) return reply("Order number bhi likho. Jaise: **Order ORDER-NUMBER ko packed karo**.");
    const when = period(t);
    if (when?.label === "Kal") return call("list_orders", { since: when.from, until: when.to });
    const wanted = /\bcancel/.test(t) ? "Cancelled" : /\b(pending|processing|baaki|baki)\b/.test(t) ? "Processing" : status;
    return call("list_orders", { ...(when ? { since: when.from } : {}), ...(wanted ? { status: wanted } : {}) });
  }

  if (/\b(sale|overview|report|analytics|paisa|paise|hisab)\b/.test(t) || (!changes && /\bbest\s*seller\b/.test(t))) {
    const when = period(t) || { from: day(-29), to: day() };
    return call("shop_overview", { from: when.from, to: when.to });
  }

  const size = t.match(SIZE)?.[1]?.toUpperCase();
  const wantsStock = /\b(stock|quantity|qty|inventory)\b/.test(t);
  if (wantsStock && !numbers(t).length && /\b(khatam|out|kaunsa|kaunse|konsa|konse|kis)\b/.test(t)) return call("list_products", { max_stock: 3, limit: 30 });

  // From here on it is about one product.
  const flag = changes && FLAGS.find(([re]) => re.test(t));
  const wantsPrice = /\b(price|rate|daam|mrp)\b/.test(t);
  const words = typeof product === "string" && product ? productWords(normalise(heard(product).toLowerCase())) : productWords(wantsStock && size ? t.replace(SIZE, " ") : t);
  // `product.slug`: the owner already pointed at one of the numbered cards.
  const one = (then) => ({ find: ["list_products", { search: product.slug || words.join(" "), limit: 10, choose: true }], then: (data) => {
    const rows = list(data?.products);
    const chosen = product.slug && rows.find((p) => p.slug === product.slug);
    if (chosen) return then(chosen);
    if (!rows.length) return reply(`"${words.join(" ")}" naam ka product nahi mila. **Products dikhao** likho, sahi naam mil jayega.`);
    // A guess (spelling, half a name) is never changed without checking the name first.
    if (data.exact === false) return reply(rows.length === 1 ? `Kaunsa product? Shayad ${rows[0].name}, haan bolo ya sahi naam bolo.` : `Kaunsa product? Shayad inme se koi, 1 se ${rows.length} tak number ya naam bolo.`);
    const exact = rows.filter((p) => String(p.name).toLowerCase() === words.join(" "));
    // Colours are searched too, so prefer the one product whose own name has every word.
    const named = rows.filter((p) => words.every((w) => String(p.name).toLowerCase().includes(w)));
    const pick = rows.length === 1 ? rows[0] : exact.length === 1 ? exact[0] : named.length === 1 && data.total === rows.length ? named[0] : null;
    return pick ? then(pick) : reply(`Kaunsa product? 1 se ${rows.length} tak number bolo, ya naam.`);
  } });

  const everything = () => call("list_products", { limit: 100 });
  const look = () => ({ find: ["list_products", { search: words.join(" "), limit: 30 }], then: (data) => {
    const rows = list(data?.products);
    if (rows.length) return reply(ANSWERS.list_products(data));
    return /\b(products|stock|price|dikhao)\b/.test(t) ? everything() : reply(CONFUSED(raw));
  } });

  if (/\b(new|naya|nayi|add|banao)\b/.test(typed) && changes && /\bproducts\b/.test(t)) return reply("Naya product Admin ke **Products** page se jodo, wahan photo bhi lagti hai.");
  if (!words.length && !product.slug) {
    if (!changes && (wantsPrice || wantsStock || /\b(products|dikhao)\b/.test(t))) return everything();
    return reply(wantsPrice || wantsStock || flag || DELETE.test(t) ? "Kaunsa product? Bas naam bolo." : CONFUSED(raw));
  }
  if (DELETE.test(t) || (/\bhatao\b/.test(t) && !flag && !wantsStock && !wantsPrice)) return one((p) => call("delete_product", { slug: p.slug }));
  if (flag) return one((p) => call("update_product", { slug: p.slug, [flag[1]]: !OFF.test(t) }));

  if (wantsPrice) {
    const all = numbers(t);
    if (!all.length && !changes) return look();
    if (!all.length) return reply("Naya price kitna? Jaise: **Black Hoodie ka price 1499 karo**.");
    if (RELATIVE.test(typed)) return reply("Naya price seedha rupaye mein likho. Jaise: **Black Hoodie ka price 1499 karo**.");
    const after = (re) => Number(t.replace(/(\d),(?=\d)/g, "$1").match(re)?.[1]) || null;
    const mrp = after(/\bmrp\s*(?:ko\s*|ka\s*)?(?:₹|rs\.?)?\s*(\d+)\b/);
    const price = after(/\b(?:price|rate|daam)\s*(?:ko\s*|ka\s*)?(?:₹|rs\.?)?\s*(\d+)\b/);
    if (mrp && all.length === 2) return one((p) => call("update_product", { slug: p.slug, price: price || all.find((v) => v !== mrp) || mrp, mrp }));
    if (all.length !== 1) return reply("Sirf ek naya price likho. Jaise: **Black Hoodie ka price 1499 karo**.");
    const onlyMrp = /\bmrp\b/.test(t) && !/\b(price|rate|daam)\b/.test(t);
    return one((p) => {
      // Without a discount the MRP follows the price (tools.js). With one, only the owner knows the new MRP.
      if (!onlyMrp && p.price < p.mrp && all[0] > p.mrp) return reply(`MRP kitna rakhna hai? Abhi ${rupees(p.mrp)} hai, naya price ${rupees(all[0])} us se zyada hai.`);
      return call("update_product", { slug: p.slug, [onlyMrp ? "mrp" : "price"]: all[0] });
    });
  }

  if (wantsStock) {
    const all = numbers(t);
    if (!all.length && !changes) return look();
    if (!all.length && !RELATIVE.test(typed)) return reply("Kitna stock rakhna hai? Ek number bolo.");
    if (RELATIVE.test(typed) || all.length !== 1) return reply("Kul stock ek number mein likho. Jaise: **Black Hoodie size M ka stock 20 karo**.");
    return one((p) => {
      const sizes = [...new Set(list(p.sizes).map((v) => v.size))];
      if (!size && list(p.sizes).length > 1) return reply(`Kaunsa size? ${p.name} mein ye hain: ${sizes.join(", ")}. Jaise: **${p.name} size ${sizes[0]} ka stock ${all[0]} karo**.`);
      const wanted = size || sizes[0];
      const hits = list(p.sizes).filter((v) => sizeKey(v.size) === sizeKey(wanted));
      // "red hoodie" is a name, not a choice of colour: look for the colour in what is left.
      const rest = t.replace(String(p.name).toLowerCase(), " ");
      const named = hits.filter((v) => rest.includes(String(v.color).toLowerCase()));
      const chosen = hits.length > 1 && named.length === 1 ? named[0].color : undefined;
      if (hits.length > 1 && !chosen) return reply(`Kaunsa colour? ${hits.map((v) => v.color).join(", ")}. Command mein colour bhi likho.`);
      return call("set_stock", { slug: p.slug, sizes: [{ size: hits[0]?.size ?? wanted, ...(chosen ? { color: chosen } : {}), stock: all[0] }] });
    });
  }

  return changes ? reply(CONFUSED(raw)) : look();
};

// Short on purpose: repeating the whole command list at every misunderstanding helps nobody.
const CONFUSED = (raw) => `"${raw.trim().slice(0, 60)}" samajh nahi aaya. Kya karna hai: **products**, **orders**, **stock**, **price**, **sale** ya **site test**? Saare commands ke liye **help** likho.`;

// ---- turning a finished tool into an answer --------------------------------------------------

const lines = (title, rows, empty) => (rows.length ? `${title}\n${rows.map((r) => `• ${r}`).join("\n")}` : empty);
const short = (v, n = 90) => String(v ?? "-").replace(/\s+/g, " ").slice(0, n);

// Products, orders and sales appear as cards on the page, so their answer is one short line.
const some = (total, shown) => (total > shown ? `, pehle ${shown} dikha raha hoon` : "");
const ANSWERS = {
  test_site: (r) =>
    `Test ho gaya: **${r.passed} pass, ${r.failed} fail, ${r.skipped} skipped**.\n` +
    (r.failed ? lines("Ye theek karna hai:", r.problems.filter((c) => c.status === "fail").map((c) => `${c.area}, ${c.name}: ${c.detail}`), "") : "Koi problem nahi mili.") +
    (r.skipped ? `\n${lines("Ye test nahi hua:", r.problems.filter((c) => c.status === "skipped").map((c) => `${c.name}: ${c.detail}`), "")}` : ""),
  list_orders: (r) => (r.total ? `**${r.total} order${r.total > 1 ? "s" : ""}** mile${some(r.total, list(r.orders).length)}.` : "Koi order nahi mila."),
  list_products: (r) => (!r.total ? "Koi product nahi mila." : r.total === 1 ? `Ye raha **${r.products[0].name}**.` : `**${r.total} products** mile${some(r.total, list(r.products).length)}.`),
  shop_overview: (r) => {
    const s = r.summary || {};
    return `Sale **${rupees(s.revenue)}**, **${s.orders ?? 0} orders**.${list(r.alerts).length ? " Kuch cheezon par dhyan dena hai." : ""}`;
  },
  list_coupons: (r) => lines("Coupons:", list(r).map((c) => `**${c.code}** ${c.discount_type === "percentage" ? `${Number(c.discount_value)}%` : rupees(c.discount_value)}, ${Number(c.active) ? "chalu" : "band"}, ${String(c.expiry).slice(0, 10)} tak`), "Koi coupon nahi hai."),
  list_banners: (r) => lines("Banners:", list(r).map((b, i) => `Banner ${i + 1}: ${b.name || b.title || "-"}, ${b.active ? "chalu" : "band"}`), "Koi banner nahi hai."),
  list_categories: (r) => lines("Categories:", list(r).map((c) => c.name), "Koi category nahi hai."),
  list_reviews: (r) => lines("Naye reviews:", list(r.reviews || r.items).slice(0, 10).map((v) => `${v.rating}/5 ${short(v.comment || v.body || v.text || v.title)}`), "Koi review nahi hai."),
  list_returns: (r) => lines("Returns:", list(r.returns || r.items).slice(0, 15).map((v) => `${v.orderNumber || v.order_number || v.id}: ${v.status}`), "Koi return request nahi hai."),
};

const lastCommand = (messages) => {
  for (let i = messages.length - 1; i >= 0; i -= 1) if (messages[i].role === "user" && typeof messages[i].content === "string") return i;
  return -1;
};

// When the last answer was a question ("Kaunsa product?", "Kaunsa size?"), a short message is the
// answer to it, so it is read together with the command that caused the question.
const ASKED = /^(Kaunsa (product|size|colour)\?|Cancel ka reason|Naya price kitna|MRP kitna|Kitna stock)/;
const SHOP_WORD = /\b(dikhao|orders?|products|coupons?|banners?|test|sale|help|price|stock|delete|announcement|category|categories|reviews?|returns?|cancel)\b/;
/** Is this a command of its own, or only a few words said in between? */
const isCommand = (text) => {
  const t = normalise(heard(text).toLowerCase());
  return SHOP_WORD.test(t) || FLAGS.some(([re]) => re.test(t)) || (/\b(karo|banao|band|chalu)\b/.test(t) && productWords(t).length > 0);
};

// The numbered cards the owner was last shown.
const choicesBefore = (messages, at) => {
  for (let i = at - 1; i > 0; i -= 1) {
    const result = Array.isArray(messages[i].content) && messages[i].role === "user" ? messages[i].content[0] : null;
    if (result?.type !== "tool_result") continue;
    const call = messages[i - 1].content.find?.((b) => b.type === "tool_use");
    if (call?.name !== "list_products" || !call.input.choose || result.is_error) return [];
    try {
      return list(JSON.parse(result.content).products);
    } catch {
      return [];
    }
  }
  return [];
};
// "pehla wala", "number two", "green wala" or a plain "haan" to the only card.
const choose = (text, rows) => {
  if (!rows.length) return null;
  const n = choiceNumber(text);
  if (n !== null) return { slug: rows.at(n < 0 ? n : n - 1)?.slug, tooFar: n > rows.length ? rows.length : 0 };
  if (rows.length === 1 && answerWord(text) === "yes") return { slug: rows[0].slug };
  const words = productWords(normalise(text.toLowerCase()));
  if (!words.length) return null;
  const hits = rows.filter((p) => {
    const own = `${p.name} ${list(p.sizes).map((v) => v.color).join(" ")}`.toLowerCase().split(/[^a-z0-9]+/);
    return words.every((w) => own.some((o) => closeTo(w, o)));
  });
  return hits.length === 1 ? { slug: hits[0].slug } : null;
};

const commandAt = (messages, at) => {
  const text = messages[at].content;
  const before = messages[at - 1]?.content;
  const question = Array.isArray(before) ? before.find((b) => b.type === "text")?.text.match(ASKED)?.[0] : null;
  if (!question || text.trim().split(/\s+/).length > 9) return { text };
  const previous = lastCommand(messages.slice(0, at));
  if (previous < 0) return { text };
  const asked = () => ({ ...commandAt(messages, previous), tooFar: 0 });
  if (question.includes("product")) {
    const choice = choose(text, choicesBefore(messages, at));
    if (choice?.tooFar) return { ...asked(), tooFar: choice.tooFar };
    if (choice?.slug) return { ...asked(), product: { slug: choice.slug } };
  }
  // "medium karo" and "1599 karo" are answers too, although "karo" alone starts many commands.
  const answersSize = question.includes("size") && SIZE.test(heard(`size ${text}`)) && !SHOP_WORD.test(normalise(text.toLowerCase()));
  const answersMrp = question.startsWith("MRP") && !/\b(stock|delete|dikhao)\b/.test(normalise(text.toLowerCase()));
  if (isCommand(text) && !question.startsWith("Cancel") && !answersSize && !answersMrp) return { text };
  if (question.includes("product")) return { ...asked(), product: text };
  const { text: first, ...rest } = asked();
  if (question.startsWith("MRP")) return { ...rest, text: `${first} mrp ${text.replace(/\b(mrp|price)\b/gi, " ").trim()}` };
  return { ...rest, text: `${first} ${text}` };
};

const toReply = (step) => (step.reply ? say(step.reply) : use(...step.call));

// Same contract as one Claude API request: the whole chat in, the next step out.
const think = async (messages) => {
  const at = lastCommand(messages);
  const command = commandAt(messages, at);
  if (command.tooFar) return say(`Kaunsa product? Sirf ${command.tooFar} card hain. 1 se ${command.tooFar} tak number bolo.`);
  const step = parse(command.text, command.product);
  const after = messages.slice(at + 1);
  if (!after.length) return step.find ? use(...step.find) : toReply(step);

  const call = after.at(-2).content.find((b) => b.type === "tool_use");
  const result = after.at(-1).content[0];
  if (result.is_error) return say(/owner said No/.test(result.content) ? "Theek hai, kuch nahi badla." : /expired/.test(result.content) ? "10 minute ho gaye the, isliye nahi kiya. Dobara bolo." : `Nahi hua: ${result.content}`);

  let data;
  try {
    data = JSON.parse(result.content);
  } catch {
    data = null;
  }
  if (step.find && after.length === 2) return data === null ? say("List bahut badi hai. Naam thoda pura likho.") : toReply(step.then(data));
  if (ANSWERS[call.name]) {
    if (data === null) return say("Jawab padh nahi paya. Dobara try karo.");
    if (call.name === "list_products" && call.input.max_stock !== undefined) {
      return say(data.total ? `**${data.total} product${data.total > 1 ? "s" : ""}** mein koi size khatam ho raha hai.` : "Sab theek hai, koi size khatam nahi ho raha.");
    }
    return say(ANSWERS[call.name](data));
  }
  return say("**Ho gaya.** Badlav save ho gaya hai.");
};

module.exports = { think, parse, isCommand, HELP };
