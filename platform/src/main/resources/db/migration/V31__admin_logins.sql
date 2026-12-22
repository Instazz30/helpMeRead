-- Only the private entry uses these records. The device is a digest of the rotated session ID.
-- A NULL pending_until requires a live MFA mode. Losing the mode never restores the password-only phase.
CREATE TABLE admin_logins (
    device CHAR(64) PRIMARY KEY,
    user_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    seat_id CHAR(36) NOT NULL,
    opened DATETIME(6) NOT NULL,
    pending_until DATETIME(6),
    FOREIGN KEY (user_id) REFERENCES admin_seats(user_id) ON DELETE CASCADE
) ENGINE=InnoDB;
