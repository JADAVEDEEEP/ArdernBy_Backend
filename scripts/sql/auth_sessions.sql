-- KOVENIK cookie sessions (refresh-token rotation).
--
-- ADDITIVE ONLY: one new table, no change to any existing table or row. Safe to run more
-- than once. Apply it BEFORE switching the storefront to cookie sign-in:
--
--   node scripts/apply-security-migrations.js            (dry run: shows what is missing)
--   node scripts/apply-security-migrations.js --apply    (creates it)
--
-- Until it exists the API still works: cookie sign-in then issues one longer-lived access
-- cookie and no refresh token (no rotation), and logs a warning.
--
-- Only a SHA-256 hash of each refresh secret is stored, never the secret itself.
-- No foreign keys on purpose (history table; must never block the shop tables).

CREATE TABLE IF NOT EXISTS auth_sessions (
  id                CHAR(36)     NOT NULL PRIMARY KEY,
  user_id           CHAR(36)     NOT NULL,
  family_id         CHAR(36)     NOT NULL,
  token_hash        CHAR(64)     NOT NULL,
  family_created_at DATETIME(6)  NOT NULL,
  created_at        DATETIME(6)  NOT NULL,
  expires_at        DATETIME(6)  NOT NULL,
  rotated_at        DATETIME(6)  NULL,
  revoked_at        DATETIME(6)  NULL,
  replaced_by       CHAR(36)     NULL,
  ip                VARCHAR(64)  NULL,
  user_agent        VARCHAR(255) NULL,
  KEY ix_auth_sessions_user (user_id),
  KEY ix_auth_sessions_family (family_id),
  KEY ix_auth_sessions_expiry (expires_at)
);
