// What the admin sees as cards under a finished step. This goes to the page only: the brain (free or
// Claude) reads the tool's own result and never this. Fields are picked one by one, so a new column in
// the shop's data (phone, email, address, payment id) can never slip into a card.

const list = (v) => (Array.isArray(v) ? v : []);
const text = (v) => (v === undefined || v === null ? "" : String(v));
const url = (v) => (/^(https?:\/\/|\/(?!\/))/.test(text(v)) ? String(v) : null);

const photoOf = (product) => {
  const images = list(product?.images);
  return url((images.find((i) => Number(i.is_primary)) || images[0])?.image_url);
};

const productsCard = (rows, total = rows.length) =>
  rows.length
    ? {
        type: "products", total,
        products: rows.map((p) => ({
          slug: text(p.slug), name: text(p.name), image: photoOf(p), price: Number(p.price), mrp: Number(p.mrp),
          sizes: list(p.variants).map((v) => ({ size: text(v.size), color: text(v.color), stock: Number(v.inventory) })),
        })),
      }
    : null;

const ordersCard = (rows, total = rows.length) =>
  rows.length
    ? {
        type: "orders", total,
        orders: rows.map((o) => ({
          orderNumber: text(o.order_number ?? o.orderNumber), status: text(o.status), payment: text(o.payment_method),
          paymentStatus: text(o.payment_status), total: Number(o.total_amount), customer: text(o.shipping_name),
          placedAt: o.created_at || null, items: list(o.items).reduce((sum, i) => sum + (Number(i.quantity) || 1), 0),
        })),
      }
    : null;

const salesCard = (data, alerts) => {
  const s = data?.summary || {};
  return {
    type: "sales", from: text(data?.range?.from), to: text(data?.range?.to),
    revenue: Number(s.revenue) || 0, orders: Number(s.orders) || 0, average: Number(s.averageOrderValue) || 0, cancelled: Number(s.cancelled) || 0,
    topProducts: list(data?.topProducts).slice(0, 5).map((p) => ({ name: text(p.name), image: url(p.image), units: Number(p.units) || 0, revenue: Number(p.revenue) || 0 })),
    alerts: list(alerts).map((a) => text(a.title)).filter(Boolean).slice(0, 5),
  };
};

// People write phone numbers and email addresses into reviews; those never go on a card.
const withoutContacts = (v) => text(v).replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, "(email hidden)").replace(/(?!\d{4}-\d\d-\d\d(?!\d))\+?\d[\d\s-]{8,}\d/g, "(number hidden)");

// Coupons, banners, reviews and so on: a title, a status and a few lines each. `own` marks the shop's
// own details (the store's support email), which may be shown to its owner.
const listCard = (title, rows, total = rows.length, numbered = rows.length > 1) =>
  rows.length
    ? {
        type: "list", title, total, numbered,
        rows: rows.map((r) => ({
          title: text(r.title), status: text(r.status), tone: r.tone || "neutral", image: url(r.image), wide: Boolean(r.wide),
          lines: list(r.lines).filter(Boolean).map((l) => (r.own ? text(l) : withoutContacts(l)).slice(0, 300)),
        })),
      }
    : null;

// The website analysis. `fixes` is how many of a problem's fixes are still open; the page only shows the button.
const analysisCard = (r) => ({
  type: "analysis", at: r.at, saved: r.saved, scores: r.scores, checks: r.checks, areas: r.areas, pendingTotal: r.pendingTotal,
  problems: r.problems.map((p) => ({ id: p.id, area: p.area, severity: p.severity, title: p.title, detail: withoutContacts(p.detail).slice(0, 400), why: p.why, how: p.how, fixes: p.fixes.length, fixed: false })),
  pending: r.pending.map((p) => ({ title: p.title, count: p.count, detail: withoutContacts(p.detail), open: p.open })),
  notChecked: r.notChecked.map((c) => ({ area: c.area, title: c.title, detail: withoutContacts(c.detail) })),
});

module.exports = { analysisCard, productsCard, ordersCard, salesCard, listCard, photoOf, withoutContacts };
