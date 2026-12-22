"""Real MySQL checks for library progress summaries and private recent-reading activity."""
import time
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

from integration import sample_password, Client
from reading_progress import snapshot, save_markdown


def run():
    owner, other = Client(), Client()
    password = sample_password()
    email = f"library-reading-{uuid4()}@example.invalid"
    created = []
    try:
        for client, address in [(owner, email), (other, f"library-other-{uuid4()}@example.invalid")]:
            client.register({"email": address, "password": password, "displayName": "资料库进度验证"})
            client.login(address, password)
            created.append(client)
        folder = owner.request("POST", "/folders", {"name": "学习资料"}, status=201)["id"]
        text = "# 学习笔记\n\n第一段原文。\n\n第二段原文。\n\n第三段原文。\n"
        note = owner.upload("学习笔记.md", text.encode(), folder)["id"]
        short = owner.upload("短文.md", b"# short\n\nA short document.")["id"]
        unread = owner.upload("未阅读.md", b"# unread")["id"]
        parsed = snapshot(owner, note)
        short_parse = snapshot(owner, short)
        root = f"/documents/{note}/reader/progress"
        visit = root + "/visit"

        def rows(client=owner, query=""):
            return client.request("GET", "/documents" + query)

        assert all(row["lastReadAt"] is None and row["readingPercent"] is None for row in rows())
        assert rows(query="?view=recent") == []
        owner.request("GET", "/documents?view=invalid", status=400)
        owner.request("GET", "/documents?view=recent&offset=-1", status=400)
        owner.request("POST", visit, {"parseId": parsed["parse_id"]}, status=403, protect=False)
        other.request("POST", visit, {"parseId": parsed["parse_id"]}, status=404)
        owner.request("POST", visit, {"parseId": short_parse["parse_id"]}, status=404)
        owner.request("POST", visit, {"parseId": 0}, status=400)
        owner.request("POST", visit, {"parseId": parsed["parse_id"]})
        opened = rows(query="?view=recent")[0]
        assert opened["id"] == note and opened["lastReadAt"] and opened["readingPercent"] is None
        assert abs((datetime.now(timezone.utc) - datetime.fromisoformat(opened["lastReadAt"].replace("Z", "+00:00"))).total_seconds()) < 5, "阅读时间必须是当前真实时刻，不能重复转换时区"
        assert owner.request("GET", root)["revision"] == 0, "打开短文或恢复位置不能写入顶部"

        point = {"parse_id": parsed["parse_id"], "page_no": len(parsed["pages"]) - 1, "item_no": 0,
                 "offset16": 0, "page_fraction": 0.5, "viewport_ratio": 0.05}
        message = {"position": point, "revision": 0, "clientId": str(uuid4()), "sequence": 1}
        saved = owner.request("POST", root, message)
        summary = rows(query="?view=recent")[0]
        expected = round(100 * (point["page_no"] - 0.5) / len(parsed["pages"]))
        assert abs(summary["readingPercent"] - expected) <= 1
        assert summary["readingVersionId"] == parsed["version_id"]
        owner.request("POST", root, message)
        assert rows(query="?view=recent")[0]["lastReadAt"] == summary["lastReadAt"], "重复补存不能改变上次阅读时间"
        time.sleep(0.02)
        owner.request("POST", f"/documents/{short}/reader/progress/visit", {"parseId": short_parse["parse_id"]})
        recent = rows(query="?view=recent")
        assert [row["id"] for row in recent] == [short, note], "最近阅读要按阅读时间而非上传时间排序"
        assert [row["id"] for row in rows(query="?view=recent&offset=1")] == [note]
        assert [row["id"] for row in rows(query=f"?view=recent&folderId={folder}")] == [note]
        assert [row["id"] for row in rows(query="?view=recent&q=%E7%AC%94%E8%AE%B0")] == [note]
        assert next(row for row in rows() if row["id"] == unread)["lastReadAt"] is None
        device = Client(); device.login(email, password)
        assert rows(device, "?view=recent") == recent, "同账号设备必须读到同一份进度和阅读时间"
        assert device.request("GET", root)["position"] == saved["position"]
        time.sleep(0.02)
        device.request("POST", visit, {"parseId": parsed["parse_id"]})
        assert rows()[0]["id"] == unread, "全部文档继续按上传时间排序"
        assert rows(query="?view=recent")[0]["id"] == note
        assert owner.request("GET", root)["revision"] == saved["revision"], "访问记录与原文坐标独立"

        foreign = other.upload("同内容.md", text.encode())["id"]
        snapshot(other, foreign)
        assert rows(other, "?view=recent") == []
        assert rows(other)[0]["readingPercent"] is None
        assert rows(other, f"?view=recent&folderId={folder}") == []
        assert len(rows()) == 3
        latest = save_markdown(owner, note, parsed["version_id"], "新增说明。\n\n" + text)
        changed = next(row for row in rows() if row["id"] == note)
        assert changed["readingVersionId"] != changed["currentVersionId"]
        before = changed["lastReadAt"]
        owner.request("POST", visit, {"parseId": parsed["parse_id"]}, status=409)
        assert next(row for row in rows() if row["id"] == note)["lastReadAt"] == before
        owner.request("POST", visit, {"parseId": latest["parse_id"]})
        assert owner.request("GET", root)["revision"] == saved["revision"]
        pdf = owner.upload("进度.pdf", (Path(__file__).resolve().parents[2] / "tests/fixtures/field-notes.pdf").read_bytes())["id"]
        pdf_parse = snapshot(owner, pdf)
        pdf_point = {**point, "parse_id": pdf_parse["parse_id"], "page_no": 2, "item_no": None, "offset16": None, "page_fraction": 0.4}
        owner.request("POST", f"/documents/{pdf}/reader/progress", {**message, "position": pdf_point})
        assert rows(query="?view=recent")[0]["readingPercent"] == round(140 / len(pdf_parse["pages"]))
        doc = owner.request("GET", f"/documents/{pdf}")
        owner.request("DELETE", f"/documents/{pdf}?revision={doc['revision']}")
        assert pdf not in [row["id"] for row in rows(query="?view=recent")]
        print("通过未阅读/已打开区分、账号进度汇总、PDF 百分比、访问不覆盖原文位置及历史版本隔离。")
        print("通过最近阅读排序、分页、搜索和文件夹过滤、独立设备共享、跨账号隔离及删除级联。")
    finally:
        for client in reversed(created):
            client.request("DELETE", "/me", {"password": password})


if __name__ == "__main__":
    run()
