// Spelling help for the free brain: Hinglish has no fixed spelling, so many ways of writing a word
// ("dikhav", "dikhado", "btao") become one, and small typing mistakes in shop words are corrected.

const distance = (a, b, max) => {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let before = null;
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      // two swapped letters ("ordres") count as one mistake
      if (before && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) next[j] = Math.min(next[j], before[j - 2] + 1);
    }
    before = row;
    row = next;
  }
  return row[b.length];
};
const allowed = (word) => (word.length >= 8 ? 2 : word.length >= 5 ? 1 : 0);
const closeTo = (word, target) => word === target || (word[0] === target[0] && allowed(word) > 0 && distance(word, target, allowed(word)) <= allowed(word));

const GROUPS = {
  dikhao: "dikhav dikhavo dikha dikhaw dikhaao dikhado dikhade dikhana dikhaiye dikhaye dikho dekhao dekhna dekhao dekhav dekhado dekho batao batav batavo batado batade bata btao btav btado bta btana batana bataiye batay show list display view see",
  karo: "kro kr krdo kardo kar karna krna karde krde kardena karo karjo kari karlo",
  aaj: "aj aaje aje today todays",
  kal: "yesterday",
  hafte: "hafta hafto week weekly saptah athvadiya",
  mahine: "mahina maheena mahino month monthly",
  price: "prize prise prices keemat kimat qeemat bhav bhaav rate rates daam dam cost",
  stock: "stok stocks stoke inventory maal quantity qty",
  products: "product prodcut prodact produkt produckt item items kapde kapda kapdo collection catalog catalogue",
  order: "odr ordar oder",
  orders: "ordars oders",
  khatam: "khatm khtm khtam finish finished khali low kam",
  sale: "sales sell selling bikri bikri vechan revenue kamai kamaya kamayi income business dhandha dhanda galla turnover becha bika biki bike bik",
  website: "site webside websit",
  test: "testing tests tst jaanch janch",
  band: "bandh bnd bndh",
  chalu: "chaalu chlu shuru",
  delete: "delet dlt mitao mita mitado udao udado",
  cancel: "cancle cancal cansel cancelled canceled",
  banao: "banav banavo bana banado bnao banana create",
  coupon: "coupan cupon kupon coupen promocode",
  coupons: "coupans cupons",
  nahi: "nahin nhi nai nahe",
  badlo: "badalna badaldo badal badlna badaliye badalni badle",
  kholo: "khol kholdo kholna open",
  approve: "approved manzoor manjoor accept accepted aproov",
  reject: "rejected namanzoor namanjoor",
  hide: "chhupao chupao chhupa chupa chipao hidden",
  unhide: "unhidden",
};
const ALIAS = new Map(Object.entries(GROUPS).flatMap(([to, from]) => from.split(" ").map((w) => [w, to])));
const FUZZY = ["products", "orders", "order", "stock", "price", "coupon", "coupons", "banner", "banners", "review", "reviews", "category", "categories", "return", "returns", "delete", "cancel", "dikhao", "announcement", "packed", "shipped", "delivered", "confirmed", "website", "pending", "trending"];

const fixWord = (w) => {
  if (ALIAS.has(w)) return ALIAS.get(w);
  if (FUZZY.includes(w)) return w;
  return FUZZY.find((k) => closeTo(w, k)) || w;
};
// Words joined to digits or hyphens (order numbers, coupon codes, t-shirt) are left alone.
const normalise = (text) => text.replace(/(?<![\w-])[a-z]+(?![\w-])/g, fixWord);

module.exports = { closeTo, normalise };
