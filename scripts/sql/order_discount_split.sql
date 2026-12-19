-- KOVENIK: member discount and coupon discount stored separately on each order.
-- Additive, no drops, no data changes. Existing orders get 0 in both columns
-- (their coupon discount stays in discount_amount, as before).
-- Re-runnable: scripts/apply-order-discount-split-migration.js skips what already exists.
-- Statements are separated by a line containing only "-- ;;".

-- What the membership took off the regular selling prices (0 for non-members).
ALTER TABLE orders ADD COLUMN member_discount DECIMAL(10,2) NOT NULL DEFAULT 0;
-- ;;
-- What the coupon took off. Always 0 for members (coupons and membership never combine).
ALTER TABLE orders ADD COLUMN coupon_discount DECIMAL(10,2) NOT NULL DEFAULT 0;
