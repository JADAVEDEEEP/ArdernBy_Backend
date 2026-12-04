// Order lifecycle. `orders.status` is the fulfilment state; `orders.payment_status` is the money state.
//
//   Processing --(paid / COD placed)--> Confirmed --> Packed --> Shipped --> Delivered --> Returned
//        \________________________________ Cancelled (until it ships; see cancelOrderById rules) ______/
//   payment_status:  Pending -> Paid | Failed -> (Refund Pending -> Refunded | Partially Refunded)
//
// Mapping to the brief's words: created = Processing + Pending, payment_pending = Processing + Pending with a
// Razorpay order, paid = payment_status Paid, confirmed = Confirmed, shipped, delivered, failed = payment_status
// Failed, cancelled, refunded = payment_status Refunded.
//
// Only forward moves are allowed. Cancelled and Returned are final. Cancelling has its own eligibility rules
// (stock, refunds) in order.service cancelOrderById, so this table only says it is a legal target.

const FORWARD = {
  Processing: ["Confirmed", "Packed", "Shipped"],
  Confirmed: ["Packed", "Shipped"],
  Packed: ["Shipped"],
  Shipped: ["Delivered"],
  Delivered: ["Returned"],
  Returned: [],
  Cancelled: [],
};

const FINAL = ["Cancelled", "Returned"];
const norm = (s) => String(s || "").trim().toLowerCase();
const canonical = (s) => Object.keys(FORWARD).find((k) => norm(k) === norm(s)) || null;

const canTransition = (from, to) => {
  const a = canonical(from);
  const b = canonical(to);
  if (!a || !b) return false;
  if (a === b) return true; // repeating the same status is a harmless no-op
  if (b === "Cancelled") return !FINAL.includes(a) && a !== "Delivered";
  return FORWARD[a].includes(b);
};

const isFinal = (status) => FINAL.includes(canonical(status));

module.exports = { FORWARD, FINAL, canTransition, isFinal, canonical };
