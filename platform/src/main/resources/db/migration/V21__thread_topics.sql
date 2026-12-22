-- Generated topics are disposable. User-chosen names remain in reader_thread_titles.
CREATE TABLE reader_thread_topics (
    version_id BIGINT NOT NULL,
    thread_id BIGINT NOT NULL,
    title VARCHAR(80) NOT NULL,
    inherited_only BOOLEAN NOT NULL,
    PRIMARY KEY (version_id,thread_id),
    FOREIGN KEY (version_id) REFERENCES document_versions(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs;
