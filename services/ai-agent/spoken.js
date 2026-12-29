// Speech written down by a browser: "fourteen ninety nine", "chaudah sau ninyanve", "double excel",
// "haan ji kar do", "number two". Turned into what the rest of the agent already reads.
// Anything unclear stays unclear (two numbers stay two numbers), so the agent asks instead of guessing.

const HINDI = [
  "", "ek", "do", "teen tin", "chaar char", "paanch panch", "chhah chhe che chah chhay cheh", "saat", "aath aat", "nau",
  "das dus", "gyarah gyara gyaarah", "barah bara baarah", "terah", "chaudah chauda choudah chawdah", "pandrah pandra pandhrah", "solah sola", "satrah satra sattrah", "atharah athara atthara attharah", "unnis unnees unees",
  "bees bis", "ikkis ikkees", "bais baees baais", "teis teees tehees", "chaubis chaubees chobis", "pachchis pachees pachis pacchis", "chhabbis chabbis chabees", "sattais satais", "atthais athais atthaees", "untis unatis untees",
  "tees tis", "ikattis iktis ikatis", "battis batis battees", "taintis tentis taitis", "chauntis chautis", "paintis paitis pentis", "chhattis chattis", "saintis saitis", "adtis artis adhtis", "untalis unchalis untaalis",
  "chalis chaalis chalees", "iktalis iktaalis", "bayalis byalis", "taintalis tetalis", "chavalis chauvalis chawalis", "paintalis paitalis pentalis", "chhiyalis chiyalis", "saintalis saitalis", "adtalis artalis", "unchas unanchas unchaas",
  "pachas pachaas", "ikyavan ikyawan", "bavan bawan", "tirpan tirepan", "chauvan chauwan", "pachpan", "chhappan chappan", "sattavan satavan sattawan", "atthavan athavan atthawan", "unsath",
  "saath", "iksath", "basath", "tirsath tiresath", "chaunsath", "painsath", "chhiyasath chiyasath", "sadsath sarsath", "adsath arsath", "unhattar",
  "sattar", "ikhattar", "bahattar", "tihattar", "chauhattar", "pachattar pachhattar pichattar", "chhihattar chihattar", "satattar satahattar", "athattar athhattar", "unasi unnasi",
  "assi", "ikyasi", "bayasi", "tirasi", "chaurasi", "pachasi pachaasi", "chhiyasi chiyasi", "sattasi satasi", "atthasi athasi", "navasi nawasi",
  "nabbe nabbey", "ikyanve ikyanave", "banve baanve banave", "tiranve tiranave", "chauranve chauranave", "pachanve panchanve pachanave", "chhiyanve chiyanve", "sattanve satanve sattanave", "atthanve athanve atthanave", "ninyanve ninyanave ninanve ninanave ninyaanve ninnyanve",
];
const ENGLISH = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
const TENS = "twenty thirty forty fifty sixty seventy eighty ninety".split(" ");

const WORDS = new Map();
HINDI.forEach((names, value) => names.split(" ").filter(Boolean).forEach((w) => WORDS.set(w, { value })));
ENGLISH.forEach((w, value) => WORDS.set(w, { value, english: true }));
TENS.forEach((w, i) => WORDS.set(w, { value: (i + 2) * 10, english: true, tens: true }));
WORDS.set("fourty", { value: 40, english: true, tens: true });
WORDS.set("shunya", { value: 0 });
const SCALES = new Map(Object.entries({ sau: 100, hundred: 100, hazaar: 1000, hazar: 1000, hajar: 1000, hajaar: 1000, thousand: 1000, lakh: 100000, lac: 100000 }));
const HALVES = new Map(Object.entries({ dedh: [1.5], dhed: [1.5], dhai: [2.5], adhai: [2.5], sava: [1, 0.25], sawa: [1, 0.25], sadhe: [0, 0.5], saadhe: [0, 0.5], paune: [0, -0.25] }));
// Everyday words too ("kar do", "ek baar"): numbers only where a number is expected.
const EVERYDAY = new Set(["ek", "do", "one", "saath"]);

const KEYWORD = /^(price|prices|prize|rate|daam|dam|keemat|kimat|cost|mrp|stock|quantity|qty|banner|number|discount|min|minimum|max|maximum)$/;
const MONEY = /\b(price|prices|prize|rate|daam|dam|keemat|kimat|cost|mrp)\b/;
const isDigits = (w) => /^(₹|rs\.?)?\d+(,\d+)*$/.test(w);

const tokenise = (text) =>
  text.split(/\s+/).filter(Boolean).flatMap((raw) => {
    const parts = raw.toLowerCase().split("-");
    if (parts.length > 1 && parts.every((p) => WORDS.has(p) || SCALES.has(p))) return parts.map((p) => ({ raw: p, w: p, end: "" }));
    const end = raw.match(/[.,?!]+$/)?.[0] || "";
    const w = (end ? raw.slice(0, -end.length) : raw).toLowerCase();
    return [{ raw, w, end }];
  });

