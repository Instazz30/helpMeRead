-- 适用于启用 FTS5 的 SQLite 3.37+。每个数据库连接都应开启外键。
PRAGMA foreign_keys = ON;
BEGIN;

-- 每份内容不同的 PDF 有独立记录。保留可按哈希校验的原文件。
CREATE TABLE documents (
    document_id INTEGER PRIMARY KEY,
    content_sha256 TEXT NOT NULL UNIQUE
        CHECK (length(content_sha256) = 64 AND content_sha256 NOT GLOB '*[^0-9a-f]*'),
    file_name TEXT NOT NULL,
    local_path TEXT NOT NULL
) STRICT;

-- parser_key 包含 PDF.js 版本、文本提取配置及版面切段规则版本。
-- 解析结果发布后只读。改变文本条目或段落边界时写入新快照。
CREATE TABLE document_parses (
    parse_id INTEGER PRIMARY KEY,
    document_id INTEGER NOT NULL REFERENCES documents,
    parser_key TEXT NOT NULL,
    UNIQUE (document_id, parser_key)
) STRICT;

CREATE TABLE IF NOT EXISTS markdown_revisions (
    edition_id INTEGER NOT NULL REFERENCES documents(document_id),
    revision INTEGER NOT NULL,
    document_id INTEGER NOT NULL REFERENCES documents(document_id),
    PRIMARY KEY (edition_id, revision)
) STRICT;

CREATE TABLE text_items (
    parse_id INTEGER NOT NULL REFERENCES document_parses,
    page_no INTEGER NOT NULL CHECK (page_no >= 1),  -- PDF 物理页，从 1 开始
    item_no INTEGER NOT NULL CHECK (item_no >= 0),  -- 本页文本条目，从 0 开始
    raw_text TEXT NOT NULL,
    utf16_length INTEGER NOT NULL CHECK (utf16_length >= 0),  -- 导入端用 JS string.length 填写
    PRIMARY KEY (parse_id, page_no, item_no)
) STRICT;

-- 选区和段落都能成为引用目标，共用一套原文范围。
CREATE TABLE anchors (
    anchor_id INTEGER PRIMARY KEY,
    parse_id INTEGER NOT NULL REFERENCES document_parses,
    UNIQUE (parse_id, anchor_id)
) STRICT;

CREATE TABLE anchor_parts (
    parse_id INTEGER NOT NULL,
    anchor_id INTEGER NOT NULL,
    part_no INTEGER NOT NULL CHECK (part_no >= 1),  -- 阅读顺序，允许跨页
    page_no INTEGER NOT NULL,
    item_no INTEGER NOT NULL,
    start16 INTEGER NOT NULL CHECK (start16 >= 0),
    end16 INTEGER NOT NULL CHECK (end16 > start16),
    -- 段落可记录原文与清理后段落文本的对齐。按变换边界拆分，
    -- 删除对应空区间，插入的分隔符在清理后的偏移中留空隙。
    norm_start16 INTEGER,
    norm_end16 INTEGER,
    CHECK ((norm_start16 IS NULL AND norm_end16 IS NULL)
        OR (norm_start16 IS NOT NULL AND norm_end16 IS NOT NULL
            AND norm_start16 >= 0 AND norm_end16 >= norm_start16)),
    PRIMARY KEY (anchor_id, part_no),
    FOREIGN KEY (parse_id, anchor_id) REFERENCES anchors (parse_id, anchor_id),
    FOREIGN KEY (parse_id, page_no, item_no) REFERENCES text_items
) STRICT;

CREATE INDEX anchor_parts_by_item
    ON anchor_parts (parse_id, page_no, item_no, start16, end16);

-- 原文条目和位置一经写入即保持不变；纠正位置时新建锚点。
CREATE TRIGGER text_items_no_update BEFORE UPDATE ON text_items BEGIN
    SELECT RAISE(ABORT, 'create a new parse to change source text');
