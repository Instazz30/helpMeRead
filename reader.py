"""支持 PDF、Markdown 和 Word 的本地阅读器。"""

import argparse
import hashlib
import json
import re
import shutil
import sqlite3
import subprocess
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from itertools import zip_longest
from pathlib import Path
from tempfile import NamedTemporaryFile
from types import SimpleNamespace
from urllib.parse import parse_qs, quote, urlsplit
from zipfile import ZipFile

from agent import engine, evidence, trace
from agent.profile import reader_profile, valid_name
from code_research import document_definition, document_explanations, public_api, selected_symbol
from explanation import api_key, generate_explanation, learning_instruction, INSUFFICIENT_EVIDENCE, ModelError, source_numbers
from agent.context import RECENT_TURNS, relevant
from agent.conversation import recall_conversation, summarize_title
from agent.reading_assistant import answer_with_tools, prepare_answer
from retrieval import question_sources
from markdown_versions import SCHEMA as MARKDOWN_SCHEMA, add_revision, edition_for_document, edition_head, related_parses, remap_parts


ROOT = Path(__file__).resolve().parent
PDF = ROOT / "output/pdf/sampling.pdf"
PARSER = "pdfjs-5.6.205/default-text-items-v1"
FORMATS = {
    "pdf": ("application/pdf", PARSER),
    "md": ("text/markdown", "marked-17.0.5/blocks-v1"),
    "docx": ("application/vnd.openxmlformats-officedocument.wordprocessingml.document",
             "mammoth-1.13.1/blocks-v1"),
}
PARSER_FORMATS = {parser: kind for kind, (_, parser) in FORMATS.items()}
STATIC = {
    "/": ("web/index.html", "text/html; charset=utf-8"),
    "/react-build/reader.js": ("web/react-build/reader.js", "text/javascript"),
    "/assets/mermaid-frame.js": ("web/react-build/mermaid-frame.js", "text/javascript"),
    "/assets/flow-frame.js": ("web/react-build/flow-frame.js", "text/javascript"),
    "/react-build/layout-worker.js": ("web/react-build/layout-worker.js", "text/javascript"),
    "/react-build/chart-worker.js": ("web/react-build/chart-worker.js", "text/javascript"),
    "/react-build/data-table.js": ("web/react-build/data-table.js", "text/javascript"),
    "/assets/katex.js": ("web/react-build/katex.js", "text/javascript"),
    "/pdf-page.js": ("web/pdf-page.js", "text/javascript"),
    "/assets/favorites.css": ("platform/src/main/resources/static/assets/favorites.css", "text/css"),
    "/platform-reader.js": ("web/platform-reader.js", "text/javascript"),
    "/flow-document.js": ("web/flow-document.js", "text/javascript"),
    "/flow-content.js": ("web/flow-content.js", "text/javascript"),
    "/document-layout.js": ("web/document-layout.js", "text/javascript"),
    "/text-ranges.js": ("web/text-ranges.js", "text/javascript"),
    "/reader-controls.js": ("web/reader-controls.js", "text/javascript"),
    "/reader-controls.css": ("web/reader-controls.css", "text/css"),
    "/markdown-editor.js": ("web/markdown-editor.js", "text/javascript"),
    "/reader-motion.js": ("web/reader-motion.js", "text/javascript"),
    "/reading-position.js": ("web/reading-position.js", "text/javascript"),
    "/reader-progress.js": ("web/reader-progress.js", "text/javascript"),
    "/reader-settings.js": ("web/reader-settings.js", "text/javascript"),
    "/reader.css": ("web/reader.css", "text/css"),
    "/typography.css": ("web/typography.css", "text/css"),
    "/fonts/outfit-latin.woff2": ("web/fonts/outfit-latin.woff2", "font/woff2"),
    "/vendor/pdf.min.mjs": ("web/vendor/pdf.min.mjs", "text/javascript"),
    "/vendor/pdf.worker.min.mjs": ("web/vendor/pdf.worker.min.mjs", "text/javascript"),
    "/vendor/marked.esm.js": ("web/vendor/marked.esm.js", "text/javascript"),
    "/vendor/mammoth.browser.min.js": ("web/vendor/mammoth.browser.min.js", "text/javascript"),
    "/vendor/highlight.min.js": ("web/vendor/highlight.min.js", "text/javascript"),
    "/sample.pdf": ("output/pdf/sampling.pdf", "application/pdf"),
}


def connect(path):
    db = sqlite3.connect(path)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys = ON")
    return db


def file_path(server, digest, kind):
    if not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest):
        raise ValueError("文件标识无效。")
    if kind == "pdf":
        return PDF if digest == server.sample_hash else server.files / (digest + ".pdf")
    return server.documents / f"{digest}.{kind}"


def index_paragraphs(db, parse, rows, starts, lines):
    if db.execute("SELECT 1 FROM paragraphs WHERE parse_id=? LIMIT 1", (parse,)).fetchone():
        return
    boundaries = set()
    for point in starts:
        if not isinstance(point, list) or len(point) != 2 or not all(type(n) is int for n in point):
            raise ValueError("段落位置无效。")
        boundaries.add(tuple(point))
    groups = []
    for page, item, text, length in rows:
        if not text:
            continue
        if (page, item) in boundaries or not groups:
            groups.append([])
        groups[-1].append((page, item, text, length))
    line_starts = {tuple(point) for point in lines if isinstance(point, list) and len(point) == 2
                   and all(type(n) is int for n in point)}
    for order, group in enumerate(groups, 1):
        fragments = []
        for page, item, raw, _ in group:
            if ((page, item) in line_starts and fragments and re.search(r"[a-zA-Z0-9,.!?;:]$", fragments[-1])
                    and re.match(r"[a-zA-Z0-9]", raw)):
                fragments.append(" ")
            fragments.append(raw)
        text = "".join(fragments)
        if not text.strip():
            continue
        anchor = db.execute("INSERT INTO anchors(parse_id) VALUES (?)", (parse,)).lastrowid
        db.executemany("""INSERT INTO anchor_parts
            (parse_id,anchor_id,part_no,page_no,item_no,start16,end16) VALUES (?,?,?,?,?,0,?)""",
            ((parse, anchor, i, p, n, length) for i, (p, n, _, length) in enumerate(group, 1)))
        db.execute("""INSERT INTO paragraphs(anchor_id,parse_id,reading_order,normalized_text,search_terms)
            VALUES (?,?,?,?,?)""", (anchor, parse, order, text, text))