// The numbers a run of number words can mean, read left to right.
const readRun = (run, money) => {
  const items = [];
  for (const t of run) {
    const last = items.at(-1);
    if (last?.tens && t.english && t.value > 0 && t.value < 10) items[items.length - 1] = { value: last.value + t.value, english: true };
    else items.push(t);
  }
  const digits = items.filter((t) => t.value !== undefined && t.value < 10);
  if (items.length >= 3 && digits.length === items.length) return [Number(digits.map((d) => d.value).join(""))];

  const out = [];
  let total = 0, group = null, room = false, add = 0, extra = null;
  const close = () => {
    if (group !== null || total) out.push(total + (group ?? 0));
    total = 0; group = null; room = false; add = 0;
  };
  for (const t of items) {
    if (t.half) {
      if (group !== null) close();
      if (t.half.length === 1) { group = t.half[0]; add = 0; } else extra = t.half;
      continue;
    }
    if (t.scale) {
      if (extra) { group = extra[0] + extra[1]; extra = null; } // "sava sau"
      if (t.scale === 100) {
        if (group !== null && group >= 100) close();
        group = (group ?? 1) * 100;
        room = true;
      } else {
        total += (group ?? 1) * t.scale;
        group = null;
        room = false;
      }
      continue;
    }
    let { value } = t;
    if (extra) { value += extra[1]; extra = null; }
    if (group === null) group = value;
    else if (room && value < 100) { group += value; room = false; }
    // "fourteen ninety nine", "14 99"; "bees tees" (20 or 30) is not one number
    else if (Number.isInteger(group) && group > 0 && group < 100 && value >= 10 && value < 100 && ((t.english) || (t.digits ? money && t.text.length === 2 : value % 10 !== 0)) && !t.paired) {
      group = group * 100 + value;
      room = false;
    } else { close(); group = value; }
  }
  close();
  return out;
};

const spokenNumbers = (text) => {
  const tokens = tokenise(text);
  const money = MONEY.test(text.toLowerCase());
  const base = (t) => {
    if (!t) return null;
    if (isDigits(t.w)) return { value: Number(t.w.replace(/[^\d]/g, "")), digits: true, text: t.w };
    if (SCALES.has(t.w)) return { scale: SCALES.get(t.w) };
    if (HALVES.has(t.w)) return { half: HALVES.get(t.w) };
    return WORDS.get(t.w) || null;
  };
  const item = (i) => {
    const t = tokens[i];
    if (!t) return null;
    const before = tokens[i - 1], after = tokens[i + 1];
    if (t.w === "so") return before && !before.end && base(before)?.value !== undefined && !EVERYDAY.has(before.w) ? { scale: 100 } : null;
    if (EVERYDAY.has(t.w)) {
      const asNumber = (before && KEYWORD.test(before.w)) || (after && (SCALES.has(after.w) || (t.w === "one" && WORDS.has(after.w)))) || (before && t.w === "one" && WORDS.get(before.w)?.english);
      return asNumber ? WORDS.get(t.w) : null;
    }
    return base(t);
  };

  const parts = []; // plain tokens and runs, in order
  for (let i = 0; i < tokens.length; ) {
    const first = item(i);
    if (!first) { parts.push({ text: tokens[i].raw, w: tokens[i].w }); i += 1; continue; }
    const run = [first];
    const from = i;
    i += 1;
    while (i < tokens.length && !tokens[i - 1].end) {
      const next = item(i);
      if (next) { run.push(next); i += 1; continue; }
      if (tokens[i].w === "and" && run.at(-1).scale && item(i + 1)?.value < 100) { i += 1; continue; }
      break;
    }
    const raw = tokens.slice(from, i).map((t) => t.raw).join(" ");
    const alone = run.length === 1;
    parts.push({ run, raw, end: tokens[i - 1].end, lone: alone && run[0].value !== undefined && !run[0].digits, keep: alone && run[0].digits });
  }
  // A single number word may belong to a name ("Two Tigers"): it counts after "price", "stock" and so
  // on, or before them when nothing else can be the number.
  const key = parts.findIndex((p) => p.w && KEYWORD.test(p.w));
  const late = key >= 0 && parts.slice(key).some((p) => p.run);
  const lastEarly = key >= 0 && !late ? parts.slice(0, key).findLastIndex((p) => p.run) : -1;
  return parts.map((p, i) => {
    if (!p.run) return p.text;
    if (p.keep || (p.lone && !(key >= 0 && i > key) && i !== lastEarly)) return p.raw;
    const values = readRun(p.run, money);
    return values.length && values.every(Number.isInteger) ? values.join(" ") + p.end : p.raw;
  }).join(" ");
};

// ---- sizes ---------------------------------------------------------------------------------------

