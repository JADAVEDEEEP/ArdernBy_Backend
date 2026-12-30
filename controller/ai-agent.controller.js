const agent = require("../services/ai-agent/agent");
const { createApi } = require("../services/ai-agent/api-client");
const { runSiteTest, loadTestUser, signTestToken } = require("../services/ai-agent/site-test");
const { runAnalysis } = require("../services/ai-agent/site-analysis");
const siteReports = require("../services/site-report.service");
const audit = require("../services/audit.service");
const { poolPromise } = require("../config/sql");
const { publicMessage } = require("../utils/public-error");
const { describeError } = require("../utils/safe-log");

const localApi = () => `http://127.0.0.1:${Number(process.env.PORT) || 5000}`;

const context = (req) => ({
  fetchImpl: fetch,
  api: createApi({ headers: req.headers }),
  analyseSite: async (api) => {
    const customer = await loadTestUser(await poolPromise);
    return runAnalysis({
      api,
      // The public address when it is known, so that HTTPS and headers are seen as a visitor sees them.
      apiUrl: process.env.API_PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || localApi(),
      siteUrl: process.env.ANALYSIS_SITE_URL || process.env.SITE_URL,
      customerToken: customer ? signTestToken(customer) : null,
    });
  },
  testSite: async (onCheck) =>
    runSiteTest({
      apiUrl: localApi(),
      siteUrl: process.env.SITE_URL,
      testUser: await loadTestUser(await poolPromise),
      signToken: signTestToken,
      onCheck,
    }),
});

const handler = (work) => async (req, res) => {
  try {
    return res.status(200).json({ success: true, ...(await work(req)) });
  } catch (error) {
    const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
    if (status >= 500 && !error.statusCode) console.error("AI agent error:", describeError(error));
    return res.status(status).json({ success: false, message: error.statusCode ? error.message : publicMessage(error, "Something went wrong. Please try again.") });
  }
};

// The admin's own photos of an unfinished product. Never cached, never public.
const photo = (req, res) => {
  try {
    const { buffer, type } = agent.getPhoto(req.user.id, String(req.params.id));
    return res.set({ "content-type": type, "cache-control": "private, no-store", "x-content-type-options": "nosniff" }).send(buffer);
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, message: error.statusCode ? error.message : "Something went wrong. Please try again." });
  }
};

const saveReport = handler(async (req) => {
  const { id, report } = await siteReports.save(req.body?.report, req.user.id);
  await audit.record({ req, action: "analysis.save", resourceType: "site_report", resourceId: id, after: { scores: report.scores, checks: report.checks } });
  return { id };
});
const listReports = handler(async (req) => ({ reports: await siteReports.list(req.query.limit) }));

module.exports = {
  saveReport,
  listReports,
  photo,
  addPhotos: handler((req) => agent.addPhotos(req.user.id, req.files)),
  removePhoto: handler((req) => agent.removePhoto(req.user.id, String(req.params.id))),
  state: handler((req) => agent.getState(req.user.id)),
  message: handler((req) => agent.sendMessage(req.user.id, req.body?.message, context(req), { via: req.body?.via })),
  decision: handler((req) => agent.decide(req.user.id, { id: req.body?.id, approve: req.body?.approve, via: req.body?.via }, context(req))),
  auto: handler((req) => agent.setAuto(req.user.id, req.body?.auto === true)),
  reset: handler((req) => agent.reset(req.user.id)),
};
