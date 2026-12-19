const mysql = require("mysql2/promise");
const { buildSslOption } = require("./db-ssl");
const { describeError } = require("../utils/safe-log");

const ssl = buildSslOption();

const pool = mysql.createPool({
  ...(ssl ? { ssl } : {}),
  host: process.env.DB_HOST || "localhost",
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || "root",
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME || "ardenby",
  waitForConnections: true,
  connectionLimit: 10,
  // Keep pooled TLS connections alive so a click after a quiet moment doesn't pay a new handshake.
  enableKeepAlive: true,
  keepAliveInitialDelay: 10000,
  queueLimit: 0,
});

// TiDB only: READ COMMITTED for every pooled connection.
// The app often locks a row (SELECT ... FOR UPDATE) and then reads related rows with a plain
// SELECT (stock, coupon limits, return/cancel budgets, payments). Those reads must see what the
// previous lock holder committed. MySQL/InnoDB does that under REPEATABLE READ because its
// snapshot starts at the first plain read, after the lock wait. TiDB's REPEATABLE READ snapshot
// starts with the transaction, before the lock wait, so two simultaneous requests could both
// pass the check. Under READ COMMITTED TiDB gives each statement a fresh snapshot.
// MySQL servers (Aiven, local tests) are left exactly as they were.
const isTiDB = (connection) =>
  /tidb/i.test((connection && connection._handshakePacket && connection._handshakePacket.serverVersion) || "");

pool.on("connection", (connection) => {
  if (!isTiDB(connection)) return;
  // Queued before any app query on this connection, so it always runs first.
  connection.query("SET SESSION transaction_isolation = 'READ-COMMITTED'", (error) => {
    if (error) console.error("❌ Could not set READ COMMITTED on a TiDB connection:", describeError(error));
  });
});

const poolPromise = (async () => {
  try {
    const connection = await pool.getConnection();

    console.log("✅ MySQL connected");
    console.log("📦 Database:", process.env.DB_NAME || "ardenby");

    // Safe TLS check: logs only the cipher name, never credentials. Never blocks startup.
    try {
      const [rows] = await connection.query("SHOW SESSION STATUS LIKE 'Ssl_cipher'");
      const cipher = rows[0] && rows[0].Value;
      console.log(cipher ? `🔒 DB TLS: on (${cipher})` : "⚠️ DB TLS: off (set DB_SSL=required or verify)");
      const [[iso]] = await connection.query("SELECT @@transaction_isolation AS level, VERSION() AS version");
      console.log(`🔁 DB isolation: ${iso.level} (${/tidb/i.test(iso.version) ? "TiDB" : "MySQL"})`);
    } catch (_) {
      console.log("ℹ️ DB TLS status could not be read");
    }

    connection.release();
    return pool;
  } catch (error) {
    console.error("❌ MySQL connection failed:", describeError(error));
    throw error;
  }
})();

const testDatabaseConnection = async () => {
  try {
    const db = await poolPromise;

    const [rows] = await db.query(
      "SELECT DATABASE() AS DatabaseName"
    );

    console.log("📦 Connected Database:", rows[0].DatabaseName);
  } catch (error) {
    console.error("❌ Database connection test failed:", describeError(error));
  }
};

module.exports = {
  poolPromise,
  testDatabaseConnection,
};