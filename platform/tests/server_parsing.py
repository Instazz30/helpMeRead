"""Verify upload-triggered canonical parsing, leases, indexing, and old anchors."""

import argparse
import json
from pathlib import Path
import secrets
import shutil
import subprocess
import time

from integration import sample_password, Client, PROJECT


def mysql(sql):
    result = subprocess.run([shutil.which("mysql"), f"--defaults-file={PROJECT.parent / '.platform/mysql-admin.cnf'}",
                             "-N", "reader_platform"], input=sql, capture_output=True, text=True, check=True)
    return result.stdout.strip()


def wait_snapshot(client, document, *, failed=False):
    for _ in range(150):
        result = client.request("GET", f"/documents/{document}/reader/snapshot", status=(200, 202, 422))
        if result["state"] in ("ready", "failed"):
            assert result["state"] == ("failed" if failed else "ready"), result
            return result
        time.sleep(0.5)
    raise AssertionError("Canonical parse did not finish")


def run(restart):
    owner, other = Client(), Client()
    password = sample_password()
    prefix = secrets.token_hex(8)
    for client, suffix in [(owner, "owner"), (other, "other")]:
        email = f"parse-{prefix}-{suffix}@example.invalid"
        client.register({"email": email, "password": password, "displayName": "解析测试"})
        client.login(email, password)
    try:
        markdown = "# 服务端解析\n\n开始😀精确引用，monitor 用于进度上报。\n\n| 项目 | 状态 |\n| --- | --- |\n| 解析 | 完成 |\n"
        doc = owner.upload("canonical.md", markdown.encode())
        snapshot = wait_snapshot(owner, doc["id"])
        parse = snapshot["parse_id"]
        version = snapshot["version_id"]
        assert snapshot["parser_key"] == "marked-17.0.5/server-v1"
        assert snapshot["render_data"]["flow"]["blocks"]
        assert mysql(f"SELECT COUNT(*) FROM reader_parses WHERE version_id={version} AND origin='server' AND render_data IS NOT NULL;") == "1"
        assert int(mysql(f"SELECT COUNT(*) FROM reader_paragraphs WHERE parse_id={parse} AND MATCH(body) AGAINST ('monitor' IN NATURAL LANGUAGE MODE);")) > 0
        page_index, item_index, text = next((p, i, text) for p, page in enumerate(snapshot["pages"], 1) for i, text in enumerate(page) if "开始😀" in text)
        part = {"page_no": page_index, "item_no": item_index, "start16": 0, "end16": len(text.encode("utf-16-le")) // 2}
        selection = {"parse_id": parse, "sha256": doc["sha256"], "parts": [part]}
        ref = owner.request("POST", f"/documents/{doc['id']}/reader/citations", selection)
        location = owner.request("GET", f"/documents/{doc['id']}/reader/citations/{ref['answer_id']}/1")
        assert location["quoted_text"] == text
        split = len(text[:text.index("😀")].encode("utf-16-le")) // 2 + 1
        owner.request("POST", f"/documents/{doc['id']}/reader/citations", {**selection, "parts": [{**part, "start16": split, "end16": split + 1}]}, status=400)
        other.request("GET", f"/documents/{doc['id']}/reader/snapshot", status=404)
        other.request("POST", f"/documents/{doc['id']}/reader/parse-retry?version={version}", status=404)
        owner.request("POST", f"/documents/{doc['id']}/reader/parse", {"pages": [["假正文"]]}, status=404)

        # Simulate an existing browser-era parse with the same immutable text.
        legacy = int(mysql(f"""INSERT INTO reader_parses(version_id,parser_key,fingerprint,pages)
SELECT version_id,'marked-17.0.5/blocks-v1',fingerprint,pages FROM reader_parses WHERE id={parse};
SELECT LAST_INSERT_ID();"""))
        mysql(f"""INSERT INTO reader_paragraphs(parse_id,reading_order,body,parts)
SELECT {legacy},reading_order,body,parts FROM reader_paragraphs WHERE parse_id={parse};
UPDATE reader_parses old JOIN reader_parses canonical ON canonical.id={parse}
SET old.render_data=canonical.render_data WHERE old.id={legacy};""")
        old_ref = owner.request("POST", f"/documents/{doc['id']}/reader/citations", {**selection, "parse_id": legacy})
        # Clear the render artifact and expire a lease, as if the process crashed.
        mysql(f"""START TRANSACTION;
UPDATE reader_parses SET render_data=NULL WHERE id={legacy};
UPDATE document_versions SET ready_parse_id=NULL WHERE id={version};
UPDATE parse_jobs SET state='running',attempts=1,lease_token='expired-worker',lease_until=DATE_SUB(CURRENT_TIMESTAMP(6),INTERVAL 1 SECOND) WHERE version_id={version};
COMMIT;""")
        if restart:
            for command in ("stop", "start"):
                subprocess.run(["python3", str(PROJECT / "dev.py"), command], check=True, stdout=subprocess.DEVNULL)
        restored = wait_snapshot(owner, doc["id"])
        assert restored["parse_id"] == parse
        assert mysql(f"SELECT COUNT(*) FROM reader_parses WHERE version_id={version} AND origin='server';") == "1"
        compatible = owner.request("GET", f"/documents/{doc['id']}/reader/snapshot?version={version}&parse={legacy}")
        assert compatible["pages"] == snapshot["pages"]
        old_location = owner.request("GET", f"/documents/{doc['id']}/reader/citations/{old_ref['answer_id']}/1?parse={parse}")
        assert old_location["parse_id"] == parse
        assert old_location["quoted_text"] == text
        continued = owner.request("POST", f"/documents/{doc['id']}/reader/citations", {
            "parse_id": parse, "sha256": doc["sha256"], "selection_anchor_id": old_ref["answer_id"],
        })
        assert continued["quoted_text"] == text and continued["parse_id"] == parse
        print("通过上传后自动解析、MySQL ngram 索引、UTF-16 边界、租约恢复、幂等发布和历史引用兼容。")

        owner.request("PATCH", f"/documents/{doc['id']}", {"name": "无扩展名的笔记", "folderId": None, "revision": 1})
        boundary = secrets.token_hex(16)
        edited = ("新增说明。\n\n" + markdown).encode()
        form = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="notes"\r\nContent-Type: text/markdown\r\n\r\n'.encode()
                + edited + f'\r\n--{boundary}\r\nContent-Disposition: form-data; name="baseVersion"\r\n\r\n{version}\r\n--{boundary}--\r\n'.encode())
        owner.request("POST", f"/documents/{doc['id']}/reader/save", form, content_type=f"multipart/form-data; boundary={boundary}")
        newer = wait_snapshot(owner, doc["id"])
        assert newer["version_id"] != version
        moved = owner.request("GET", f"/documents/{doc['id']}/reader/citations/{old_ref['answer_id']}/1?parse={newer['parse_id']}")
        assert moved["quoted_text"] == text and not moved["historical"]

        broken = owner.upload("broken.pdf", b"%PDF-1.7\ninvalid")
        failed = wait_snapshot(owner, broken["id"], failed=True)
        assert failed["error"]
        owner.request("POST", f"/documents/{broken['id']}/reader/parse-retry?version={failed['version_id']}")
        wait_snapshot(owner, broken["id"], failed=True)
        assert mysql(f"SELECT COUNT(*) FROM reader_parses WHERE version_id={failed['version_id']};") == "0"
        empty = owner.upload("empty.md", b"")
        assert wait_snapshot(owner, empty["id"])["pages"] == []
        print("通过解析失败展示与重试、失败产物隔离、空 Markdown 和账号权限校验。")
    finally:
        for client in (owner, other):
            client.request("DELETE", "/me", {"password": password})


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--restart", action="store_true")
    run(parser.parse_args().restart)