def init_threads(db):
    if not any(row["name"] == "thread_id" for row in db.execute("PRAGMA table_info(answers)")):
        db.execute("ALTER TABLE answers ADD COLUMN thread_id INTEGER NOT NULL DEFAULT 0")
    db.executescript("""
        CREATE TABLE IF NOT EXISTS threads (
            id INTEGER PRIMARY KEY, parse_id INTEGER NOT NULL REFERENCES document_parses,
            parent_id INTEGER, fork_answer_id INTEGER
        ) STRICT;
        CREATE TABLE IF NOT EXISTS thread_titles (
            parse_id INTEGER NOT NULL REFERENCES document_parses, thread_id INTEGER NOT NULL,
            title TEXT NOT NULL, PRIMARY KEY(parse_id,thread_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS thread_topics (
            parse_id INTEGER NOT NULL REFERENCES document_parses, thread_id INTEGER NOT NULL,
            title TEXT NOT NULL, inherited_only INTEGER NOT NULL, PRIMARY KEY(parse_id,thread_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS thread_history (
            thread_id INTEGER NOT NULL REFERENCES threads ON DELETE CASCADE,
            answer_id INTEGER NOT NULL REFERENCES answers ON DELETE CASCADE,
            PRIMARY KEY(thread_id, answer_id)
        ) STRICT;
    """)


def thread_info(db, row):
    return {**dict(row), "inherited": [r[0] for r in db.execute(
        "SELECT answer_id FROM thread_history WHERE thread_id=?", (row["id"],))]}


def validate_thread(db, parse, thread):
    if type(thread) is not int or (thread != 0 and not db.execute(
            "SELECT 1 FROM threads WHERE id=? AND parse_id=?", (thread, parse)).fetchone()):
        raise ValueError("对话不属于当前文档版本。")


def create_thread(db, data, server):
    parse, parent, fork = data.get("parse_id"), data.get("parent_id"), data.get("fork_answer_id")
    document_snapshot(db, parse, data.get("sha256"))
    if (parent is None) != (fork is None) or (fork is not None and (type(fork) is not int or fork <= 0)):
        raise ValueError("分支起点无效。")
    if not db.in_transaction:
        db.execute("BEGIN IMMEDIATE")
    if parent is not None:
        validate_thread(db, parse, parent)
    thread = db.execute("INSERT INTO threads(parse_id,parent_id,fork_answer_id) VALUES (?,?,?)",
                        (parse, parent, fork)).lastrowid
    if parent is not None:
        db.execute("""INSERT INTO thread_history(thread_id,answer_id)
            SELECT ?,a.answer_id FROM answers a WHERE a.parse_id=? AND a.is_question=1 AND a.answer_id<=?
              AND (a.thread_id=? OR a.answer_id IN (SELECT answer_id FROM thread_history WHERE thread_id=?))""",
                   (thread, parse, fork, parent, parent))
        if not db.execute("SELECT 1 FROM thread_history WHERE thread_id=? AND answer_id=?", (thread, fork)).fetchone():
            raise ValueError("请选择当前对话中的回答。")
    return thread_info(db, {"id": thread, "parent_id": parent, "fork_answer_id": fork})


def thread_topic(db, data, server):
    parse, thread = data.get("parse_id"), data.get("thread_id")
    document_snapshot(db, parse, data.get("sha256"))
    validate_thread(db, parse, thread)

    def existing():
        return db.execute("""SELECT title FROM thread_titles WHERE parse_id=? AND thread_id=?
            UNION ALL SELECT title FROM thread_topics WHERE parse_id=? AND thread_id=?""",
                          (parse, thread, parse, thread)).fetchone()

    def turns():
        return db.execute("""SELECT a.answer_id,a.thread_id,substr(a.question,1,300) AS question,
            substr(a.body,1,600) AS answer,substr(coalesce(s.quoted_text,''),1,180) AS quote
            FROM answers a LEFT JOIN selections s ON s.anchor_id=a.selection_anchor_id
            WHERE a.parse_id=? AND a.is_question=1 AND (a.thread_id=? OR a.answer_id IN
                (SELECT answer_id FROM thread_history WHERE thread_id=?))
            ORDER BY a.answer_id DESC LIMIT 4""", (parse, thread, thread)).fetchall()[::-1]

    saved = existing()
    if saved:
        return {"title": saved[0]}
    basis = turns()
    trace.event("history", parse_id=parse, thread_id=thread, ids=[row["answer_id"] for row in basis])
    title = summarize_title([dict(row) for row in basis]) if basis else ""
    if not title:
        return {"title": ""}
    if not db.in_transaction:
        db.execute("BEGIN IMMEDIATE")
    validate_thread(db, parse, thread)
    saved = existing()
    if saved:
        return {"title": saved[0]}
    if basis != turns():
        return {"title": ""}
    db.execute("INSERT INTO thread_topics VALUES (?,?,?,?)", (parse, thread, title, basis[-1]["thread_id"] != thread))
    return {"title": title}


