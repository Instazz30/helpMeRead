-- A deleted document must not revoke reading time or earned card finishes.
-- Keep only its identifier and totals, never its name or text.
CREATE TABLE reading_days (
    library_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    read_day DATE NOT NULL,
    document_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    elapsed_ms BIGINT NOT NULL,
    characters_read INT NOT NULL,
    last_end_ms BIGINT NOT NULL,
    PRIMARY KEY (library_id, read_day, document_id),
    FOREIGN KEY (library_id) REFERENCES libraries(id) ON DELETE CASCADE
) ENGINE=InnoDB;

ALTER TABLE libraries ADD COLUMN card_finish VARCHAR(16) CHARACTER SET ascii NOT NULL DEFAULT 'auto';
