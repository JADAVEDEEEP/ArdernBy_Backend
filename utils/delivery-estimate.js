// Delivery window, computed on the SERVER (so the page, the cart, the order confirmation and the e-mail all
// quote the same dates). There is no courier / serviceability API yet (Shiprocket is pending), so this is a
// fixed business-day window, in India time, skipping Sundays. Replace `estimate` with a courier call later;
// the return shape stays the same.
//   DELIVERY_MIN_DAYS / DELIVERY_MAX_DAYS (env) change the window without a deploy of code.

const num = (value, fallback) => (Number.isInteger(Number(value)) && Number(value) > 0 ? Number(value) : fallback);
const MIN_DAYS = num(process.env.DELIVERY_MIN_DAYS, 3);
const MAX_DAYS = Math.max(MIN_DAYS, num(process.env.DELIVERY_MAX_DAYS, 5));

// Today's calendar date in India (UTC+5:30), as a UTC-midnight Date so day maths has no DST/timezone surprises.
const istToday = (now = new Date()) => {
  const t = new Date(now.getTime() + 330 * 60 * 1000);
  return new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate()));
};

const addBusinessDays = (date, days) => {
  const d = new Date(date.getTime());
  let left = days;
  while (left > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    if (d.getUTCDay() !== 0) left -= 1; // Sundays do not count
  }
  return d;
};

const iso = (d) => d.toISOString().slice(0, 10);

// -> { minDate: "2026-12-08", maxDate: "2026-12-10", minDays, maxDays }
const estimate = ({ from = new Date(), minDays = MIN_DAYS, maxDays = MAX_DAYS } = {}) => {
  const start = istToday(from);
  return {
    minDate: iso(addBusinessDays(start, minDays)),
    maxDate: iso(addBusinessDays(start, Math.max(minDays, maxDays))),
    minDays,
    maxDays: Math.max(minDays, maxDays),
  };
};

// "Tue, 8 Dec to Thu, 10 Dec" (for e-mails and text; the storefront formats the ISO dates itself)
const label = (window) => {
  const fmt = (isoDate) =>
    new Date(`${isoDate}T00:00:00Z`).toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
  return `${fmt(window.minDate)} to ${fmt(window.maxDate)}`;
};

module.exports = { estimate, label, istToday, addBusinessDays, MIN_DAYS, MAX_DAYS };
