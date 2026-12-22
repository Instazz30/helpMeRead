CREATE TABLE document_versions (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    document_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    version_no BIGINT NOT NULL,
    file_name VARCHAR(255) NOT NULL,
    format VARCHAR(8) CHARACTER SET ascii NOT NULL,
    object_key CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    sha256 CHAR(64) CHARACTER SET ascii NOT NULL,
    byte_size BIGINT NOT NULL,
    created_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    UNIQUE (document_id, version_no),
    FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs;

INSERT INTO document_versions(document_id,version_no,file_name,format,object_key,sha256,byte_size)
SELECT id,1,name,format,object_key,sha256,byte_size FROM documents;

ALTER TABLE documents ADD current_version_id BIGINT;
UPDATE documents d JOIN document_versions v ON v.document_id=d.id
SET d.current_version_id=v.id;

CREATE TABLE reader_parses (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    version_id BIGINT NOT NULL,
    parser_key VARCHAR(160) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    fingerprint CHAR(64) CHARACTER SET ascii NOT NULL,
    pages JSON NOT NULL,
    UNIQUE (version_id, parser_key),
    FOREIGN KEY (version_id) REFERENCES document_versions(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs;

CREATE TABLE reader_paragraphs (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    parse_id BIGINT NOT NULL,
    reading_order INT NOT NULL,
    body MEDIUMTEXT NOT NULL,
    parts JSON NOT NULL,
    UNIQUE (parse_id, reading_order),
    FOREIGN KEY (parse_id) REFERENCES reader_parses(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs;

CREATE TABLE reader_answers (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    parse_id BIGINT NOT NULL,
    selection_parts JSON,
    quoted_text MEDIUMTEXT,
    question TEXT,
    body MEDIUMTEXT,
    context_mode VARCHAR(30),
    web_sources JSON NOT NULL,
    created_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    FOREIGN KEY (parse_id) REFERENCES reader_parses(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs;

CREATE TABLE reader_citations (
    answer_id BIGINT NOT NULL,
    source_no INT NOT NULL,
    quoted_text MEDIUMTEXT NOT NULL,
    parts JSON NOT NULL,
    PRIMARY KEY (answer_id, source_no),
    FOREIGN KEY (answer_id) REFERENCES reader_answers(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs;
