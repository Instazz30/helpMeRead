-- 先在空库执行 schema.sql，再执行本文件。示例数据在最后回滚。
BEGIN;
INSERT INTO documents(document_id, content_sha256, file_name, local_path)
VALUES (1, lower(hex(zeroblob(32))), '统计入门.pdf', 'example/统计入门.pdf');
INSERT INTO document_parses(parse_id, document_id, parser_key)
VALUES (10, 1, 'demo-extractor-v1/layout-v1');

-- 导入时用同一批文本条目建立阅读器文本层和位置索引。
INSERT INTO text_items(parse_id, page_no, item_no, raw_text, utf16_length) VALUES
    (10, 8, 41, '当样本独立时，增加样本量', 12),
    (10, 9,  0, '可以降低均值估计的方差。', 12);
INSERT INTO anchors(anchor_id, parse_id) VALUES (120, 10);
INSERT INTO anchor_parts
    (parse_id, anchor_id, part_no, page_no, item_no, start16, end16, norm_start16, norm_end16)
VALUES
    (10, 120, 1, 8, 41, 0, 12,  0, 12),
    (10, 120, 2, 9,  0, 0, 12, 12, 24);
INSERT INTO paragraphs(anchor_id, parse_id, reading_order, section_title, normalized_text, search_terms)
VALUES (120, 10, 5, '样本均值', '当样本独立时，增加样本量可以降低均值估计的方差。',
        '样本 均值 当 样本 独立 时 增加 样本量 可以 降低 均值 估计 的 方差');

-- 保存选区时，阅读器已从文本节点取得条目编号和 UTF-16 偏移。
-- 产品中将 anchors、anchor_parts、selections 的写入作为一个事务提交。
INSERT INTO anchors(anchor_id, parse_id) VALUES (350, 10);
INSERT INTO anchor_parts(parse_id, anchor_id, part_no, page_no, item_no, start16, end16) VALUES
    (10, 350, 1, 8, 41, 7, 12),
    (10, 350, 2, 9,  0, 0, 11);
INSERT INTO selections(anchor_id, parse_id, quoted_text)
VALUES (350, 10, '增加样本量可以降低均值估计的方差');

-- 通过半开区间相交找到选区涉及的所有段落，按逻辑阅读顺序返回。
SELECT DISTINCT p.reading_order, p.anchor_id, p.normalized_text
FROM anchor_parts AS selected
JOIN anchor_parts AS part
  ON (part.parse_id, part.page_no, part.item_no) =
     (selected.parse_id, selected.page_no, selected.item_no)
 AND part.start16 < selected.end16 AND selected.start16 < part.end16
JOIN paragraphs AS p ON p.anchor_id = part.anchor_id
WHERE selected.anchor_id = 350
ORDER BY p.reading_order;

-- 直接提问也可以从全文检索得到同一个段落锚点。
SELECT p.anchor_id, p.section_title
FROM paragraph_fts
JOIN paragraphs AS p ON p.anchor_id = paragraph_fts.rowid
WHERE paragraph_fts MATCH '方差' AND p.parse_id = 10
ORDER BY paragraph_fts.rank LIMIT 5;

-- 本次送给模型的 S1 是用户选区，S2 是完整证据段。用实际返回的
-- 合法编号与回答一起写入；同一回答里重复出现的 [S1] 复用一条引用。
INSERT INTO answers(answer_id, parse_id, selection_anchor_id, question, body)
VALUES (77, 10, 350, '这句话有什么前提？',
        '选中的结论是增加样本量可以降低均值估计的方差 [S1]。作者给出的前提是样本独立 [S2]。');
INSERT INTO citations(parse_id, answer_id, source_no, anchor_id) VALUES
    (10, 77, 1, 350),
    (10, 77, 2, 120);

-- 点击回答 77 的 [S1]。实际调用将 77 和 1 换成绑定参数。
-- 加载并校验对应 PDF 后，按序用每一行的位置重建高亮。
SELECT d.local_path, d.content_sha256, dp.parser_key, ap.part_no,
       ap.page_no, ap.item_no, ap.start16, ap.end16, t.raw_text
FROM citations AS c
JOIN document_parses AS dp ON dp.parse_id = c.parse_id
JOIN documents AS d ON d.document_id = dp.document_id
JOIN anchor_parts AS ap ON ap.anchor_id = c.anchor_id AND ap.parse_id = c.parse_id
JOIN text_items AS t ON (t.parse_id, t.page_no, t.item_no) = (ap.parse_id, ap.page_no, ap.item_no)
WHERE c.answer_id = 77 AND c.source_no = 1
ORDER BY ap.part_no;
ROLLBACK;
