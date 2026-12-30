// The free brain: understands shop commands in Hinglish / English with plain rules. No AI, no key,
// no cost, nothing leaves the server. Used whenever ANTHROPIC_API_KEY is not set.
//
// It answers in the same shape as the Claude API, so everything around it (tools, live before/after,
// Yes / No card, Auto, site test) is exactly the same code. It never guesses: an unclear command
// gets a question or an example back, not a change.

const { randomUUID } = require("crypto");
const { closeTo, normalise } = require("./words");
const { heard, sizeKey, answerWord, choiceNumber, spelledCodes } = require("./spoken");
const rules = require("./brain-rules");

// `open`: the admin page to go to after the answer.
const say = (text, open) => ({ stop_reason: "end_turn", content: [{ type: "text", text }], ...(open ? { open } : {}) });
const use = (name, input = {}) => ({ stop_reason: "tool_use", content: [{ type: "tool_use", id: `cmd_${randomUUID()}`, name, input }] });
const rupees = (v) => `₹${Number(v || 0).toLocaleString("en-IN")}`;
const list = (v) => (Array.isArray(v) ? v : []);

const HELP = `Mujhe aise bolo:
• Aaj ke orders dikhao / Order 4 7 1 2 ko packed karo / Order 4 7 1 2 cancel karo
• Black Hoodie dikhao / Black Hoodie ka price 1499 karo / size M ka stock 20 karo
• Black Hoodie ka fabric badlo / size XXL add karo / Black Hoodie delete karo
• Product badalna hai / Naya product add karo
• Coupon banao / Coupon SAVE10 band karo
• Banner 1 band karo / Drop 2 live karo / Category Jackets banao
• Review 2 hide karo / Return 1 approve karo
• Announcement badlo / Support email badlo / Settings dikhao
• Orders page kholo
• Is hafte ki sale batao / Stock kahan khatam hai / Pura site test karo
• Puri website ka analysis karo / Pichli baar se kya badla`;

