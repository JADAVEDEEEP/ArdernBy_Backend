-- KOVENIK members-only Featured Drops, phase 1.
--
-- ADDITIVE ONLY. It adds one defaulted column to `products` and one new table. Every
-- existing product gets is_member_drop = 0, so the shop, cart, orders and admin keep
-- working exactly as before. Nothing is dropped, renamed or rewritten.
--
--   node scripts/apply-member-drops-migration.js           (dry run, prints the statements)
--   node scripts/apply-member-drops-migration.js --apply   (runs them)
--
-- ORDER MATTERS: apply this BEFORE deploying the backend code that reads the column,
-- otherwise every product query fails with "Unknown column is_member_drop".
-- Rollback: scripts/sql/member_drops_phase1_down.sql (only once no drop product exists).
--
-- Dates are stored in UTC. Statements are separated by "-- ;;" lines for the runner.

-- 1 = this product exists only as a members-only Featured Drop. It is never listed,
-- searched, linked, carted or ordered through the normal shop.
ALTER TABLE products
  ADD COLUMN is_member_drop TINYINT(1) NOT NULL DEFAULT 0
-- ;;
ALTER TABLE products ADD INDEX idx_products_member_drop (is_member_drop)
-- ;;
CREATE TABLE IF NOT EXISTS featured_drops (
  product_id    VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  drop_title    VARCHAR(150) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  status        VARCHAR(10)  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'draft',
  display_order INT NOT NULL DEFAULT 0,
  starts_at     DATETIME NULL,
  ends_at       DATETIME NULL,
  created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (product_id),
  KEY idx_featured_drops_live (status, display_order),
  CONSTRAINT FK_featured_drops_product FOREIGN KEY (product_id)
    REFERENCES products (id) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT CK_featured_drops_status CHECK (status IN ('draft', 'live', 'ended'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
