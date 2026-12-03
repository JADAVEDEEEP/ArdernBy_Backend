-- KOVENIK coupon redemption limits.
--
-- ADDITIVE ONLY. Two nullable columns on `coupons` (NULL = unlimited, which is how every
-- existing coupon keeps behaving) and one new table. No existing row is changed.
--
-- Prefer the checked runner (dry run by default, skips what already exists):
--   node scripts/apply-security-migrations.js            (shows what is missing)
--   node scripts/apply-security-migrations.js --apply
--
-- Plain-mysql users: the two ALTER lines fail with "Duplicate column" if run twice; the runner
-- avoids that.
--
-- Back up first (db-backups/ has the dump helper used for earlier migrations).

ALTER TABLE coupons ADD COLUMN usage_limit INT NULL;
ALTER TABLE coupons ADD COLUMN per_user_limit INT NULL;

-- One row per order that redeemed a coupon. UNIQUE(order_id): an order cannot redeem twice.
-- A redemption is "active" while its order is not Cancelled (the code joins to orders), so
-- cancelling an order frees the use without any bookkeeping here.
CREATE TABLE IF NOT EXISTS coupon_redemptions (
  id         CHAR(36)    NOT NULL PRIMARY KEY,
  coupon_id  CHAR(36)    NOT NULL,
  user_id    CHAR(36)    NOT NULL,
  order_id   CHAR(36)    NOT NULL,
  created_at DATETIME(6) NOT NULL,
  UNIQUE KEY uq_coupon_redemptions_order (order_id),
  KEY ix_coupon_redemptions_coupon (coupon_id),
  KEY ix_coupon_redemptions_user (coupon_id, user_id)
);
