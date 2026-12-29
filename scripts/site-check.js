// Tests the live shop from outside, without AI. Exit code 1 when something is broken.
//   node scripts/site-check.js
// Uses API_URL and SITE_URL from the environment (defaults: the live shop).
const { runSiteTest } = require("../services/ai-agent/site-test");

const icon = { pass: "PASS", fail: "FAIL", skipped: "SKIP" };

runSiteTest({
  apiUrl: process.env.API_URL || "https://ardernby-backend.onrender.com",
  siteUrl: process.env.SITE_URL || "https://kovenik.in",
  onCheck: (c) => console.log(`${icon[c.status]}  ${c.area}: ${c.name}${c.detail ? `  (${c.detail})` : ""}`),
}).then((report) => {
  console.log(`\n${report.passed} passed, ${report.failed} failed, ${report.skipped} skipped`);
  process.exit(report.failed ? 1 : 0);
});
