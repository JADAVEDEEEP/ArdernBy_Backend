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

module.exports = { productsCard, ordersCard, salesCard, photoOf };
