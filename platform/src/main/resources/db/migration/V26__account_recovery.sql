-- Existing addresses have never been verified. Never infer ownership from old sessions.
ALTER TABLE users ADD COLUMN email_verified_at DATETIME(6) NULL;
DELETE FROM SPRING_SESSION WHERE PRINCIPAL_NAME IS NOT NULL;

-- The identifier alone is not a credential. Codes and signed links are derived at delivery.
CREATE TABLE account_mail (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  kind ENUM('invite','join','verify','reset','notice') NOT NULL,
  email VARCHAR(254) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  user_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin,
  version BIGINT,
  invitation CHAR(36) CHARACTER SET ascii COLLATE ascii_bin,
  detail VARCHAR(400),
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  expires_at DATETIME(6) NOT NULL,
  delivered_at DATETIME(6),
  retry_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  retries INT NOT NULL DEFAULT 0,
  failures INT NOT NULL DEFAULT 0,
  state ENUM('open','used','revoked') NOT NULL DEFAULT 'open',
  INDEX outgoing(state,delivered_at,retry_at), INDEX recipient(email,kind), INDEX owner(user_id,kind)
) ENGINE=InnoDB;

CREATE TABLE account_events (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  detail VARCHAR(400) NOT NULL,
  occurred_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  INDEX history(user_id,occurred_at),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE security_limits (
  bucket CHAR(64) CHARACTER SET ascii PRIMARY KEY,
  attempts INT NOT NULL,
  until_at DATETIME(6) NOT NULL,
  INDEX expiry(until_at)
) ENGINE=InnoDB;

CREATE TABLE account_deletions (
  user_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  receipt CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
  due_at DATETIME(6) NOT NULL,
  paused_at DATETIME(6),
  started_at DATETIME(6),
  retry_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  attempts INT NOT NULL DEFAULT 0,
  INDEX due(due_at,retry_at),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;
CREATE TABLE deletion_files (
  receipt CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  object_key CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  PRIMARY KEY (receipt,object_key),
  FOREIGN KEY (receipt) REFERENCES account_deletions(receipt) ON DELETE CASCADE
) ENGINE=InnoDB;

DELIMITER //
CREATE TRIGGER pause_account_deletion BEFORE UPDATE ON users FOR EACH ROW PRECEDES advance_account_security
BEGIN
  IF OLD.account_state='deleting' AND NEW.account_state IN ('frozen','disabled') THEN
    UPDATE account_deletions SET paused_at=NOW(6) WHERE user_id=OLD.id AND started_at IS NULL;
  ELSEIF OLD.account_state IN ('frozen','disabled') AND NEW.account_state IN ('active','deleting') THEN
    UPDATE account_deletions SET due_at=TIMESTAMPADD(MICROSECOND,TIMESTAMPDIFF(MICROSECOND,paused_at,NOW(6)),due_at),
      paused_at=NULL WHERE user_id=OLD.id AND paused_at IS NOT NULL;
    IF ROW_COUNT()>0 THEN SET NEW.account_state='deleting'; END IF;
  END IF;
  IF NEW.account_state<>OLD.account_state AND EXISTS
      (SELECT 1 FROM account_deletions WHERE user_id=OLD.id AND started_at IS NOT NULL) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Account cleanup already started';
  END IF;
END//
DELIMITER ;
