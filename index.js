require("dotenv").config();

const { checkProductionConfig } = require("./config/startup-check");
checkProductionConfig();
const app = require("./app");
const { testDatabaseConnection } = require("./config/sql");
const {
  releaseExpiredUnpaidOrders,
  reconcilePendingRefunds,
} = require("./services/order.service");

// Database connection test
testDatabaseConnection();

const PORT = Number(process.env.PORT) || 5000;

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);

  // Unpaid online orders hold stock; give it back when payment is abandoned.
  const sweep = () =>
    releaseExpiredUnpaidOrders()
      // Stock may have been returned: drop cached catalogue answers.
      .then(() => require("./middleware/response-cache").clearResponseCache())
      .catch((error) =>
      console.error("Unpaid order sweep failed:", error.message)
    );
  setTimeout(sweep, 30 * 1000).unref();
  setInterval(sweep, 10 * 60 * 1000).unref();

  // Ends memberships past their date and closes never-paid membership purchases.
  const membershipSweep = () =>
    require("./services/membership.service")
      .sweep()
      .catch((error) => {
        // Before membership_phase1.sql is applied the columns do not exist yet: stay quiet.
        if (![1054, 1146].includes(error.errno)) console.error("Membership sweep failed:", error.message);
      });
  setTimeout(membershipSweep, 50 * 1000).unref();
  setInterval(membershipSweep, 30 * 60 * 1000).unref();

  // Refunds Razorpay finished after we recorded them as Refund Pending are
  // marked Refunded once Razorpay confirms (read-only on Razorpay; never creates
  // a refund).
  const reconcile = () =>
    reconcilePendingRefunds().catch((error) =>
      console.error("Refund reconcile failed:", error.message)
    );
  setTimeout(reconcile, 45 * 1000).unref();
  setInterval(reconcile, 15 * 60 * 1000).unref();

  // Cancellation / return refunds Razorpay accepted but had not finished: looked up again until
  // Razorpay says processed or failed (the webhook may not reach every server). Read-only on
  // Razorpay; it can never create a refund.
  const refundSync = require("./services/refund-sync.service");
  const syncRefunds = () =>
    refundSync
      .autoSyncOnce()
      .then((summary) => {
        if (summary.examined > 0) console.log("Refund auto-sync:", JSON.stringify(summary));
      })
      .catch((error) => console.error("Refund auto-sync failed:", error.message));
  setTimeout(syncRefunds, 60 * 1000).unref();
  setInterval(syncRefunds, 5 * 60 * 1000).unref();

  // COD UPI payouts RazorpayX has not finished: read back until processed / failed, so a missed
  // webhook never leaves a customer on "Processing". Does nothing while RazorpayX is off.
  const codPayoutSync = () =>
    require("./services/cod-payout.service")
      .autoSyncOnce()
      .then((summary) => {
        if (summary.examined > 0) console.log("COD payout auto-sync:", JSON.stringify(summary));
      })
      .catch((error) => console.error("COD payout auto-sync failed:", error.message));
  setTimeout(codPayoutSync, 90 * 1000).unref();
  setInterval(codPayoutSync, 5 * 60 * 1000).unref();

  // Partial COD advances that were paid but never confirmed (tab closed, no webhook): the order is
  // created now, or the advance refunded. Quiet until the partial COD database update is applied.
  const partialCodSync = () =>
    require("./services/partial-cod.service")
      .reconcile()
      .then((report) => {
        if (report.length > 0) console.log("Partial COD sync:", JSON.stringify(report));
      })
      .catch((error) => console.error("Partial COD sync failed:", error.message));
  setTimeout(partialCodSync, 2 * 60 * 1000).unref();
  setInterval(partialCodSync, 5 * 60 * 1000).unref();

  // Expired / revoked refresh-token rows are removed daily (quiet until auth_sessions exists).
  const purgeSessions = () =>
    require("./services/auth-session.service")
      .purgeExpired()
      .catch((error) => console.error("Session purge failed:", require("./utils/safe-log").describeError(error)));
  setTimeout(purgeSessions, 120 * 1000).unref();
  setInterval(purgeSessions, 24 * 60 * 60 * 1000).unref();

  // Newsletter campaigns: polls MySQL for scheduled / in-progress campaigns. The schedule and the send queue live in
  // the database, so a restart loses nothing; this timer only notices. (It stays quiet until the tables exist.)
  require("./services/newsletter-sender.service").startWorker();
});
