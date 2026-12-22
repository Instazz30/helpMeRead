CREATE TABLE reader_preferences (
    user_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
    theme VARCHAR(8) CHARACTER SET ascii NOT NULL,
    font_size SMALLINT NOT NULL,
    reading_width VARCHAR(8) CHARACTER SET ascii NOT NULL,
    revision BIGINT NOT NULL,
    client_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    client_sequence BIGINT NOT NULL,
    updated_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    CHECK (theme IN ('system','light','dark')),
    CHECK (font_size IN (15,17,19,21)),
    CHECK (reading_width IN ('compact','standard','wide')),
    CHECK (revision > 0 AND client_sequence > 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs;
