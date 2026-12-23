-- Rollback for member_drops_phase1.sql.
--
-- Run ONLY after every Featured Drop product has been deleted from the admin (or after
-- deciding to turn them into normal shop products by hand). Dropping the column while
-- drop products exist would make them appear in the public shop.
--
-- Deploy the backend code WITHOUT the drop feature before running this.

DROP TABLE IF EXISTS featured_drops;
ALTER TABLE products DROP INDEX idx_products_member_drop;
ALTER TABLE products DROP COLUMN is_member_drop;
