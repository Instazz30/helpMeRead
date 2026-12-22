-- Thread 0 is the original conversation of each version.
CREATE TABLE reader_threads (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    version_id BIGINT NOT NULL,
    parent_id BIGINT,
    fork_answer_id BIGINT,
    FOREIGN KEY (version_id) REFERENCES document_versions(id) ON DELETE CASCADE
) ENGINE=InnoDB;

ALTER TABLE reader_answers ADD COLUMN thread_id BIGINT NOT NULL DEFAULT 0,
    ADD INDEX reader_thread_turns (parse_id, thread_id, id);

-- Inherit references only. Deleting an answer removes it from every branch.
CREATE TABLE reader_thread_history (
    thread_id BIGINT NOT NULL,
    answer_id BIGINT NOT NULL,
    PRIMARY KEY (thread_id,answer_id),
    FOREIGN KEY (thread_id) REFERENCES reader_threads(id) ON DELETE CASCADE,
    FOREIGN KEY (answer_id) REFERENCES reader_answers(id) ON DELETE CASCADE
) ENGINE=InnoDB;

ALTER TABLE reader_conversation_memory
    ADD COLUMN thread_id BIGINT NOT NULL DEFAULT 0,
    DROP PRIMARY KEY, ADD PRIMARY KEY (version_id,thread_id);

CREATE TABLE reader_learning_preferences (
    user_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
    proficiency VARCHAR(16) NOT NULL,
    style VARCHAR(16) NOT NULL,
    detail VARCHAR(16) NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;
