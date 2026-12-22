ALTER TABLE users ADD COLUMN reader_number BIGINT;

UPDATE users u
JOIN (SELECT id, ROW_NUMBER() OVER (ORDER BY created_at, id) AS ordinal FROM users) ranked
    ON ranked.id = u.id
SET u.reader_number = ranked.ordinal;

ALTER TABLE users MODIFY reader_number BIGINT NOT NULL, ADD UNIQUE (reader_number);

-- Allocate inside the registration transaction so a rejected signup consumes no number.
CREATE TABLE reader_number_sequence (
    singleton TINYINT PRIMARY KEY CHECK (singleton = 1),
    last_number BIGINT NOT NULL
) ENGINE=InnoDB;

INSERT INTO reader_number_sequence SELECT 1, COALESCE(MAX(reader_number), 0) FROM users;
