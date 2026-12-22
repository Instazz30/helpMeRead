-- NULL means no recorded name, the empty string marks an explicit removal.
ALTER TABLE reader_learning_preferences
    ADD COLUMN preferred_name VARCHAR(40) NULL,
    ADD COLUMN revision BIGINT NOT NULL DEFAULT 0;
