ALTER TABLE document_versions ADD ready_parse_id BIGINT;
ALTER TABLE reader_parses ADD render_data JSON, ADD origin VARCHAR(20) NOT NULL DEFAULT 'browser';
ALTER TABLE reader_paragraphs MODIFY body LONGTEXT NOT NULL;
ALTER TABLE reader_paragraphs ADD FULLTEXT INDEX paragraphs_ngram (body) WITH PARSER ngram;

CREATE TABLE parse_jobs (
    version_id BIGINT PRIMARY KEY,
    state VARCHAR(20) NOT NULL DEFAULT 'queued',
    attempts INT NOT NULL DEFAULT 0,
    lease_token CHAR(36) CHARACTER SET ascii COLLATE ascii_bin,
    lease_until TIMESTAMP(6) NULL,
    next_attempt_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    error VARCHAR(500),
    updated_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    INDEX jobs_to_process (state,next_attempt_at,lease_until),
    FOREIGN KEY (version_id) REFERENCES document_versions(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs;

-- Existing versions receive server snapshots without changing their old anchors.
INSERT INTO parse_jobs(version_id) SELECT id FROM document_versions;