const OFF = /\b(off|band|bandh|hatao|hata|disable|remove|stop)\b/;
const ON = /\b(on|chalu|shuru|chalao|enable|start|activate)\b/;
const DELETE = /\b(delete|mita|mitao|uda|udao)\b/;
const NOT = /\b(mat|nahi|nahin|nhi|dont|don't|do not|not)\b/;
const RELATIVE = /%|\b(percent|kam|zyada|jyada|badha|badhao|badhana|ghata|ghatao|increase|decrease|reduce|less|more|half|aadha|double|plus|minus)\b/;
const FLAGS = [[/\bbest\s*seller\b/, "best_seller", "best seller"], [/\bnew\s*arrival\b/, "new_arrival", "new arrival"], [/\btrending\b/, "trending", "trending"], [/\blimited(\s*edition)?\b/, "limited_edition", "limited edition"]];
const SIZES = /(?:\bsize\s+)?(?<![\'\w-])(xxs|xs|s|m|l|xl|xxl|xxxl|[2-5]xl|free size)(?![\'\w-])(?:\s+size)?/g;
const hasSize = (t) => new RegExp(SIZES.source).test(t);
const FILLER = new Set(
  ("muje mujhe mujko mujhko mane mne hame hamko humko hume sab sabhi sare saare saari sari sara all badha badhi badhe total pura puri pure poora poori pls yaar yar bro bhadve bhadva sir ji are arre oye ek baar jara zara kya kaise kaisa kaun kaunsa kaunse konsa konse which what how much many " +
    "abhi abhi ke liye wo woh ye yeh is us isko usko iska uska unka unke inka jo jitne jitna jitni website shop store dukan ma na nu ni no aur bhi sirf only please thoda jaldi chahiye chaiye current latest new naye naya nayi recent dikhao check " +
    "ka ki ke ko kaa se me mein main par pe aur and the a an of to for is it in on off mera meri mere apna wala wali wale karo kar kardo krdo kr do de dena dikhao dikha batao bata " +
    "show me set change badlo badal update price rate daam mrp stock quantity qty size product products item kitna kitni kitne hai hain he h rupees rupaye rs inr banao please pls plz bhai now ab " +
    "dijiye dijiyega dena kariye kijiye kariyega laga lagao lagana rupay rupaya rupaiye can could you want would like it be should will put give isse use hello haan matlab theek mein bolo sun suno " +
    "delete hatao hata band chalu kholo add jodo page number best seller bestseller new arrival trending limited edition label tag details detail search dhundo wise colour color ho hona chahiye rakho rakh").split(" ")
);

const day = (offset = 0) => new Date(Date.now() + 5.5 * 3600e3 + offset * 864e5).toISOString().slice(0, 10);
const period = (t) => {
  if (/\b(kal|yesterday)\b/.test(t)) return { from: day(-1), to: day(-1), label: "Kal" };
  if (/\b(hafte|hafta|week)\b/.test(t)) return { from: day(-6), to: day(), label: "Pichle 7 din" };
  if (/\b(mahine|mahina|month)\b/.test(t)) return { from: day(-29), to: day(), label: "Pichle 30 din" };
  if (/\b(aaj|aj|today)\b/.test(t)) return { from: day(), to: day(), label: "Aaj" };
  return null;
};

const numbers = (t) => [...t.replace(/(\d),(?=\d)/g, "$1").matchAll(/(?<![\w-])(?:₹|rs\.?\s*)?(\d+(?:\.\d+)?)(?![\w-])/g)].map((m) => Number(m[1]));
const productWords = (t) =>
  t.replace(/[₹,?!:"()]/g, " ").replace(/\.(\s|$)/g, " ").split(/\s+/).filter((w) => w && !FILLER.has(w) && !/^\d+(\.\d+)?$/.test(w));

// "Product badalna hai", "Black Hoodie edit karo": a change is wanted, but not yet which one.
const EDIT = /\b(badlo|change|update|edit|modify|sudharo|sudharna)\b/;
const EDIT_WORDS = /\b(edit|modify|sudharo|sudharna|kuch|cheez|chij|details?|jankari)\b/g;
const wantsEdit = (t) => EDIT.test(t) && !/\d/.test(t) && !/\b(sale|website|settings?|theme|password|orders?|coupons?|banners?|drops?|reviews?|returns?|announcement|category|categories|price|mrp|stock)\b/.test(t) && !FLAGS.some(([re]) => re.test(t));
// The answer to "... mein kya badalna hai?" starts with what is to change.
const FACT = /^(?:(?:iska|iski|iske|isme|uska|uski|naya|nayi|sirf|bas)\s+)*(?:price|best price|mrp|stock|naam|name|category|fabric|material|description|sizes?|colou?rs?|fit|fitting|coverage|tags?|wash ?care|photos?|images?|best\s*seller|new\s*arrival|trending|limited|(?:xxs|xs|s|m|l|xl|xxl|xxxl)\s+(?:ka|ko|mein)\b)/;

// Finds the one product that is meant. `product` is what the owner answered to "Kaunsa product?": a name,
// or { slug } of the card they pointed at.
const oneProduct = (product, words, then) => ({ find: ["list_products", { search: product.slug || words.join(" "), limit: 10, choose: true }], then: (data) => {
  const reply = (text) => ({ reply: text });
  const rows = list(data?.products);
  const chosen = product.slug && rows.find((p) => p.slug === product.slug);
  if (chosen) return then(chosen);
  if (!rows.length) return reply(`"${words.join(" ")}" naam ka product nahi mila. **Products dikhao** bolo, sahi naam mil jayega.`);
  // A guess (spelling, half a name) is never changed without checking the name first.
  if (data.exact === false) return reply(rows.length === 1 ? `Kaunsa product? Shayad ${rows[0].name}, haan bolo ya sahi naam bolo.` : `Kaunsa product? Shayad inme se koi, 1 se ${rows.length} tak number ya naam bolo.`);
  const exact = rows.filter((p) => String(p.name).toLowerCase() === words.join(" "));
  // Colours are searched too, so prefer the one product whose own name has every word.
  const named = rows.filter((p) => words.every((w) => String(p.name).toLowerCase().includes(w)));
  const pick = rows.length === 1 ? rows[0] : exact.length === 1 ? exact[0] : named.length === 1 && data.total === rows.length ? named[0] : null;
  return pick ? then(pick) : reply(`Kaunsa product? 1 se ${rows.length} tak number bolo, ya naam.`);
} });

const ANALYSE = /\b(anal[iy][sz]\w*|analisis|enal[iy]s\w*|vishleshan)\b/;

// "Number 2 fix karo", "fix karo": a problem of the last website analysis. It becomes the ordinary command
// for that change, so the usual question, Yes / No card and save follow.
const FIX = /\b(fix|fiks|repair|solve|(?:theek|thik) (?:karo|kar do|kardo|karna|kar))\b/;
const fixIn = (text, report) => {
  const low = heard(text).toLowerCase().replace(/[.!?,]/g, " ");
  if (!FIX.test(low)) return null;
  if (!report) return { answer: "Pehle **puri website ka analysis karo** bolo, phir problem ka number bolo." };
  const { problems } = report;
  if (!problems.length) return { answer: "Analysis mein koi problem nahi mili." };
  const said = low.replace(FIX, " ").replace(/\b(problem|issue|isko|ise|iska|ye|yeh|sab|do|kar)\b/g, " ").trim();
  const n = choiceNumber(said);
  if (n > problems.length) return { answer: `Sirf ${problems.length} problem hain. 1 se ${problems.length} tak number bolo.` };
  if (said.replace(/\b(karo|please|ko|jaldi)\b/g, "").trim() && !n) return null;
  const at = n ? (n < 0 ? problems.length : n) : problems.findIndex((p) => p.fixes.length) + 1;
  const problem = problems[at - 1];
  if (!problem) return { answer: "Jo awaaz se theek ho sakta tha wo ho gaya. Baaki ka tarika card par likha hai." };
  if (problem.fixed) return { answer: `Number ${at} pehle hi theek ho chuka hai.` };
  const [fix] = problem.fixes;
  if (!fix) return { answer: `Number ${at} awaaz se theek nahi hota. Tarika card par likha hai.`, open: problem.open };
  return { text: fix.text, ...(fix.slug ? { product: { slug: fix.slug } } : {}) };
};

// Which kind of command is it? Returns { reply } to answer at once, { call } to run one tool, or
// { find, then } to look something up first and decide with the live result.
// `product` is the name given in answer to "Kaunsa product?"; it replaces the unclear one.
// `raw` may carry the answers to earlier questions: " ; short fact" and, last, " :: words kept as said".
const parse = (raw, product = "", from = {}) => {
  const [main, ...kept] = raw.split(" :: ");
  const value = kept.length ? kept.join(" :: ") : null;
  const said = main.replace(/[’‘]/g, "'").replace(/\s+/g, " ").trim();
  const answer = said.includes(" ; ") ? said.split(" ; ").at(-1) : null;
  const typed = heard(said).toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, " ").trim();
  // "check karo" means "show me", except for the site itself, where it means "test".
  const t = normalise(typed)
    .replace(/\b(website|sab kuch)\b(.*)\b(check|chek|chk)\b/, "$1$2test")
    .replace(/\b(check|chek|chk)\b(.*)\bwebsite\b/, "test$2website")
    .replace(/\b(check|chek|chk)(\s+karo)?\b/g, "dikhao")
    .replace(/\bdikhao karo\b/g, "dikhao");
  const reply = (text) => ({ reply: text });
  const call = (name, input) => ({ call: [name, input] });
  const changes = /\b(karo|set|change|badlo|badal|update|delete|hatao|band|chalu|cancel|banao|add|rakho)\b/.test(t);

  if (answer === null && value === null) {
    const page = rules.navigation(said);
    if (page) return { reply: page.text, open: page.open };
  }

  if (/^(hi+|hello|hey|hii|namaste|ram ram|jay)\b/.test(typed) && typed.split(" ").length <= 3) return reply("Namaste! Bolo kya karna hai. Saare commands ke liye **help** likho.");
  if (/^(help|madad|commands?)\b/.test(typed) || /\bkya kya? ?(kar|karega|karoge|kr) ?(sakt|sakte)?/.test(typed)) return reply(HELP);
  if (/^(thanks?|thank you|shukriya|dhanyavaad|ok|okay|theek hai|thik hai|badhiya|mast|good|nice)\b/.test(typed) && !changes) return reply("Aur kuch karna ho to bolo.");
  if (/\b(customers?|users?|grahak)\b/.test(t) && !/\b(orders?|coupons?|returns?|reviews?|alerts?)\b/.test(t) && value === null) return reply("Customers ki list Super Admin ke **Users** page par hai. Main orders aur products sambhalta hoon.");
  // A "nahi" inside words that are to be written down ("wash care: bleach mat karo") is not a refusal.
  const writes = /\b(description|wash ?care|announcement|reason|kyunki|because)\s+(?!mat |nahi )(\S+\s+){3}/.test(t);
  if (changes && value === null && !writes && NOT.test(t.split(" ; ")[0].replace(/stock nahi/, "stock"))) return reply("Theek hai, maine kuch nahi badla.");

  if (answer === null && value === null && !product && answerWord(said)) return reply("Abhi haan ya nahi ke liye kuch nahi hai. Kya karna hai?");

  if (value === null && !product) {
    if (/\bkya (kya )?badl[aei]\b|\b(pichl[aie]|last)\b.*\b(badl[aei]|badlav|chang(e|ed|es)|fark|farak|compare)\b/.test(typed)) return call("compare_analysis");
    if ((ANALYSE.test(typed) && !/\b(sale|orders?|products)\b/.test(t)) || (/\bwebsite\b/.test(t) && /\b(security|score|seo|speed)\b/.test(t))) return call("analyse_site");
  }
  if (/\btest\b/.test(t) && !/\breturns?\b/.test(t)) return call("test_site");

  const pickProduct = (words) => (then) => oneProduct(product, words, then);
  const wordsOf = (text) => (typeof product === "string" && product ? productWords(normalise(heard(product).toLowerCase())) : productWords(normalise(heard(text.replace(/\bid:x\w+/g, " ")).toLowerCase())));
  const one = (who, then) => {
    const names = wordsOf(who);
    return names.length || product.slug ? pickProduct(names)(then) : reply("Kaunsa product? Bas naam bolo.");
  };
  const about = { t, said, raw, value, answer, from, numbers, period, one };
  // "Black Hoodie ki category Jackets karo" is about the hoodie; "Jackets category delete karo" is not.
  const productsCategory = Boolean(product) || /\S+ (ka|ki|ke) (category|categories)\b(?! (ka|ki|ko|ke)\b)/.test(t) || /\bcategory (of|for)\b/.test(t);
  const step =
    rules.announcementRule(about) || (product ? null : rules.settingRule(about) || rules.couponRule(about) || rules.bannerRule(about) || rules.dropRule(about) || rules.reviewRule(about) || rules.returnRule(about) || rules.orderRule(about)) ||
    (productsCategory ? null : rules.categoryRule(about)) || rules.productText(about) || rules.productSizes(about);
  if (step) return step;
  if (value === null && wantsEdit(t)) {
    if (/\b(photos?|images?|tasveer)\b/.test(t)) return { reply: "Photo awaaz se nahi badalti. Products page khol raha hoon.", open: "/admin/products" };
    const ask = /\b(sizes?|colou?rs?)\b/.test(t) ? "Jaise **size XXL add karo** ya **size S hatao**." : "**Price**, **MRP**, **stock**, **naam**, **category**, **fabric**, **description** ya **size**? Doosra product ho to uska naam bolo.";
    return one(t.replace(EDIT_WORDS, " ").replace(/\b(sizes?|colou?rs?)\b/g, " "), (p) => ({ ...reply(`${p.name} mein kya badalna hai? ${ask}`), slug: p.slug }));
  }
  if (/\brefunds?\b/.test(t)) return { reply: "Refund main nahi karta. Returns page khol raha hoon.", open: "/admin/returns" };

  if (/\b(sale|overview|report|analytics|paisa|paise|hisab)\b/.test(t) || (!changes && /\bbest\s*seller\b/.test(t))) {
    const when = period(t) || { from: day(-29), to: day() };
    return call("shop_overview", { from: when.from, to: when.to });
  }

  if (product.slug && !changes) return call("get_product", { slug: product.slug });
  const wantsStock = /\b(stock|quantity|qty|inventory)\b/.test(t);
  if (wantsStock && !numbers(t).length && /\b(khatam|out|kaunsa|kaunse|konsa|konse|kis)\b/.test(t)) return call("list_products", { max_stock: 3, limit: 30 });

  // From here on it is about one product.
  const flag = changes && FLAGS.find(([re]) => re.test(t));
  const wantsPrice = /\b(price|rate|daam|mrp)\b/.test(t);
  const sizes = wantsStock ? rules.sizesIn(t) : [];
  const words = wordsOf(wantsStock ? t.replace(SIZES, " ") : t);
  const pick = pickProduct(words);

  const everything = () => call("list_products", { limit: 100 });
  const look = () => ({ find: ["list_products", { search: words.join(" "), limit: 30 }], then: (data) => {
    const rows = list(data?.products);
    if (rows.length) return reply(ANSWERS.list_products(data));
    return /\b(products|stock|price|dikhao)\b/.test(t) ? everything() : reply(CONFUSED(raw));
  } });

  if (/\b(new|naya|nayi|add|banao)\b/.test(typed) && changes && /\bproducts\b/.test(t)) return reply("Naya product banane ke liye bolo: **Naya product add karo**.");
  if (!words.length && !product.slug) {
    if (!changes && (wantsPrice || wantsStock || /\b(products|dikhao)\b/.test(t))) return everything();
    return reply(wantsPrice || wantsStock || flag || DELETE.test(t) ? "Kaunsa product? Bas naam bolo." : CONFUSED(raw));
  }
  if (DELETE.test(t) || (/\bhatao\b/.test(t) && !flag && !wantsStock && !wantsPrice)) return pick((p) => call("delete_product", { slug: p.slug }));
  if (flag) return pick((p) => call("update_product", { slug: p.slug, [flag[1]]: !OFF.test(t) }));

  if (/\bbest price\b/.test(t) && changes) {
    const all = numbers(t);
    if (all.length !== 1) return reply("Naya price kitna? Jaise **1499**.");
    return pick((p) => call("update_product", { slug: p.slug, best_price: all[0] }));
  }
  if (wantsPrice) {
    const all = numbers(t);
    if (!all.length && !changes) return look();
    if (!all.length) return reply("Naya price kitna? Jaise: **Black Hoodie ka price 1499 karo**.");
    if (RELATIVE.test(typed)) return reply("Naya price seedha rupaye mein likho. Jaise: **Black Hoodie ka price 1499 karo**.");
    const after = (re) => Number(t.replace(/(\d),(?=\d)/g, "$1").match(re)?.[1]) || null;
    const mrp = after(/\bmrp\s*(?:ko\s*|ka\s*)?(?:₹|rs\.?)?\s*(\d+)\b/);
    const price = after(/\b(?:price|rate|daam)\s*(?:ko\s*|ka\s*)?(?:₹|rs\.?)?\s*(\d+)\b/);
    if (mrp && all.length === 2) return pick((p) => call("update_product", { slug: p.slug, price: price || all.find((v) => v !== mrp) || mrp, mrp }));
    if (all.length !== 1) return reply("Sirf ek naya price likho. Jaise: **Black Hoodie ka price 1499 karo**.");
    const onlyMrp = /\bmrp\b/.test(t) && !/\b(price|rate|daam)\b/.test(t);
    return pick((p) => {
      // Without a discount the MRP follows the price (tools.js). With one, only the owner knows the new MRP.
      if (!onlyMrp && p.price < p.mrp && all[0] > p.mrp) return reply(`MRP kitna rakhna hai? Abhi ${rupees(p.mrp)} hai, naya price ${rupees(all[0])} us se zyada hai.`);
      return call("update_product", { slug: p.slug, [onlyMrp ? "mrp" : "price"]: all[0] });
    });
  }

  if (wantsStock) {
    const all = numbers(t);
    if (!all.length && !changes) return look();
    if (!all.length && !RELATIVE.test(typed)) return reply("Kitna stock rakhna hai? Ek number bolo.");
    const every = /\b(sab|sabhi|saare|sare|har|all|every)\b/.test(t) && !sizes.length;
    if (RELATIVE.test(typed) || (all.length !== 1 && all.length !== sizes.length)) return reply("Har size ka kul stock ek number mein bolo. Jaise: **Black Hoodie size M ka stock 20 karo**.");
    return pick((p) => {
      const rows = list(p.sizes);
      const has = [...new Set(rows.map((v) => v.size))];
      if (!sizes.length && !every && rows.length > 1) return reply(`Kaunsa size? ${p.name} mein ye hain: ${has.join(", ")}. Ya **sab size** bolo.`);
      // "red hoodie" is a name, not a choice of colour: look for the colour in what is left.
      const rest = t.replace(String(p.name).toLowerCase(), " ");
      const next = [];
      for (const [i, wanted] of (sizes.length ? sizes : has).entries()) {
        const stock = all.length === 1 ? all[0] : all[i];
        const hits = rows.filter((v) => sizeKey(v.size) === sizeKey(wanted));
        const named = hits.filter((v) => rest.includes(String(v.color).toLowerCase()));
        if (every && !named.length) next.push(...hits.map((v) => ({ size: v.size, ...(hits.length > 1 ? { color: v.color } : {}), stock })));
        else if (hits.length > 1 && named.length !== 1) return reply(`Kaunsa colour? ${hits.map((v) => v.color).join(", ")}.`);
        else next.push({ size: hits[0]?.size ?? wanted, ...(hits.length > 1 ? { color: named[0].color } : {}), stock });
      }
      return call("set_stock", { slug: p.slug, sizes: next });
    });
  }

  return changes ? reply(CONFUSED(raw)) : look();
};

// Short on purpose: repeating the whole command list at every misunderstanding helps nobody.
const CONFUSED = (raw) => `"${raw.trim().slice(0, 60)}" samajh nahi aaya. Kya karna hai: **products**, **orders**, **stock**, **price**, **sale** ya **site test**? Saare commands ke liye **help** likho.`;

// ---- turning a finished tool into an answer --------------------------------------------------

const lines = (title, rows, empty) => (rows.length ? `${title}\n${rows.map((r) => `• ${r}`).join("\n")}` : empty);

// Products, orders and sales appear as cards on the page, so their answer is one short line.
const some = (total, shown) => (total > shown ? `, pehle ${shown} dikha raha hoon` : "");
const count = (n, one, many = `${one}s`) => (n ? `**${n} ${n === 1 ? one : many}** ${n === 1 ? "hai" : "hain"}.` : `Abhi koi ${one} nahi hai.`);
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
  get_product: (r) => `Ye raha **${r.name}**.`,
  list_coupons: (r) => count(list(r).length, "coupon"),
  list_banners: (r) => count(list(r).length, "banner"),
  list_drops: (r) => count(list(r).length, "drop"),
  list_categories: (r) => count(list(r).length, "category", "categories"),
  list_reviews: (r) => count(r.pagination?.total ?? list(r.reviews).length, "review"),
  list_returns: (r) => count(r.pagination?.total ?? list(r.returns).length, "return"),
  get_settings: () => "Ye rahi store settings.",
  analyse_site: (r) => {
    const n = (v) => (v === null ? "check nahi hua" : `**${v}**`);
    const top = r.problems.slice(0, 3).map((p) => p.title);
    return `Security ${n(r.scores.security)}, Speed ${n(r.scores.speed)}, Shop ${n(r.scores.shop)}, SEO ${n(r.scores.seo)}. Kul score ${n(r.scores.overall)}, 100 mein se.\n` +
      `${r.checks.ran} mein se ${r.checks.passed} check theek, ${r.notChecked.length} check nahi hue.\n` +
      (top.length ? `${lines("Sabse zaroori:", top, "")}\n` : "Koi problem nahi mili.\n") +
      `**${r.pendingTotal}** kaam baaki hain.\nAchha score ka matlab ye nahi ki site hack nahi ho sakti.${r.saved ? "" : "\nYe result save nahi hua."}`;
  },
  compare_analysis: (r) => {
    if (r.have < 2) return r.have ? "Abhi ye pehla result hai. Agli baar analysis ke baad bata paunga kya badla." : "Koi pichla result nahi hai. **Puri website ka analysis karo** bolo.";
    const { from, to } = r.scores.overall;
    const score = from === null || to === null ? "Kul score compare nahi ho sakta" : from === to ? `Kul score wahi hai, ${to}` : `Kul score ${from} se ${to} ho gaya`;
    return `${score}. ${r.fixed.length} problem theek hui, ${r.added.length} nayi aayi.`;
  },
};

const lastCommand = (messages) => {
  for (let i = messages.length - 1; i >= 0; i -= 1) if (messages[i].role === "user" && typeof messages[i].content === "string") return i;
  return -1;
};

// When the last answer was a question ("Kaunsa product?", "Kaunsa size?"), a short message is the
// answer to it, so it is read together with the command that caused the question.
const ASKED = /^(Bolo, |Kaunsa (product|size|colour|banner|drop|review|return|coupon|category|alert)\?|Cancel ka reason|Naya price kitna|MRP kitna|Kitna (stock|discount)|Har size ke liye|Kab tak chalega|Coupon ka code bolo|Category ka naam bolo|Order number\?|Tracking number|Kaisi condition|Refund milega|(Banner|Drop|Coupon|Category) mein kya|.{1,200} mein kya badalna hai\?)/;
const VERBATIM = /^(Bolo, |Cancel ka reason)/;
const DROP = /^(cancel|rehne do|rahne do|chhod do|chhodo|chod do|jane do|kuch nahi)( karo| kar do)?[.!]?$/i;
const asksNow = (messages, at) => {
  const before = messages[at - 1]?.content;
  return Array.isArray(before) && messages[at - 1].role === "assistant" ? before.find((b) => b.type === "text")?.text.match(ASKED)?.[0] || null : null;
};
/** Is the agent waiting for the answer to its own question? */
const openQuestion = (messages) => Boolean(asksNow(messages, messages.length));
const SHOP_WORD = /\b(dikhao|orders?|products|coupons?|banners?|test|sale|help|price|stock|delete|announcement|category|categories|reviews?|returns?|cancel|fix)\b/;
/** Is this a command of its own, or only a few words said in between? */
const isCommand = (text) => {
  const t = normalise(heard(text).toLowerCase());
  return SHOP_WORD.test(t) || ANALYSE.test(t) || /\bkya badla\b/.test(text.toLowerCase()) || FLAGS.some(([re]) => re.test(t)) || (/\b(karo|banao|band|chalu)\b/.test(t) && productWords(t).length > 0);
};

const KIND_OF = { list_products: "product", list_orders: "order", list_banners: "banner", list_drops: "drop", list_reviews: "review", list_returns: "return", list_coupons: "coupon", list_categories: "category" };
// The numbered list the owner was last shown: { kind, rows, input }.
const lastList = (messages, at) => {
  for (let i = at - 1; i > 0; i -= 1) {
    const result = Array.isArray(messages[i].content) && messages[i].role === "user" ? messages[i].content[0] : null;
    if (result?.type !== "tool_result") continue;
    const call = messages[i - 1].content.find?.((b) => b.type === "tool_use");
    const kind = KIND_OF[call?.name];
    if (!kind) continue;
    if (result.is_error) return null;
    try {
      const data = JSON.parse(result.content);
      const rows = kind === "product" ? list(data.products) : kind === "order" ? list(data.orders) : rules.KINDS[kind].rows(data);
      return { kind, rows, input: call.input || {}, data };
    } catch {
      return null;
    }
  }
  return null;
};
const choicesBefore = (messages, at) => {
  const shown = lastList(messages, at);
  return shown?.kind === "product" ? shown.rows : [];
};
// The product last shown alone or changed: "product badalna hai" is about that one.
const PRODUCT_TOOLS = new Set(["get_product", "update_product", "set_stock", "add_sizes", "remove_sizes"]);
const openProduct = (messages, at) => {
  for (let i = at - 1; i > 0; i -= 1) {
    const result = Array.isArray(messages[i].content) && messages[i].role === "user" ? messages[i].content[0] : null;
    if (result?.type !== "tool_result") continue;
    const call = messages[i - 1].content.find?.((b) => b.type === "tool_use");
    if (PRODUCT_TOOLS.has(call?.name)) return call.input?.slug || null;
    if (call?.name === "delete_product" || call?.name === "create_product") return null;
    if (call?.name === "list_products") {
      const rows = choicesBefore(messages, i + 1);
      return rows.length === 1 ? rows[0].slug : null;
    }
  }
  return null;
};
const orderNumber = (row) => row.number || row.order_number || row.orderNumber || row.order;

// "number 2 hide karo", "doosra wala kholo", "iska price 999 karo": a row of the list on the screen.
const NOUN = /\b(products|orders?|banners?|drops?|reviews?|returns?|coupons?|category|categories)\b/;
const POINT = /\b(?:(?<!(?:order|phone|support|contact|tracking|price|stock|mrp) )(?:number|no)\s+(\d{1,2})(?!\d)(?!\s+(?:par|pe|jagah|place|position)\b)|(\S+)\s+(?:wala|wale|wali)\b)/;
const pointed = (messages, at, text) => {
  const shown = lastList(messages, at);
  if (!shown?.rows.length) return null;
  const low = heard(`number ${text}`).slice(7).toLowerCase();
  const noun = normalise(low).match(NOUN)?.[1];
  const kind = noun?.replace(/ies$/, "y").replace(/s$/, "");
  if (kind && kind !== shown.kind) return null;
  let phrase = null, n = null;
  const near = kind && low.match(new RegExp(`\\b${kind}s?\\s+(?:number\\s+)?(\\d{1,2})(?![\\w%-])(?!\\s+(?:percent|din|star|\\w\\b|\\d))`));
  const hit = low.match(POINT);
  if (near && kind !== "coupon") [phrase, n] = [near[0], Number(near[1])];
  else if (hit) [phrase, n] = [hit[0], hit[1] ? Number(hit[1]) : choiceNumber(hit[2])];
  else if (shown.rows.length === 1) {
    const it = low.match(/^(?:iska|isko|iski|iske|isme|ismein|uska|usko|uski)\b/);
    if (it) [phrase, n] = [it[0], 1];
  }
  if (!phrase || !n) return null;
  if (n > shown.rows.length) return { tooFar: shown.rows.length, kind: shown.kind };
  const row = shown.rows.at(n < 0 ? n : n - 1);
  const rest = low.replace(phrase, " ").replace(/^\s*(ka|ki|ke|ko)\b/, " ").trim();
  if (shown.kind === "product") return { text: rest || "dikhao", product: { slug: row.slug } };
  if (shown.kind === "order") return { text: `order ${orderNumber(row)} ${rest}` };
  return { text: `${rules.idToken(shown.kind, rules.KINDS[shown.kind].id(row))} ${rest}`, from: shown.kind === "coupon" ? {} : shown.input };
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

const short = (text, answer) => {
  const [main, ...kept] = text.split(" :: ");
  return [`${main} ; ${answer.replace(/ ?(::|;) ?/g, " ").trim()}`, ...kept].join(" :: ");
};
const commandAt = (messages, at, report) => {
  const text = messages[at].content.replace(/ (::|;) /g, " ");
  const question = asksNow(messages, at);
  const fresh = () => {
    const fix = fixIn(text, report);
    if (fix) return fix;
    const row = pointed(messages, at, text);
    if (row) return row;
    const t = normalise(heard(text).toLowerCase().replace(/[.!?]+$/, ""));
    const slug = wantsEdit(t) && !productWords(t.replace(EDIT_WORDS, " ").replace(/\b(photos?|images?|sizes?|colou?rs?)\b/g, " ")).length ? openProduct(messages, at) : null;
    return slug ? { text, product: { slug } } : { text };
  };
  if (!question) return fresh();
  const previous = lastCommand(messages.slice(0, at));
  if (previous < 0) return fresh();
  const plain = normalise(heard(text).toLowerCase().replace(/[.!?]+$/, ""));
  if (!question.startsWith("Refund") && (DROP.test(text.trim()) || answerWord(text) === "no")) return { dropped: true };
  // "orders dikhao" and "products page kholo" are never what the owner wants written down.
  if (/\b(dikhao|kholo)$/.test(plain) && plain.split(" ").length <= 5 && !question.includes("product")) return fresh();
  const asked = () => ({ ...commandAt(messages, previous, report), tooFar: 0 });
  if (question.endsWith("mein kya badalna hai?")) {
    if (FACT.test(plain)) {
      const before = asked();
      const slug = before.product?.slug || parse(before.text, before.product).then?.(lastList(messages, at)?.data)?.slug;
      const verb = /\b(karo|badlo|change|update|set|add|jodo|hatao|remove|rakho|band)\b/.test(plain);
      const bare = /^\S+( ?(price|care|seller|arrival))?$/.test(plain) && !FLAGS.some(([re]) => re.test(plain));
      if (slug) return { text: verb ? text : `${text.replace(/[.!?]+$/, "")} ${bare ? "badlo" : "karo"}`, product: { slug } };
    }
    return isCommand(text) || wantsEdit(plain) ? fresh() : { text: "product badlo", product: text };
  }
  if (VERBATIM.test(question)) {
    const { text: first, ...rest } = asked();
    return { ...rest, text: `${first.split(" :: ")[0]} :: ${text.trim()}` };
  }
  if (text.trim().split(/\s+/).length > 12) return fresh();

  if (question.includes("product")) {
    const choice = choose(text, choicesBefore(messages, at));
    if (choice?.tooFar) return { ...asked(), tooFar: choice.tooFar, kind: "product" };
    if (choice?.slug) return { ...asked(), product: { slug: choice.slug } };
  }
  const kind = question.match(/^Kaunsa (banner|drop|review|return|coupon|category)/)?.[1];
  if (kind && (!isCommand(text) || new RegExp(`^${kind}\\b`).test(plain))) {
    const shown = lastList(messages, at);
    const n = choiceNumber(text.replace(new RegExp(`\\b${kind}\\b`, "i"), " "));
    const { text: first, ...rest } = asked();
    if (shown?.kind === kind) {
      if (n > shown.rows.length) return { ...rest, text: first, tooFar: shown.rows.length, kind };
      const row = n ? shown.rows.at(n < 0 ? n : n - 1) : null;
      const found = row ? { row } : rules.oneOf(kind, `${kind} ${plain}`, (x) => ({ row: x })).then(shown.data);
      if (found.row) return { ...rest, from: kind === "coupon" ? {} : shown.input, text: `${rules.idToken(kind, rules.KINDS[kind].id(found.row))} ${first}` };
    }
    return { ...rest, text: short(first, text) };
  }

  const answersWhat = /mein kya$/.test(question) && !NOUN.test(plain);
  // "medium karo" and "1599 karo" are answers too, although "karo" alone starts many commands.
  const answersSize = question.includes("size") && (hasSize(heard(`size ${text}`).toLowerCase()) || /\b(sab|sabhi|all)\b/.test(plain)) && !SHOP_WORD.test(plain.replace(/\bstock\b/, ""));
  const answersMrp = question.startsWith("MRP") && !/\b(stock|delete|dikhao)\b/.test(plain);
  const answersFact = /^(Order number|Tracking|Kaisi|Refund|Kab tak|Kitna|Category ka naam|Coupon ka code|Kaunsa alert|Har size)/.test(question) && !NOUN.test(plain.replace(/^(order|coupon|category|return)\b/, ""));
  if (isCommand(text) && !answersSize && !answersMrp && !answersWhat && !answersFact) return fresh();
  if (question.includes("product")) return { ...asked(), product: text };
  const { text: first, ...rest } = asked();
  if (question.startsWith("MRP")) return { ...rest, text: `${first} mrp ${text.replace(/\b(mrp|price)\b/gi, " ").trim()}` };
  if (question.startsWith("Refund")) return { ...rest, text: short(first, `refund ${answerWord(text) === "no" ? "nahi" : answerWord(text) === "yes" ? "haan" : text}`) };
  if (question.startsWith("Kaisi")) return { ...rest, text: short(first, `condition ${text}`) };
  if (question.startsWith("Order number")) return { ...rest, text: short(first, spelledCodes(text.replace(/^\s*order\b/i, ""), { only: true }).join("") || text) };
  if (/^(Kitna (stock|discount)|Har size|Naya price)/.test(question)) return { ...rest, text: short(first, heard(`number ${text}`).slice(7)) };
  return { ...rest, text: short(first, text) };
};

const toReply = (step) => (step.reply ? say(step.reply, step.open) : use(...step.call));

// Same contract as one Claude API request: the whole chat in, the next step out.
const think = async (messages, report = null) => {
  const at = lastCommand(messages);
  const command = commandAt(messages, at, report);
  if (command.dropped) return say("Theek hai, chhod diya.");
  if (command.tooFar) return say(`Kaunsa ${command.kind}? Sirf ${command.tooFar} hain. 1 se ${command.tooFar} tak number bolo.`);
  const after = messages.slice(at + 1);
  // Once a fix is saved it is off the list, but its own answer is still to be given.
  if (command.answer && !after.length) return say(command.answer, command.open);
  const step = command.answer ? {} : parse(command.text, command.product, command.from);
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
  if (call.name === "create_product") return say(`**Ho gaya.** ${data?.name || "Product"} ab shop par live hai.`);
  if (data?.kept_with_no_stock?.length) return say(`**Ho gaya.** Size ${data.kept_with_no_stock.join(", ")} ka order ho chuka hai, isliye hata nahi, uska stock 0 kar diya.`);
  return say("**Ho gaya.** Badlav save ho gaya hai.");
};

module.exports = { think, parse, isCommand, openQuestion, HELP };
