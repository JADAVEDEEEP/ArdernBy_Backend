-- KOVENIK partial COD (advance payment): additive migration. No drops, no data changes.
-- Existing orders get advance_amount = 0, balance_due = 0, advance_payment_id = NULL.
-- payment_method 'cod_partial' and payment_status 'partial_paid' fit the existing VARCHAR(20) columns.
-- Re-runnable: scripts/apply-partial-cod-migration.js skips what already exists.
-- Statements are separated by a line containing only "-- ;;".

-- Advance collected online before the order was created (0 for every other order).
ALTER TABLE orders ADD COLUMN advance_amount DECIMAL(10,2) NOT NULL DEFAULT 0;
-- ;;
-- Cash still to collect on delivery. Set to 0 when the order is delivered or cancelled.
ALTER TABLE orders ADD COLUMN balance_due DECIMAL(10,2) NOT NULL DEFAULT 0;
-- ;;
-- Razorpay payment id of the advance.
ALTER TABLE orders ADD COLUMN advance_payment_id VARCHAR(64) NULL;
-- ;;
-- One payment can create at most one order (refresh, double click, webhook + browser at once).
ALTER TABLE orders ADD UNIQUE KEY uq_orders_advance_payment_id (advance_payment_id);
-- ;;
-- One row per advance payment attempt. The order is created from it only after the
-- payment is verified; nothing here is an order.
--   status: created | failed | completed | refunded | refund_pending | refund_failed | expired
CREATE TABLE cod_advance_payments (
  razorpay_order_id VARCHAR(64) NOT NULL,
  user_id CHAR(36) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'created',
  total_amount DECIMAL(10,2) NOT NULL,
  advance_amount DECIMAL(10,2) NOT NULL,
  shipping_address TEXT NOT NULL,
  payment_id VARCHAR(64) NULL,
  order_id CHAR(36) NULL,
  refund_id VARCHAR(64) NULL,
  last_error VARCHAR(255) NULL,
  created_at DATETIME(6) NOT NULL,
  updated_at DATETIME(6) NOT NULL,
  PRIMARY KEY (razorpay_order_id),
  KEY idx_cod_advance_user (user_id, created_at),
  KEY idx_cod_advance_status (status, created_at)
);