def edit_thread(db, data, server):
    parse, thread = data.get("parse_id"), data.get("thread_id")
    if not db.in_transaction:
        db.execute("BEGIN IMMEDIATE")
    document_snapshot(db, parse, data.get("sha256"))
    validate_thread(db, parse, thread)
    if data.get("action") == "rename":
        title = data.get("title")
        title = title.strip() if isinstance(title, str) else ""
        if not title or len(title.encode("utf-16-le")) > 160 or any(ord(c)<32 or 127<=ord(c)<160 for c in title):
            raise ValueError("请输入 1 到 80 个字符的对话名称。")
        db.execute("DELETE FROM thread_topics WHERE parse_id=? AND thread_id=?", (parse, thread))
        db.execute("INSERT OR REPLACE INTO thread_titles VALUES (?,?,?)", (parse,thread,title))
        return {"title":title}
    if data.get("action") != "delete":
        raise ValueError("对话操作无效。")
    latest = db.execute("""SELECT COALESCE(MAX(answer_id),0) FROM answers
        WHERE parse_id=? AND thread_id=? AND (is_question=1 OR question='解释选文')""", (parse, thread)).fetchone()[0]
    if data.get("last_answer") != latest:
        raise ValueError("对话已更新，请刷新后再删除。")
    db.execute("DELETE FROM thread_topics WHERE parse_id=? AND thread_id=?", (parse, thread))
    db.execute("DELETE FROM thread_titles WHERE parse_id=? AND thread_id=?", (parse, thread))
    db.execute("UPDATE threads SET parent_id=NULL WHERE parse_id=? AND parent_id=?", (parse, thread))
    db.execute("DELETE FROM threads WHERE parse_id=? AND id=?", (parse, thread))
    db.execute("""UPDATE answers SET thread_id=-1 WHERE parse_id=? AND thread_id=?
        AND (is_question=1 OR question='解释选文')""", (parse, thread))
    unused = """SELECT answer_id FROM answers a WHERE parse_id=? AND thread_id=-1
        AND NOT EXISTS (SELECT 1 FROM thread_history h WHERE h.answer_id=a.answer_id)"""
    db.execute("DELETE FROM citations WHERE answer_id IN (" + unused + ")", (parse,))
    db.execute("DELETE FROM answers WHERE answer_id IN (" + unused + ")", (parse,))
    return {"ok": True}


