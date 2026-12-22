ALTER TABLE reader_parses ADD structure_version INT NOT NULL DEFAULT 0;
ALTER TABLE reader_answers ADD tool_trace JSON;

CREATE TABLE reader_sections (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    parse_id BIGINT NOT NULL,
    parent_id BIGINT,
    title VARCHAR(255) NOT NULL,
    level INT NOT NULL,
    kind VARCHAR(12) CHARACTER SET ascii NOT NULL,
    start_order INT NOT NULL,
    end_order INT NOT NULL,
    INDEX sections_by_parse (parse_id,start_order,end_order),
    FOREIGN KEY (parse_id) REFERENCES reader_parses(id) ON DELETE CASCADE,
    FOREIGN KEY (parent_id) REFERENCES reader_sections(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs;

ALTER TABLE reader_paragraphs ADD section_id BIGINT,
    ADD INDEX paragraphs_by_section (parse_id,section_id,reading_order),
    ADD FOREIGN KEY (section_id) REFERENCES reader_sections(id) ON DELETE SET NULL;

CREATE TABLE reader_paragraph_items (
    parse_id BIGINT NOT NULL,
    page_no INT NOT NULL,
    item_no INT NOT NULL,
    paragraph_id BIGINT NOT NULL,
    start16 INT NOT NULL,
    end16 INT NOT NULL,
    body_start16 INT NOT NULL,
    PRIMARY KEY (parse_id,page_no,item_no),
    INDEX items_by_paragraph (paragraph_id,body_start16),
    FOREIGN KEY (parse_id) REFERENCES reader_parses(id) ON DELETE CASCADE,
    FOREIGN KEY (paragraph_id) REFERENCES reader_paragraphs(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs;