END;
CREATE TRIGGER anchor_parts_no_update BEFORE UPDATE ON anchor_parts BEGIN
    SELECT RAISE(ABORT, 'create a new anchor to change its source ranges');
END;
CREATE TRIGGER anchor_parts_check_bounds BEFORE INSERT ON anchor_parts
WHEN NEW.end16 > (SELECT utf16_length FROM text_items
                  WHERE (parse_id, page_no, item_no) = (NEW.parse_id, NEW.page_no, NEW.item_no))
BEGIN
    SELECT RAISE(ABORT, 'source range exceeds text item');
END;

CREATE TABLE paragraphs (
    anchor_id INTEGER PRIMARY KEY,
    parse_id INTEGER NOT NULL,
    reading_order INTEGER NOT NULL CHECK (reading_order >= 1),
    section_title TEXT NOT NULL DEFAULT '',
    normalized_text TEXT NOT NULL,
    search_terms TEXT NOT NULL,  -- 将标题和正文分词后，以空格连接
    UNIQUE (parse_id, reading_order),
    FOREIGN KEY (parse_id, anchor_id) REFERENCES anchors (parse_id, anchor_id)
) STRICT;

CREATE TABLE selections (
    anchor_id INTEGER PRIMARY KEY,
    parse_id INTEGER NOT NULL,
    quoted_text TEXT NOT NULL,  -- 用户当时看到的选文，供展示
    UNIQUE (parse_id, anchor_id),
    FOREIGN KEY (parse_id, anchor_id) REFERENCES anchors (parse_id, anchor_id)
) STRICT;

CREATE TABLE answers (
    answer_id INTEGER PRIMARY KEY,
    parse_id INTEGER NOT NULL REFERENCES document_parses,
    selection_anchor_id INTEGER,  -- 文档级提问时为空
    question TEXT NOT NULL,
    body TEXT NOT NULL,
    thread_id INTEGER NOT NULL DEFAULT 0,
    is_question INTEGER NOT NULL DEFAULT 0 CHECK (is_question IN (0, 1)),
    web_sources TEXT NOT NULL DEFAULT '[]',
    UNIQUE (parse_id, answer_id),
    FOREIGN KEY (parse_id, selection_anchor_id) REFERENCES selections (parse_id, anchor_id)
) STRICT;

-- 正文中的 [S1] 对应该回答的 source_no=1。模型可用编号由应用在请求前分配。
CREATE TABLE citations (
    parse_id INTEGER NOT NULL,
    answer_id INTEGER NOT NULL,
    source_no INTEGER NOT NULL CHECK (source_no >= 1),
    anchor_id INTEGER NOT NULL,
    PRIMARY KEY (answer_id, source_no),
    FOREIGN KEY (parse_id, answer_id) REFERENCES answers (parse_id, answer_id),
    FOREIGN KEY (parse_id, anchor_id) REFERENCES anchors (parse_id, anchor_id)
) STRICT;

CREATE VIRTUAL TABLE paragraph_fts USING fts5(
    search_terms, content='paragraphs', content_rowid='anchor_id'
);
CREATE TRIGGER paragraphs_fts_insert AFTER INSERT ON paragraphs BEGIN
    INSERT INTO paragraph_fts(rowid, search_terms) VALUES (NEW.anchor_id, NEW.search_terms);
END;
CREATE TRIGGER paragraphs_fts_delete AFTER DELETE ON paragraphs BEGIN
    INSERT INTO paragraph_fts(paragraph_fts, rowid, search_terms)
        VALUES ('delete', OLD.anchor_id, OLD.search_terms);
END;
CREATE TRIGGER paragraphs_fts_update AFTER UPDATE OF anchor_id, search_terms ON paragraphs BEGIN
    INSERT INTO paragraph_fts(paragraph_fts, rowid, search_terms)
        VALUES ('delete', OLD.anchor_id, OLD.search_terms);
    INSERT INTO paragraph_fts(rowid, search_terms) VALUES (NEW.anchor_id, NEW.search_terms);
END;
COMMIT;