def register_parse(db, data, server):
    digest = data.get("sha256")
    parser = data.get("parser_key")
    kind = PARSER_FORMATS.get(parser) if isinstance(parser, str) else None
    if not kind:
        raise ValueError("不支持这个文档解析版本。")
    path = file_path(server, digest, kind)
    if not path.is_file():
        raise ValueError("文件或解析器版本已改变，请刷新页面。")
    name = data.get("file_name", "样本均值与方差.pdf")
    if not isinstance(name, str) or not name.strip():
        raise ValueError("文件名无效。")
    pages = data.get("pages")
    if not isinstance(pages, list) or (not pages and kind != "md"):
        raise ValueError("文档没有可读取的正文。")
    rows = []
    for page_no, items in enumerate(pages, 1):
        if not isinstance(items, list) or not all(isinstance(s, str) for s in items):
            raise ValueError("文本条目无效。")
        rows.extend((page_no, i, s, len(s.encode("utf-16-le")) // 2)
                    for i, s in enumerate(items))
    # 同一快照首次创建和重开均在写事务中处理，多标签页也共用一份结果。
    db.execute("BEGIN IMMEDIATE")
    db.execute("INSERT INTO documents(content_sha256, file_name, local_path) VALUES (?,?,?) "
               "ON CONFLICT(content_sha256) DO UPDATE SET file_name=excluded.file_name, "
               "local_path=excluded.local_path", (digest, name, str(path)))
    doc = db.execute("SELECT document_id FROM documents WHERE content_sha256=?", (digest,)).fetchone()[0]
    existing = db.execute("SELECT parse_id FROM document_parses WHERE document_id=? AND parser_key=?",
                          (doc, parser)).fetchone()
    if existing:
        parse = existing[0]
        saved = db.execute("SELECT page_no,item_no,raw_text,utf16_length FROM text_items "
                           "WHERE parse_id=? ORDER BY page_no,item_no", (parse,))
        if any(old != new for old, new in zip_longest(map(tuple, saved), rows)):
            raise ValueError("文本条目与已保存快照不一致。")
    else:
        parse = db.execute("INSERT INTO document_parses(document_id,parser_key) VALUES (?,?)",
                           (doc, parser)).lastrowid
        db.executemany("INSERT INTO text_items VALUES (?,?,?,?,?)", ((parse, *row) for row in rows))
    if isinstance(data.get("paragraph_starts"), list):
        index_paragraphs(db, parse, rows, data["paragraph_starts"], data.get("line_starts", []))
    edition = None
    head = None
    if kind == "md":
        edition = data.get("edition_id")
        if "edit_base" in data:
            file_path(server, data["edit_base"], "md")
            edition = add_revision(db, data["edit_base"], doc, edition, parser)
        else:
            edition = edition_for_document(db, doc, edition)
        head = edition_head(db, edition) if edition else None
    refs = db.execute("""SELECT a.answer_id, a.parse_id, a.thread_id, 1 AS source_no, s.quoted_text, a.selection_anchor_id,
        CASE WHEN a.is_question OR a.selection_anchor_id IS NULL THEN a.question END AS question,
        CASE WHEN a.is_question OR a.selection_anchor_id IS NULL OR a.question='解释选文'
            THEN a.body END AS explanation, a.web_sources
        FROM answers a LEFT JOIN selections s ON s.anchor_id=a.selection_anchor_id
        WHERE a.parse_id=? OR a.parse_id IN (
            SELECT p.parse_id FROM markdown_revisions v JOIN document_parses p USING (document_id)
            WHERE v.edition_id=? AND p.parser_key=?
        ) ORDER BY a.answer_id DESC""", (parse, edition, parser))
    citations = [{**dict(row), "web_sources": json.loads(row["web_sources"])} for row in refs]
    for ref in citations:
        if not ref["question"] and not ref["explanation"] and ref["selection_anchor_id"]:
            ref["parts"] = [dict(part) for part in db.execute(
                "SELECT page_no,item_no,start16,end16 FROM anchor_parts WHERE anchor_id=? ORDER BY part_no",
                (ref["selection_anchor_id"],))]
    return {"parse_id": parse, "edition_id": edition, "latest_sha256": head["content_sha256"] if head else digest,
            "thread_topics": dict(db.execute("SELECT thread_id,title FROM thread_topics WHERE parse_id=?", (parse,))),
            "thread_titles": dict(db.execute("SELECT thread_id,title FROM thread_titles WHERE parse_id=?", (parse,))),
            "threads": [thread_info(db, row) for row in db.execute("SELECT * FROM threads WHERE parse_id=? ORDER BY id", (parse,))],
            "citations": citations}


def join_parts(pieces, parser):
    if parser == PARSER:
        return "".join(text for _, text in pieces)
    result = []
    last = None
    for block, text in pieces:
        if last is not None and block != last:
            result.append("\n")
        result.append(text)
        last = block
    return "".join(result)


def document_snapshot(db, parse, digest):
    if type(parse) is not int or not isinstance(digest, str):
        raise ValueError("请先打开文档。")
    snapshot = db.execute("""SELECT parser_key FROM document_parses JOIN documents USING (document_id)
            WHERE parse_id=? AND content_sha256=?""", (parse, digest)).fetchone()
    if not snapshot or snapshot[0] not in PARSER_FORMATS:
        raise ValueError("当前文档版本无效，请重新打开。")
    return snapshot[0]


def selected_text(db, data, server):
    digest = data.get("sha256", server.sample_hash)
    parse, parts = data.get("parse_id"), data.get("parts")
    if type(parse) is not int or not isinstance(parts, list) or not parts:
        raise ValueError("请选择文档原文。")
    parser = document_snapshot(db, parse, digest)
    pieces = []
    previous = (0, -1)
    for part in parts:
        if not isinstance(part, dict):
            raise ValueError("选区格式无效。")
        page, item, start, end = (part.get(k) for k in ("page_no", "item_no", "start16", "end16"))
        if any(type(n) is not int for n in (page, item, start, end)) or (page, item) <= previous:
            raise ValueError("选区条目顺序无效。")
        previous = (page, item)
        row = db.execute("SELECT raw_text,utf16_length FROM text_items WHERE parse_id=? AND page_no=? "
                         "AND item_no=?", (parse, page, item)).fetchone()
        if not row or not 0 <= start < end <= row["utf16_length"]:
            raise ValueError("选区超出了原文范围。")
        text = row["raw_text"].encode("utf-16-le")[2*start:2*end].decode("utf-16-le")
        pieces.append((page, text))
    return parse, parts, join_parts(pieces, parser)


def store_selection(db, parse, parts, quote):
    anchor = db.execute("INSERT INTO anchors(parse_id) VALUES (?)", (parse,)).lastrowid
    db.executemany("""INSERT INTO anchor_parts(parse_id,anchor_id,part_no,page_no,item_no,start16,end16)
        VALUES (?,?,?,?,?,?,?)""", ((parse, anchor, i, p["page_no"], p["item_no"], p["start16"], p["end16"])
                                    for i, p in enumerate(parts, 1)))
    db.execute("INSERT INTO selections VALUES (?,?,?)", (anchor, parse, quote))
    return anchor


def save_citation(db, data, server):
    parse, parts, quote = selected_text(db, data, server)
    anchor = store_selection(db, parse, parts, quote)
    answer = db.execute("""INSERT INTO answers(parse_id,selection_anchor_id,question,body)
                           VALUES (?,?,'摘录原文','选中的原文 [S1]')""", (parse, anchor)).lastrowid
    db.execute("INSERT INTO citations VALUES (?,?,1,?)", (parse, answer, anchor))
    return {"answer_id": answer, "source_no": 1, "quoted_text": quote}


def context_sources(db, parse, parts, quote):
    def paragraph_order(part):
        row = db.execute("""SELECT p.reading_order FROM anchor_parts a JOIN paragraphs p USING(anchor_id)
            WHERE a.parse_id=? AND a.page_no=? AND a.item_no=? AND a.start16<? AND a.end16>?""",
            (parse, part["page_no"], part["item_no"], part["end16"], part["start16"])).fetchone()
        if not row:
            raise ValueError("未找到选区所在段落，请刷新文档后重试。")
        return row[0]

    first, last = paragraph_order(parts[0]), paragraph_order(parts[-1])
    if last - first > 12:
        raise ValueError("选区跨越的段落较多，请缩小选区后重试。")
    sources = [{"role": "选中的文字", "text": quote, "anchor": None}]
    nearby = db.execute("""SELECT anchor_id,reading_order,normalized_text FROM paragraphs
        WHERE parse_id=? AND reading_order BETWEEN ? AND ? ORDER BY reading_order""", (parse, first-12, last+12))
    before, current, after = [], [], []
    short_before, short_after = [], []
    for p in nearby:
        order = p["reading_order"]
        text = p["normalized_text"].strip()
        if not first <= order <= last and re.fullmatch(r"(?:[A-Za-z]\s*=\s*)?[+\-−\d.,%％\s×]+", text):
            continue
        # 相邻的小标题和纯数值表格行很少能单独支撑讲解，优先取附近的实质段落。
        label = len(text) < 18 and not re.search(r"[。！？.!?，,：:]", text)
        if order < first:
            role, excerpt = "前文", text[-1600:]
            group = short_before if label else before
        elif order > last:
            role, excerpt = "后文", text[:1600]
            group = short_after if label else after
        else:
            role = "选区所在段落"
            # 保留长段落中选区附近的文字。
            offset = max(0, text.find(quote[:40]) - 600)
            excerpt = text[offset:offset + max(1600, len(quote) + 800)]
            group = current
        group.append({"role": role, "text": excerpt, "anchor": p["anchor_id"]})
    return sources + current + (before or short_before)[-2:] + (after or short_after)[:2]


def explain_selection(db, data, server):
    parse, parts, quote = selected_text(db, data, server)
    if not quote.strip() or len(quote) > 4000:
        raise ValueError("请选择一句或一小段正文再解释。")
    sources = context_sources(db, parse, parts, quote)
    trace.event("materials", parse_id=parse, selection=True, sources=len(sources))
    # 模型工作期间不占用 SQLite 写锁，仅在引用通过校验后提交回答。
    body = generate_explanation(sources)
    numbers = source_numbers(body, len(sources))
    sources[0]["anchor"] = store_selection(db, parse, parts, quote)
    answer = store_answer(db, parse, "解释选文", body, sources, numbers, sources[0]["anchor"])
    return {"answer_id": answer, "quoted_text": quote, "explanation": body}


def store_answer(db, parse, question, body, sources, numbers, selection=None, *, is_question=False, web_sources=(), thread=0):
    if thread and is_question:
        db.execute("DELETE FROM thread_topics WHERE parse_id=? AND thread_id=? AND inherited_only", (parse, thread))
    answer = db.execute("""INSERT INTO answers(parse_id,selection_anchor_id,question,body,is_question,web_sources,thread_id)
        VALUES (?,?,?,?,?,?,?)""",
        (parse, selection, question, body, is_question, json.dumps(web_sources, ensure_ascii=False), thread)).lastrowid
    db.executemany("INSERT INTO citations VALUES (?,?,?,?)",
                   ((parse, answer, number, sources[number-1]["anchor"]) for number in numbers))
    return answer


def ask_document(db, data, server):
    parse, question = data.get("parse_id"), data.get("question")
    document_snapshot(db, parse, data.get("sha256"))
    if not isinstance(question, str) or not 1 <= len(question.strip()) <= 1000:
        raise ValueError("请输入 1 到 1000 个字符的问题。")
    question = question.strip()
    thread = data.get("thread_id", 0)
    validate_thread(db, parse, thread)
    learning = data.get("learning")
    learning_instruction(learning)
    ids = data.get("history", [])
    if not isinstance(ids, list) or len(ids) > RECENT_TURNS or any(type(value) is not int or value <= 0 for value in ids) or len(set(ids)) != len(ids):
        raise ValueError("对话上下文无效。")
    history = []
    for answer in ids:
        previous = db.execute("""SELECT a.question,a.body,s.quoted_text FROM answers a
            LEFT JOIN selections s ON s.anchor_id=a.selection_anchor_id
            WHERE a.answer_id=? AND a.parse_id=? AND a.is_question=1 AND (a.thread_id=?
                OR a.answer_id IN (SELECT answer_id FROM thread_history WHERE thread_id=?))""",
                              (answer, parse, thread, thread)).fetchone()
        if not previous:
            raise ValueError("前序对话不属于当前文档版本。")
        history.append({"question": previous["question"][:400], "answer": previous["body"][:700],
                        "quote": (previous["quoted_text"] or "")[:200]})
    through = data.get("history_through")
    if through is not None:
        if type(through) is not int or not ids or through != ids[-1] or through != max(ids):
            raise ValueError("对话上下文无效。")
        # A four-ID client with a pinned endpoint predates the five-turn window.
        missing = RECENT_TURNS - len(ids)
        if missing <= 1:
            earlier = db.execute("""SELECT a.answer_id,substr(a.question,1,400) AS question,
                substr(a.body,1,700) AS answer,substr(coalesce(s.quoted_text,''),1,200) AS quote
                FROM answers a LEFT JOIN selections s ON s.anchor_id=a.selection_anchor_id
                WHERE a.parse_id=? AND a.is_question=1 AND a.answer_id<? AND (a.thread_id=? OR
                    a.answer_id IN (SELECT answer_id FROM thread_history WHERE thread_id=?))
                ORDER BY a.answer_id DESC LIMIT 64""", (parse, min(ids), thread, thread)).fetchall()[::-1]
            older = [dict(row) for row in earlier]
            if missing and older:
                fifth = older.pop()
                ids = [fifth.pop("answer_id")] + ids
                history.insert(0, fifth)
            matched, _ = relevant(question, older, "")
            for i in sorted(matched, reverse=True):
                ids = [older[i].pop("answer_id")] + ids
                history.insert(0, older[i])
    selection = data.get("selection_anchor_id")
    parts = None
    quote = None
    if selection is not None:
        if type(selection) is not int or "parts" in data:
            raise ValueError("请选择有效的原文选区。")
        row = db.execute("SELECT quoted_text FROM selections WHERE parse_id=? AND anchor_id=?",
                         (parse, selection)).fetchone()
        if not row:
            raise ValueError("原选区不属于当前文档。")
        quote = row["quoted_text"]
        parts = db.execute("""SELECT page_no,item_no,start16,end16 FROM anchor_parts
            WHERE parse_id=? AND anchor_id=? ORDER BY part_no""", (parse, selection)).fetchall()
    elif "parts" in data:
        _, parts, quote = selected_text(db, data, server)

    if quote is not None and (not parts or not quote.strip() or len(quote) > 4000):
        raise ValueError("请选择一句或一小段正文再提问。")

    name = data.get("preferred_name")
    if name is not None and name != "" and not valid_name(name):
        raise ValueError("请检查学习偏好中的称呼。")
    title, count, characters = db.execute("""SELECT d.file_name, COUNT(p.anchor_id),
            COALESCE(SUM(length(p.normalized_text)),0) FROM document_parses v
            JOIN documents d USING(document_id) LEFT JOIN paragraphs p USING(parse_id)
            WHERE v.parse_id=? GROUP BY v.parse_id""", (parse,)).fetchone()
    headings = db.execute("""SELECT section_title FROM paragraphs WHERE parse_id=? AND section_title!=''
            ORDER BY reading_order LIMIT 6""", (parse,))
    document = SimpleNamespace(title=title, paragraphs=count, characters=characters,
                               sections=[row[0] for row in headings])
    request = SimpleNamespace(question=question, learning=learning, preferred_name=name, document=document,
                              selection=SimpleNamespace(quote=quote) if quote else None)
    key = api_key()
    trace.event("history", parse_id=parse, thread_id=thread, ids=ids, through=through, selection=quote is not None)
    def read_document(plan):
        use_selection = quote is not None and not plan.targets_document
        sources = context_sources(db, parse, parts, quote) if use_selection else []
        if not use_selection or plan.lookups:
            rows = db.execute("""SELECT anchor_id, reading_order, normalized_text FROM paragraphs
                WHERE parse_id=? ORDER BY reading_order""", (parse,)).fetchall()
            if not rows:
                return [], "retrieval", None, None
            query = plan.document_query or question
            if not use_selection:
                mode, sources = question_sources(rows, query, reading=plan.reading)
                if mode != "retrieval":
                    return sources, mode, None, None
            for term in plan.lookups:
                extra_mode, extra = question_sources(rows, term)
                for item in extra:
                    if not any(old["anchor"] == item["anchor"] and item["text"] in old["text"] for old in sources):
                        sources.append(item)
                if extra_mode == "full":
                    break
            if not use_selection:
                return sources, mode, None, None

        symbol = selected_symbol(quote, plan.code_target)
        if not symbol:
            return sources, "selection", None, None
        prose = document_explanations(db, parse, symbol)
        definitions, library = document_definition(db, parse, symbol)
        has_local_definition = any(source["role"] == "文档中的主要释义" for source in prose) or any(
            source["role"] == "文档中的定义或初始化" for source in definitions)
        known = public_api(symbol, library, has_local_definition)
        prose_anchors = {source["anchor"] for source in prose}
        sources = sources[:1] + prose + [source for source in sources[1:] if source["anchor"] not in prose_anchors]
        for definition in definitions:
            if not any(s["anchor"] == definition["anchor"] and definition["text"] in s["text"] for s in sources):
                sources.append(definition)
        return sources, "selection", symbol, known

    if engine.use_graph():
        result = engine.workflow().run(request, key, local_read=read_document, history=history)
        body, mode, sources = result["body"], result["context_mode"], result["sources"]
        numbers, web_sources, updates = result["numbers"], result["web_sources"], result["profile_update"]
    else:
        trace.event("engine", engine="legacy")
        plan, history, _ = prepare_answer(request, history, "", key)
        if plan.follow_up and not (history or quote or plan.recall or plan.questions or plan.web_query or plan.profile_update):
            raise ValueError("请先划选原文，或从历史问答打开想继续讨论的回答。")

        if plan.recall_only:
            body = recall_conversation(question, history, "", key, reader_profile(request, plan.profile_update))
            web_sources, mode, sources = [], "memory", []
        else:
            body, web_sources, mode, sources = answer_with_tools(request, plan, key, history, read_document)
        numbers = source_numbers(body, len(sources), allow_empty=mode in {"knowledge", "web", "memory"} or body == INSUFFICIENT_EVIDENCE)
        evidence.citations(sources, numbers, mode)
        updates = plan.profile_update
    if not db.in_transaction:
        db.execute("BEGIN IMMEDIATE")
    validate_thread(db, parse, thread)
    for previous_id in ids:
        if not db.execute("""SELECT 1 FROM answers WHERE answer_id=? AND parse_id=? AND
                (thread_id=? OR answer_id IN (SELECT answer_id FROM thread_history WHERE thread_id=?))""",
                          (previous_id,parse,thread,thread)).fetchone():
            raise ValueError("对话已更新，请刷新后重试。")
    if quote is not None and selection is None:
        selection = store_selection(db, parse, parts, quote)
    if quote is not None and sources and sources[0]["role"] == "选中的文字":
        sources[0]["anchor"] = selection
    answer = store_answer(db, parse, question, body, sources, numbers, selection, is_question=True,
                          web_sources=web_sources, thread=thread)
    return {"answer_id": answer, "thread_id": thread, "question": question, "explanation": body, "context_mode": mode,
            "selection_anchor_id": selection, "quoted_text": quote, "web_sources": web_sources,
            "profile_update": updates}


def todo_source(db, data, server):
    parse, parts, quote = selected_text(db, data, server)
    row = db.execute("SELECT parser_key FROM document_parses WHERE parse_id=?", (parse,)).fetchone()
    enriched = []
    for part in parts:
        text = db.execute("SELECT raw_text FROM text_items WHERE parse_id=? AND page_no=? AND item_no=?",
                          (parse, part["page_no"], part["item_no"])).fetchone()[0]
        enriched.append({**part, "raw_text": text})
    result = {"parse_id": parse, "content_sha256": data.get("sha256", server.sample_hash), "parser_key": row["parser_key"],
              "anchor_id": "todo", "quoted_text": quote, "parts": enriched}
    if data.get("target_parse") is not None and data["target_parse"] != parse:
        if row["parser_key"] == FORMATS["md"][1]:
            target = related_parses(db, data.get("edition_id"), parse, data["target_parse"], row["parser_key"])
            mapped = remap_parts(db, parse, data["target_parse"], enriched) if target else None
            if mapped:
                result.update(parse_id=data["target_parse"], parts=mapped, content_sha256=target["content_sha256"])
            else:
                result["historical"] = True
        else:
            result["historical"] = True
    return result


def read_citation(db, answer, source, edition=None, target_parse=None):
    row = db.execute("""SELECT c.parse_id,c.anchor_id,s.quoted_text,d.content_sha256,p.parser_key
        FROM citations c LEFT JOIN selections s USING (parse_id,anchor_id)
        JOIN document_parses p USING (parse_id) JOIN documents d USING (document_id)
        WHERE c.answer_id=? AND c.source_no=?""", (answer, source)).fetchone()
    if not row:
        raise LookupError("引用不存在。")
    parts = db.execute("""SELECT part_no,page_no,item_no,start16,end16,raw_text
        FROM anchor_parts JOIN text_items USING (parse_id,page_no,item_no)
        WHERE anchor_id=? ORDER BY part_no""", (row["anchor_id"],))
    parts = [dict(p) for p in parts]
    quote = join_parts(((p["page_no"], p["raw_text"].encode("utf-16-le")
                         [2*p["start16"]:2*p["end16"]].decode("utf-16-le")) for p in parts), row["parser_key"])
    result = {**dict(row), "quoted_text": row["quoted_text"] or quote, "parts": parts}
    if row["parser_key"] == FORMATS["md"][1] and target_parse != row["parse_id"]:
        target = related_parses(db, edition, row["parse_id"], target_parse, FORMATS["md"][1])
        if target:
            mapped = remap_parts(db, row["parse_id"], target_parse, parts)
            if mapped:
                result.update(parse_id=target_parse, parts=mapped, content_sha256=target["content_sha256"])
            else:
                result["historical"] = True
    return result


def delete_record(db, data, server):
    answer, parse = data.get("answer_id"), data.get("parse_id")
    if type(answer) is not int or answer <= 0 or type(parse) is not int or parse <= 0:
        raise ValueError("阅读记录无效。")
    row = db.execute("SELECT answer_id FROM answers WHERE answer_id=? AND parse_id=?", (answer, parse)).fetchone()
    if not row:
        raise ValueError("阅读记录不存在。")
    db.execute("""DELETE FROM thread_topics WHERE parse_id=? AND (
        thread_id=(SELECT thread_id FROM answers WHERE answer_id=? AND is_question=1)
        OR thread_id IN (SELECT thread_id FROM thread_history WHERE answer_id=?))""", (parse, answer, answer))
    db.execute("DELETE FROM citations WHERE answer_id=?", (answer,))
    db.execute("DELETE FROM answers WHERE answer_id=?", (answer,))
    return {"ok": True}


class ReaderHTTPServer(ThreadingHTTPServer):
    # Browsers fetch the reader's module graph in parallel, including on reload.
    request_queue_size = 32


class Handler(BaseHTTPRequestHandler):
    def send_body(self, status, mime, body):
        self.send_response(status)
        if getattr(self, "ai_trace", None):
            self.send_header("X-Trace-Id", self.ai_trace)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        if urlsplit(self.path).path in ("/react-build/layout-worker.js", "/react-build/chart-worker.js"):
            self.send_header("Content-Security-Policy", "default-src 'none'; script-src 'wasm-unsafe-eval'")
        self.end_headers()
        self.wfile.write(body)

    def reply(self, data, status=200):
        if getattr(self, "ai_trace", None):
            trace.local_response(status, data)
        self.send_body(status, "application/json", json.dumps(data, ensure_ascii=False).encode())

    def do_GET(self):
        url = urlsplit(self.path)
        path = url.path
        if path.startswith("/api/files/"):
            digest = path.removeprefix("/api/files/")
            if re.fullmatch(r"[0-9a-f]{64}", digest):
                with closing(connect(self.server.database)) as db:
                    doc = db.execute("SELECT file_name, local_path FROM documents WHERE content_sha256=?",
                                     (digest,)).fetchone()
                kind = Path(doc["local_path"]).suffix[1:] if doc else None
                file = file_path(self.server, digest, kind) if kind in FORMATS else None
                if file and file.is_file():
                    with file.open("rb") as stream:
                        self.send_response(200)
                        self.send_header("Content-Type", FORMATS[kind][0])
                        self.send_header("X-Content-Type-Options", "nosniff")
                        self.send_header("Content-Length", str(file.stat().st_size))
                        self.send_header("X-File-Name", quote(doc["file_name"], safe=""))
                        self.end_headers()
                        shutil.copyfileobj(stream, self.wfile)
                    return
            self.reply({"error": "找不到本地文档，请重新拖入原文件。"}, 404)
            return
        if path.startswith("/pdfjs-assets/"):
            member = path.removeprefix("/pdfjs-assets/")
            with ZipFile(ROOT / "web/vendor/resources.zip") as resources:
                try:
                    body = resources.read(member)
                except KeyError:
                    self.reply({"error": "资源不存在。"}, 404)
                    return
            mime = {".wasm": "application/wasm", ".js": "text/javascript"}
            self.send_body(200, mime.get(Path(member).suffix, "application/octet-stream"), body)
            return
        if path in STATIC:
            name, mime = STATIC[path]
            self.send_body(200, mime, (ROOT / name).read_bytes())
            return
        route = path.strip("/").split("/")
        if len(route) == 4 and route[:2] == ["api", "citations"] and all(v.isdecimal() and len(v)<19 for v in route[2:]):
            with closing(connect(self.server.database)) as db:
                try:
                    query = parse_qs(url.query)
                    edition = int(query["edition"][0]) if "edition" in query else None
                    parse = int(query["parse"][0]) if "parse" in query else None
                    self.reply(read_citation(db, int(route[2]), int(route[3]), edition, parse))
                except (ValueError, OverflowError):
                    self.reply({"error": "引用版本标识无效。"}, 400)
                except LookupError as err:
                    self.reply({"error": str(err)}, 404)
            return
        self.reply({"error": "路径不存在。"}, 404)

    def do_PUT(self):
        route = re.fullmatch(r"/api/files/([0-9a-f]{64})", self.path)
        mime = self.headers.get_content_type()
        kind = next((kind for kind, (content_type, _) in FORMATS.items() if content_type == mime), None)
        if not route or not kind:
            self.reply({"error": "请选择 PDF、Markdown 或 Word (.docx) 文件。"}, 400)
            return
        target = file_path(self.server, route[1], kind)
        temp = None
        try:
            remaining = int(self.headers.get("Content-Length", "0"))
            if remaining < 0 or (remaining == 0 and kind != "md"):
                raise ValueError("文件为空。")
            target.parent.mkdir(parents=True, exist_ok=True)
            checksum = hashlib.sha256()
            with NamedTemporaryFile(dir=target.parent, delete=False) as out:
                temp = Path(out.name)
                while remaining:
                    block = self.rfile.read(min(remaining, 256 * 1024))
                    if not block:
                        raise ValueError("文件传输不完整。")
                    out.write(block)
                    checksum.update(block)
                    remaining -= len(block)
            if checksum.hexdigest() != route[1]:
                raise ValueError("文件校验失败，请重新拖入。")
            if target != PDF:
                temp.replace(target)
            self.reply({"sha256": route[1]})
        except (OSError, ValueError) as err:
            self.reply({"error": str(err)}, 400)
        finally:
            if temp:
                temp.unlink(missing_ok=True)

    def do_POST(self):
        operations = {"/api/ask": "ask", "/api/explain": "explain", "/api/thread-title": "title"}
        if self.path not in operations:
            return self.handle_post()
        with trace.request("local", operations[self.path], folder=self.server.database.parent / "ai-traces") as trace_id:
            self.ai_trace = trace_id
            try:
                return self.handle_post()
            finally:
                self.ai_trace = None

    def handle_post(self):
        routes = {"/api/thread-title": thread_topic, "/api/threads": create_thread, "/api/edit-thread": edit_thread, "/api/delete-record": delete_record, "/api/parse": register_parse, "/api/citations": save_citation,
                  "/api/explain": explain_selection, "/api/ask": ask_document, "/api/todo-source": todo_source}
        if self.path not in routes:
            self.reply({"error": "路径不存在。"}, 404)
            return
        if self.headers.get_content_type() != "application/json":
            self.reply({"error": "请求格式应为 JSON。"}, 415)
            return
        try:
            size = int(self.headers.get("Content-Length", 0))
            if size <= 0:
                raise ValueError("请求大小无效。")
            data = json.loads(self.rfile.read(size))
            if not isinstance(data, dict):
                raise ValueError("请求格式无效。")
            with closing(connect(self.server.database)) as db, db:
                result = routes[self.path](db, data, self.server)
            self.reply(result)
        except (ValueError, OverflowError, sqlite3.IntegrityError) as err:
            self.reply({"error": str(err)}, 400)
        except ModelError as err:
            self.reply({"error": str(err)}, 503)


if __name__ == "__main__":
    # Share the managed environment when the standalone interpreter lacks the AI dependencies.
    import os
    import sys
    from importlib.util import find_spec
    managed = ROOT / ".platform/agent-venv"
    python = managed / "bin/python"
    if (engine.use_graph() and python.is_file() and managed != Path(sys.prefix).resolve()
            and any(find_spec(name) is None for name in ("langgraph", "langchain", "langchain_deepseek"))):
        os.execv(python, [str(python), str(Path(__file__).resolve()), *sys.argv[1:]])

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--db", type=Path, default=ROOT / ".reader/reader.sqlite3")
    args = parser.parse_args()
    subprocess.run(["node", str(ROOT / "frontend/build.mjs")], check=True)
    args.db.parent.mkdir(parents=True, exist_ok=True)
    with closing(connect(args.db)) as db:
        if not db.execute("SELECT 1 FROM sqlite_schema WHERE name='documents'").fetchone():
            db.executescript((ROOT / "schema.sql").read_text())
        else:
            with db:
                db.execute("BEGIN IMMEDIATE")
                columns = {column["name"] for column in db.execute("PRAGMA table_info(answers)")}
                if "is_question" not in columns:
                    db.execute("""ALTER TABLE answers ADD COLUMN is_question INTEGER NOT NULL DEFAULT 0
                                  CHECK (is_question IN (0, 1))""")
                if "web_sources" not in columns:
                    db.execute("ALTER TABLE answers ADD COLUMN web_sources TEXT NOT NULL DEFAULT '[]'")
        db.execute(MARKDOWN_SCHEMA)
        init_threads(db)
    with ReaderHTTPServer(("127.0.0.1", args.port), Handler) as http:
        http.database = args.db
        http.sample_hash = hashlib.sha256(PDF.read_bytes()).hexdigest()
        http.files = args.db.resolve().parent / "pdfs"
        http.documents = args.db.resolve().parent / "documents"
        print(f"http://127.0.0.1:{http.server_port}  ·  {args.db}", flush=True)
        http.serve_forever()