const XL = "(?:x\\s?l|excel|axel|extra\\s?large)";
const SIZES = [
  [new RegExp(`(?<![\\w-])(?:triple|tripal|three|3|teen)\\s?${XL}(?![\\w-])|(?<![\\w-])(?:xxx\\s?l|x\\sx\\sx\\s?l|3xl)(?![\\w-])`, "g"), "xxxl"],
  [new RegExp(`(?<![\\w-])(?:double|dubble|dabal|two|2|do)\\s?${XL}(?![\\w-])|(?<![\\w-])(?:xx\\s?l|x\\sx\\s?l|2xl)(?![\\w-])`, "g"), "xxl"],
  [new RegExp(`(?<![\\w-])${XL}(?![\\w-])`, "g"), "xl"],
  [/(?<![\w-])(?:extra\s?small|x\s?s)(?![\w-])/g, "xs"],
  [/(?<![\w-])(?:medium|mediam|midium)(?![\w-])/g, "m"],
  [/(?<![\w-])(?:small|smal)(?![\w-])/g, "s"],
  [/(?<![\w-])(?:large|larg|laarge)(?![\w-])/g, "l"],
  [/(?<=\bsize )(?:em|am|yam)(?![\w-])/g, "m"],
  [/(?<=\bsize )(?:el|ell|yell)(?![\w-])/g, "l"],
  [/(?<=\bsize )(?:es|ess)(?![\w-])/g, "s"],
];
/** Only in a sentence about sizes or stock: "Large Logo Tee" stays a name. */
const spokenSizes = (text) => (/\b(sizes?|stock|quantity|qty|inventory|maal)\b/i.test(text) ? SIZES.reduce((t, [re, to]) => t.replace(re, to), text.toLowerCase()) : text);
/** 2XL and XXL are one size, whichever way the shop wrote it. */
const sizeKey = (size) => String(size).toUpperCase().replace(/^(\d)XL$/, (_, n) => `${"X".repeat(Number(n))}L`);

// ---- short answers -------------------------------------------------------------------------------

const split = (text) => String(text || "").normalize("NFC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);
const setOf = (words) => new Set(words.split(" "));
const YES = setOf("haan han ha haa haaan hann y yes yeah yep yup ok okay okey theek thik bilkul sahi confirm sure हां हाँ हा यस ओके ठीक सही बिल्कुल");
const NO = setOf("n nahi nahin nhi nai na naa no nope mat cancel rehne nahee नहीं नही ना नो मत रहने");
const SOFT = setOf("ji hai he kar karo kardo do de dena dijiye dijiyega please it save jao sir जी है करो कर दो दे");
const DO_IT = /^(kar do|kardo|karo|kar dijiye|do it|save karo|save kar do|कर दो|करो)$/;

/** "yes" or "no" only when the whole sentence is that answer; null for anything else or both. */
const answerWord = (text) => {
  const words = split(text);
  if (!words.length || !words.every((w) => YES.has(w) || NO.has(w) || SOFT.has(w))) return null;
  const yes = words.some((w) => YES.has(w)) || DO_IT.test(words.join(" "));
  const no = words.some((w) => NO.has(w));
  return yes === no ? null : yes ? "yes" : "no";
};

const PLACES = [
  "pehla pehle pehli pahla pahle pahli first 1st", "doosra doosri doosre dusra dusri dusre second 2nd", "teesra teesri teesre tisra tisri third 3rd", "chautha chauthi chauthe fourth 4th",
  "paanchva paanchvi panchva panchwa paanchwa fifth 5th", "chhatha chhata chatha sixth 6th", "saatva saatwa satva seventh 7th", "aathva aathwa athva eighth 8th", "nauva nauwa ninth 9th", "dasva daswa tenth 10th",
].map((w) => new Set(w.split(" ")));
const AROUND = setOf("wala wali wale vala vali waala waali number no nambar numbar card product option the ji please hai haan yes karo kar kardo select chuno lo le and");
/** Which card: 1, 2, 3 ... or -1 for the last one; null when the words are not a choice. */
const choiceNumber = (text) => {
  let words = split(text);
  words = words.join(" ").replace(/\b(kar|karo|de) do\b/g, " ").split(/\s+/).filter(Boolean);
  const after = (i) => /^(number|no|nambar|numbar|option|card)$/.test(words[i - 1] || "");
  const found = [];
  const rest = [];
  words.forEach((w, i) => {
    const place = PLACES.findIndex((set) => set.has(w));
    if (place >= 0) found.push(place + 1);
    else if (/^(last|aakhri|akhri|aakhiri|akhiri)$/.test(w)) found.push(-1);
    else if (after(i) && /^(to|too|tu)$/.test(w)) found.push(2);
    else if (after(i) && w === "for") found.push(4);
    else if (!AROUND.has(w)) rest.push(w);
  });
  if (found.length) return found.length === 1 && rest.every((w) => w === "one") ? found[0] : null;
  if (rest.length !== 1) return null;
  const value = /^\d{1,2}$/.test(rest[0]) ? Number(rest[0]) : WORDS.get(rest[0])?.value;
  return value > 0 ? value : null;
};

/** Everything at once, for a whole command. */
const heard = (text) => spokenNumbers(spokenSizes(text));

module.exports = { heard, spokenNumbers, spokenSizes, sizeKey, answerWord, choiceNumber };
