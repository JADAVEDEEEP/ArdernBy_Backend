-- GST invoice numbering: one consecutive series per financial year (Rule 46). NOT applied automatically.
-- Review, then run against the database yourself (it only adds a table and a nullable column).
CREATE TABLE IF NOT EXISTS invoice_counters (
  financial_year VARCHAR(7) NOT NULL PRIMARY KEY,
  last_number    INT UNSIGNED NOT NULL
) ENGINE=InnoDB;

ALTER TABLE orders ADD COLUMN invoice_number VARCHAR(40) NULL, ADD UNIQUE KEY uq_orders_invoice_number (invoice_number);
