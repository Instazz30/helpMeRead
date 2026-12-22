-- A receipt belongs to one appointment, even after its seat has been revoked.
CREATE TABLE admin_requests (
  request_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  actor CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  seat_id CHAR(36) NOT NULL,
  action_name VARCHAR(40) NOT NULL,
  fingerprint CHAR(64) NOT NULL,
  receipt CHAR(36) NOT NULL UNIQUE,
  outcome ENUM('completed','denied','stale') NOT NULL,
  recorded_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  FOREIGN KEY (actor) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;
