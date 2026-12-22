-- Keep receipts beyond the lifetime of the user, the library and the file.
CREATE TABLE deletion_records (
    marker VARCHAR(50) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
    object_keys MEDIUMTEXT CHARACTER SET ascii NOT NULL,
    published BOOLEAN NOT NULL DEFAULT FALSE,
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    INDEX pending(published,created_at)
) ENGINE=InnoDB;

CREATE TABLE file_cleanup (
    object_key CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
    marker VARCHAR(50) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    attempts INT NOT NULL DEFAULT 0,
    retry_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    INDEX due(retry_at),
    FOREIGN KEY (marker) REFERENCES deletion_records(marker)
) ENGINE=InnoDB;
CREATE INDEX version_object ON document_versions(object_key);

CREATE TABLE recovery_state (
    singleton TINYINT PRIMARY KEY,
    deployment CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    phase ENUM('fresh','upgrade','ready','hold','review') NOT NULL,
    checkpoint_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin
) ENGINE=InnoDB;
INSERT INTO recovery_state(singleton,deployment,phase)
SELECT 1, UUID(), IF(last_number=0 AND NOT EXISTS(SELECT 1 FROM users), 'fresh', 'upgrade')
FROM reader_number_sequence;
