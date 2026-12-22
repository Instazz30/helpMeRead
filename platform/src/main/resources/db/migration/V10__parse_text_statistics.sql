ALTER TABLE reader_parses ADD paragraph_count INT NOT NULL DEFAULT 0,
    ADD character_count BIGINT NOT NULL DEFAULT 0;

UPDATE reader_parses p JOIN (
    SELECT parse_id,COUNT(*) AS count,SUM(CHAR_LENGTH(body)) AS characters
    FROM reader_paragraphs GROUP BY parse_id
) totals ON totals.parse_id=p.id
SET p.paragraph_count=totals.count,p.character_count=totals.characters;
