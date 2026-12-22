"""Track saved Markdown revisions and safely reuse anchors across revisions."""

from collections import Counter
from itertools import groupby


SCHEMA = """CREATE TABLE IF NOT EXISTS markdown_revisions (
    edition_id INTEGER NOT NULL REFERENCES documents(document_id),
    revision INTEGER NOT NULL,
    document_id INTEGER NOT NULL REFERENCES documents(document_id),
    PRIMARY KEY (edition_id, revision)
) STRICT"""


def edition_for_document(db, doc, edition=None):
    if edition is not None and type(edition) is not int:
        raise ValueError("Markdown 版本标识无效。")
    rows = db.execute("""SELECT DISTINCT edition_id FROM markdown_revisions
        WHERE document_id=? AND (? IS NULL OR edition_id=?) LIMIT 2""", (doc, edition, edition)).fetchall()
    if edition is not None and not rows:
        raise ValueError("这份文件不属于该 Markdown 版本。")
    if len(rows) == 1:
        return rows[0]["edition_id"]
    # Identical file content may appear in separate editing histories.
    return doc if any(row["edition_id"] == doc for row in rows) else None


def edition_head(db, edition):
    return db.execute("""SELECT v.revision, d.document_id, d.content_sha256
        FROM markdown_revisions v JOIN documents d USING (document_id)
        WHERE v.edition_id=? ORDER BY v.revision DESC LIMIT 1""", (edition,)).fetchone()


def add_revision(db, base_sha, new_doc, edition, parser):
    base = db.execute("""SELECT d.document_id FROM documents d
        JOIN document_parses p USING (document_id) WHERE d.content_sha256=? AND p.parser_key=?""",
        (base_sha, parser)).fetchone()
    if not base:
        raise ValueError("找不到编辑前的 Markdown 版本。")
    base_doc = base["document_id"]
    edition = edition_for_document(db, base_doc, edition) or base_doc
    head = edition_head(db, edition)
    if head and head["document_id"] not in (base_doc, new_doc):
        raise ValueError("这份 Markdown 已在其他标签页保存了更新。请复制当前草稿，再重新打开最新版。")
    if not head:
        db.execute("INSERT INTO markdown_revisions VALUES (?,1,?)", (edition, base_doc))
        revision = 1
        current = base_doc
    else:
        revision = head["revision"]
        current = head["document_id"]
    if new_doc != current:
        db.execute("INSERT INTO markdown_revisions VALUES (?,?,?)", (edition, revision + 1, new_doc))
    return edition


def related_parses(db, edition, old_parse, new_parse, parser):
    if type(edition) is not int or type(new_parse) is not int:
        return None
    rows = db.execute("""SELECT p.parse_id,d.content_sha256 FROM document_parses p
        JOIN documents d USING (document_id)
        WHERE p.parse_id IN (?,?) AND p.parser_key=? AND EXISTS (
            SELECT 1 FROM markdown_revisions v WHERE v.edition_id=? AND v.document_id=p.document_id
        )""", (old_parse, new_parse, parser, edition)).fetchall()
    return next((row for row in rows if row["parse_id"] == new_parse), None) if len(rows) == 2 else None


def remap_parts(db, old_parse, new_parse, parts):
    def blocks(parse):
        rows = db.execute("""SELECT page_no,item_no,raw_text FROM text_items
            WHERE parse_id=? ORDER BY page_no,item_no""", (parse,))
        return {page: tuple(row["raw_text"] for row in items)
                for page, items in groupby(rows, key=lambda row: row["page_no"])}

    old_blocks, new_blocks = blocks(old_parse), blocks(new_parse)
    old_counts, new_counts = Counter(old_blocks.values()), Counter(new_blocks.values())
    # Duplicate blocks on either side are ambiguous even when the excerpt is identical.
    unique_targets = {text: page for page, text in new_blocks.items() if new_counts[text] == 1}
    mapping = {}
    for page in dict.fromkeys(part["page_no"] for part in parts):
        block = old_blocks[page]
        if old_counts[block] != 1 or block not in unique_targets:
            return None
        mapping[page] = unique_targets[block]
    if len({new - old for old, new in mapping.items()}) != 1:
        return None
    return [{**part, "page_no": mapping[part["page_no"]]} for part in parts]
