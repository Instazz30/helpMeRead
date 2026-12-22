ALTER TABLE document_todos
    ADD COLUMN parse_id BIGINT NULL,
    ADD COLUMN parts JSON NULL,
    ADD COLUMN quoted_text MEDIUMTEXT NULL,
    ADD CONSTRAINT todo_source_parse FOREIGN KEY (parse_id) REFERENCES reader_parses(id) ON DELETE CASCADE;
