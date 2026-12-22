ALTER TABLE favorite_folders ADD COLUMN starred BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE document_home_info (
    parse_id BIGINT PRIMARY KEY,
    summary VARCHAR(180),
    article_category VARCHAR(20),
    retry_at TIMESTAMP(6) NULL,
    FOREIGN KEY (parse_id) REFERENCES reader_parses(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs;
