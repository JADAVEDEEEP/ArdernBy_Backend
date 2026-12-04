const test = require("node:test");
const assert = require("node:assert/strict");
const { estimate, label, istToday, addBusinessDays } = require("../utils/delivery-estimate");

const at = (iso) => new Date(iso);

test("window is 3 to 5 business days from today in India time", () => {
  // Monday 7 Dec 2026, 10:00 IST
  const w = estimate({ from: at("2026-12-07T04:30:00Z") });
  assert.deepEqual([w.minDate, w.maxDate], ["2026-12-10", "2026-12-12"]);
});

test("Sundays do not count", () => {
  // Thursday 10 Dec 2026: Fri 11, Sat 12, (Sun 13 skipped), Mon 14 -> the 3rd business day is Monday 14 Dec
  const w = estimate({ from: at("2026-12-10T06:00:00Z") });
  assert.equal(w.minDate, "2026-12-14");
  assert.equal(new Date(`${w.minDate}T00:00:00Z`).getUTCDay(), 1);
});

test("the date is decided in India time, not server time (late evening UTC is already tomorrow in IST)", () => {
  // 20:00 UTC on Mon 7 Dec = 01:30 IST Tue 8 Dec
  assert.equal(istToday(at("2026-12-07T20:00:00Z")).toISOString().slice(0, 10), "2026-12-08");
  assert.equal(istToday(at("2026-12-07T10:00:00Z")).toISOString().slice(0, 10), "2026-12-07");
});

test("custom window, and max is never before min", () => {
  const w = estimate({ from: at("2026-12-07T04:30:00Z"), minDays: 2, maxDays: 1 });
  assert.equal(w.maxDays, 2);
  assert.equal(w.minDate, w.maxDate);
});

test("label reads like 'Thu, 10 Dec to Sat, 12 Dec'", () => {
  assert.equal(label({ minDate: "2026-12-10", maxDate: "2026-12-12" }), "Thu, 10 Dec to Sat, 12 Dec");
});

test("addBusinessDays handles zero and month ends", () => {
  assert.equal(addBusinessDays(new Date("2026-12-30T00:00:00Z"), 0).toISOString().slice(0, 10), "2026-12-30");
  assert.equal(addBusinessDays(new Date("2026-12-30T00:00:00Z"), 3).toISOString().slice(0, 10), "2027-01-02");
});
