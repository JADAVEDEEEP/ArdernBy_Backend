-- Results of "Puri website ka analysis karo" (AI Agent), for "pichli baar se kya badla".
-- Additive and re-runnable. Holds scores and check names only: no customer data, no secrets.
CREATE TABLE IF NOT EXISTS site_reports (
  id CHAR(36) NOT NULL PRIMARY KEY,
  created_at DATETIME(6) NOT NULL,
  created_by CHAR(36) NULL,
  report TEXT NOT NULL,
  KEY idx_site_reports_created (created_at)
);
