-- Keep UUIDs, reader numbers and every existing library relationship.
ALTER TABLE users
  ADD COLUMN account_state ENUM('active','frozen','disabled','deleting') NOT NULL DEFAULT 'active',
  ADD COLUMN security_version BIGINT NOT NULL DEFAULT 1;

-- A suspended account must not regain its old sessions when it is reactivated.
CREATE TRIGGER advance_account_security BEFORE UPDATE ON users FOR EACH ROW
SET NEW.security_version = GREATEST(NEW.security_version, OLD.security_version +
  IF(NEW.account_state <> OLD.account_state OR NEW.email <> OLD.email
     OR CAST(NEW.password_hash AS BINARY) <> CAST(OLD.password_hash AS BINARY), 1, 0));

CREATE TRIGGER revoke_account_sessions AFTER UPDATE ON users FOR EACH ROW
DELETE FROM SPRING_SESSION WHERE PRINCIPAL_NAME=OLD.id AND NEW.security_version <> OLD.security_version;

-- Authenticated V24 principals are email addresses, never upgrade them in place.
DELETE FROM SPRING_SESSION WHERE PRINCIPAL_NAME IS NOT NULL;
