CREATE TABLE reader_conversation_memory (
    version_id BIGINT PRIMARY KEY,
    through_answer_id BIGINT NOT NULL,
    summary TEXT NOT NULL,
    FOREIGN KEY (version_id) REFERENCES document_versions(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs;
