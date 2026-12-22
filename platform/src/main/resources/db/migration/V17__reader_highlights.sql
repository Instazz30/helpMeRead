CREATE TABLE reader_highlights (
    parse_id BIGINT PRIMARY KEY,
    revision BIGINT NOT NULL,
    marks JSON NOT NULL,
    FOREIGN KEY (parse_id) REFERENCES reader_parses(id) ON DELETE CASCADE
) ENGINE=InnoDB;
