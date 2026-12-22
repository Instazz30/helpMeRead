-- A single serialization point for the small invite-only team's administrative commands.
CREATE TABLE admin_policy (
  singleton TINYINT PRIMARY KEY,
  initialized BOOLEAN NOT NULL DEFAULT FALSE,
  registration BOOLEAN NOT NULL DEFAULT TRUE,
  parsing BOOLEAN NOT NULL DEFAULT TRUE,
  revision BIGINT NOT NULL DEFAULT 1
) ENGINE=InnoDB;
INSERT INTO admin_policy(singleton) VALUES(1);

CREATE TABLE admin_seats (
  user_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  seat_id CHAR(36) NOT NULL UNIQUE,
  authority ENUM('support','security','super') NOT NULL,
  issuer CHAR(36) CHARACTER SET ascii COLLATE ascii_bin,
  issuer_seat CHAR(36),
  invited_version BIGINT NOT NULL,
  invite_until DATETIME(6) NOT NULL,
  valid_until DATETIME(6),
  accepted_at DATETIME(6),
  entered_at DATETIME(6),
  deployment_hash CHAR(64),
  factor VARBINARY(100),
  backup_hash CHAR(64),
  last_step BIGINT NOT NULL DEFAULT -1,
  setup_device CHAR(64),
  setup_until DATETIME(6),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE admin_modes (
  device CHAR(64) PRIMARY KEY,
  user_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  started DATETIME(6) NOT NULL,
  touched DATETIME(6) NOT NULL,
  FOREIGN KEY (user_id) REFERENCES admin_seats(user_id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE admin_audit (
  seq BIGINT AUTO_INCREMENT PRIMARY KEY,
  receipt CHAR(36) NOT NULL UNIQUE,
  happened DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  actor CHAR(36) NOT NULL,
  authority VARCHAR(16) NOT NULL,
  action_name VARCHAR(40) NOT NULL,
  target CHAR(36),
  reason VARCHAR(40) NOT NULL,
  outcome VARCHAR(16) NOT NULL,
  transition VARCHAR(100) NOT NULL,
  INDEX by_target(target,happened), INDEX by_actor(actor,happened)
) ENGINE=InnoDB;

CREATE TABLE admin_cases (
  receipt CHAR(36) PRIMARY KEY,
  user_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  handler CHAR(36) NOT NULL,
  status ENUM('open','working','resolved','mistake') NOT NULL,
  updated DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE account_quota (
  user_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  storage_mb INT NOT NULL,
  daily_ai INT NOT NULL,
  until_at DATETIME(6) NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE ai_requests (
  user_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  request_id CHAR(36) NOT NULL,
  started DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  finished BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY(user_id,request_id),
  INDEX (started),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;

-- A password change, suspension or pending deletion must also invalidate invitations.
DELIMITER //
CREATE TRIGGER invalidate_management AFTER UPDATE ON users FOR EACH ROW
BEGIN
  IF NEW.security_version<>OLD.security_version OR NEW.email_verified_at IS NULL THEN
    DELETE FROM admin_modes WHERE user_id=OLD.id;
    DELETE FROM admin_seats WHERE (user_id=OLD.id OR issuer=OLD.id) AND accepted_at IS NULL;
  END IF;
END//
DELIMITER ;

ALTER TABLE documents ADD COLUMN upload_id CHAR(36),
  ADD UNIQUE KEY upload_once(library_id,upload_id);
