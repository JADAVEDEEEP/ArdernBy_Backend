// Applies the two additive security migrations:
//   scripts/sql/auth_sessions.sql   (cookie sessions / refresh-token rotation)
//   scripts/sql/coupon_limits.sql   (coupon redemption limits)
//
//   node scripts/apply-security-migrations.js           -> shows target + what is missing, changes NOTHING
//   node scripts/apply-security-migrations.js --apply   -> creates only what is missing
//
// The default is a dry run on purpose: the .env database may be the live one. Back it up first.
// Both migrations are additive (new table / new nullable columns) and safe to re-run.
require("dotenv").config();
const fs = require("fs");
const path = require("path");
const mysql = require("mysql2/promise");

const read = (name) => fs.readFileSync(path.join(__dirname, "sql", name), "utf8");

// Statements of a .sql file, without comment lines.
const statements = (sql) =>
  sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);

(async () => {
  const apply = process.argv.includes("--apply");
  const connection = await mysql.createConnection({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    ssl: /aivencloud\.com$/.test(process.env.DB_HOST || "") ? { rejectUnauthorized: false } : undefined,
  });

  try {
    console.log(`Target: ${process.env.DB_HOST}:${process.env.DB_PORT} / ${process.env.DB_NAME}`);

    const tableExists = async (name) => {
      const [rows] = await connection.query(
        "SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?",
        [name]
      );
      return Number(rows[0].n) === 1;
    };
    const columnExists = async (table, column) => {
      const [rows] = await connection.query(
        "SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?",
        [table, column]
      );
      return Number(rows[0].n) === 1;
    };

    if (!(await tableExists("coupons"))) throw new Error("coupons does not exist; refusing to continue.");

    const plan = [];
    if (!(await tableExists("auth_sessions"))) plan.push({ label: "create table auth_sessions", sql: statements(read("auth_sessions.sql")) });
    if (!(await columnExists("coupons", "usage_limit"))) plan.push({ label: "add coupons.usage_limit", sql: ["ALTER TABLE coupons ADD COLUMN usage_limit INT NULL"] });
    if (!(await columnExists("coupons", "per_user_limit"))) plan.push({ label: "add coupons.per_user_limit", sql: ["ALTER TABLE coupons ADD COLUMN per_user_limit INT NULL"] });
    if (!(await tableExists("coupon_redemptions"))) {
      plan.push({
        label: "create table coupon_redemptions",
        sql: statements(read("coupon_limits.sql")).filter((s) => /^CREATE TABLE/i.test(s)),
      });
    }

    if (plan.length === 0) {
      console.log("Nothing to do: everything is already in place.");
      return;
    }

    console.log("Missing:");
    for (const step of plan) console.log("  - " + step.label);

    if (!apply) {
      console.log("Dry run only. Back up the database, then re-run with --apply.");
      return;
    }

    for (const step of plan) {
      for (const sql of step.sql) await connection.query(sql);
      console.log("Done: " + step.label);
    }
  } finally {
    await connection.end();
  }
})().catch((error) => {
  console.error("Migration failed:", error.message);
  process.exit(1);
});
