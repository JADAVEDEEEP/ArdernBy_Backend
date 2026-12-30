// Saving a website analysis: only scores and known check names, always in the audit log. Stand-in database.
const test = require("node:test");
const assert = require("node:assert/strict");
const queries = [];
let missing = false;
const pool = { execute: async (sql, params) => {
  if (missing && /site_reports/.test(sql)) throw Object.assign(new Error("no table"), { errno: 1146 });
  queries.push({ sql, params });
  return /^\s*SELECT/.test(sql) ? [[{ id: "r1", created_at: "2026-12-30T00:00:00Z", report: '{"scores":{}}' }]] : [{ affectedRows: 1 }];
} };
const sqlPath = require.resolve("../config/sql");
require.cache[sqlPath] = { id: sqlPath, filename: sqlPath, loaded: true, exports: { poolPromise: Promise.resolve(pool) } };
const { saveReport, listReports } = require("../controller/ai-agent.controller");

const good = { scores: { security: 80, speed: null, shop: 90, seo: 70, overall: 80 }, checks: { ran: 20, total: 29 }, problems: ["cors"], notChecked: ["npm_audit"], pendingTotal: 4 };
const call = async (fn, body) => {
  const res = { status(s) { this.code = s; return this; }, json(b) { this.body = b; return this; } };
  await fn({ body, query: {}, user: { id: "u1", email: "a@b.co", role: "admin" }, ip: "1.1.1.1" }, res);
  return res;
};

test("a result is saved without anything extra, and is in the audit log", async () => {
  const res = await call(saveReport, { report: { ...good, customer: "asha@secret.in", scores: { ...good.scores, note: "9876543210" } } });
  assert.equal(res.code, 200, res.body.message);
  assert.deepEqual(JSON.parse(queries.find((q) => /INSERT INTO site_reports/.test(q.sql)).params[2]), good);
  const log = queries.find((q) => /audit_logs/.test(q.sql));
  assert.ok(log.params.includes("analysis.save"));
  assert.ok(!JSON.stringify(queries).includes("asha@secret.in"));
  assert.equal((await call(listReports)).body.reports.length, 1);
});

test("a made-up result is refused", async () => {
  for (const bad of [null, {}, { ...good, scores: { ...good.scores, shop: 101 } }, { ...good, problems: ["<script>"] }, { ...good, notChecked: "x" }]) assert.equal((await call(saveReport, { report: bad })).code, 400);
});

test("before the database update it says so", async () => {
  missing = true;
  for (const r of [await call(saveReport, { report: good }), await call(listReports)]) {
    assert.equal(r.code, 503);
    assert.match(r.body.message, /not available yet/);
  }
});
