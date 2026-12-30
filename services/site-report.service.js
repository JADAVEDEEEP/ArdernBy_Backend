// Saved results of the website analysis (services/ai-agent/site-analysis.js). Only scores, counts and
// known check names are kept, so nothing private can get in here whatever is sent.
const { randomUUID } = require("crypto");
const { poolPromise } = require("../config/sql");
const { AREAS, BY_ID } = require("./ai-agent/analysis-score");

const KEEP = 100;
const httpError = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const guard = (error) => {
  if (error?.code === "ER_NO_SUCH_TABLE" || error?.errno === 1146) throw httpError("Saved results are not available yet. The database update has not been applied.", 503);
  throw error;
};

const whole = (v, max) => {
  if (v === null || v === undefined) return null;
  if (!Number.isInteger(v) || v < 0 || v > max) throw httpError("The result is not valid.");
  return v;
};
const known = (v) => {
  if (!Array.isArray(v) || v.some((id) => !BY_ID.has(id))) throw httpError("The result is not valid.");
  return [...new Set(v)];
};
const clean = (r) => {
  if (!r || typeof r !== "object" || !r.scores || !r.checks) throw httpError("The result is not valid.");
  return {
    scores: Object.fromEntries([...Object.keys(AREAS), "overall"].map((k) => [k, whole(r.scores[k], 100)])),
    checks: { ran: whole(r.checks.ran, BY_ID.size), total: whole(r.checks.total, BY_ID.size) },
    problems: known(r.problems), notChecked: known(r.notChecked), pendingTotal: whole(r.pendingTotal, 1e7),
  };
};

const save = async (report, userId) => {
  const value = clean(report);
  const id = randomUUID();
  const pool = await poolPromise;
  await pool.execute("INSERT INTO site_reports (id, created_at, created_by, report) VALUES (?, UTC_TIMESTAMP(6), ?, ?)", [id, userId || null, JSON.stringify(value)]).catch(guard);
  return { id, report: value };
};
const list = async (limit) => {
  const n = Math.min(Math.max(Number.parseInt(limit, 10) || 2, 1), KEEP);
  const pool = await poolPromise;
  const [rows] = await pool.execute(`SELECT id, DATE_FORMAT(created_at, '%Y-%m-%dT%H:%i:%sZ') AS created_at, report FROM site_reports ORDER BY created_at DESC, id LIMIT ${n}`).catch(guard);
  return rows.map((r) => ({ id: r.id, createdAt: r.created_at, report: JSON.parse(r.report) }));
};

module.exports = { save, list, clean };
