"""Verify the independent home entry and its real MySQL data contracts."""
import time
from uuid import uuid4

from integration import sample_password, Client
from reading_progress import save_markdown, snapshot

BASE = "http://127.0.0.1:8080"
RECENT = "/documents?view=recent&offset=0"


def metadata(client, doc_id):
    for _ in range(80):
        row = next(row for row in client.request("GET", RECENT) if row["id"] == doc_id)
        if not row["homeInfoPending"] and row["parseState"] == "ready":
            return row
        time.sleep(0.15)
    raise AssertionError("首页摘要未完成")


def run():
    owner, other = Client(), Client()
    password = sample_password()
    accounts = []
    assert owner.opener.open(BASE + "/home-preview.html").status == 200
    assert owner.opener.open(BASE + "/library.html").url.endswith("/?returnTo=%2Flibrary.html")
    try:
        for client in (owner, other):
            email = f"home-{uuid4()}@example.invalid"
            client.register({
                "email": email, "password": password, "displayName": "首页验收者",
            })
            client.login(email, password)
            accounts.append(client)
        for path in ("/", "/home-preview.html", "/assets/home.js", "/assets/home.css"):
            with owner.opener.open(BASE + path) as response:
                assert response.status == 200
        unread = owner.upload("unread.md", b"# Unread\n\nThere is no reading event.")
        doc = owner.upload("潮汐笔记.md", "# 潮汐笔记\n\n潮位在黎明前达到最高点。海水随后逐步退去。".encode())
        original = snapshot(owner, doc["id"])
        assert owner.request("GET", RECENT) == []
        with owner.opener.open(BASE + "/read/" + doc["id"]) as response:
            assert response.status == 200
        visit = f"/documents/{doc['id']}/reader/progress/visit"
        owner.request("POST", visit, {"parseId": original["parse_id"]})
        info = metadata(owner, doc["id"])
        assert info["uploaderName"] == "首页验收者"
        assert info["articleCategory"] == "笔记"
        assert "潮位在黎明前" in info["summary"]
        assert unread["id"] not in [row["id"] for row in owner.request("GET", RECENT)]
        assert other.request("GET", RECENT) == []
        updated = save_markdown(owner, doc["id"], info["currentVersionId"], "新版的观测只记录海面温度。")
        assert updated["parse_id"] != original["parse_id"]
        assert "黎明" not in (owner.request("GET", RECENT)[0]["summary"] or "")
        assert metadata(owner, doc["id"])["summary"] == "新版的观测只记录海面温度。"
        empty = owner.upload("empty.md", b"")
        empty_parse = snapshot(owner, empty["id"])
        owner.request("POST", f"/documents/{empty['id']}/reader/progress/visit", {"parseId": empty_parse["parse_id"]})
        assert metadata(owner, empty["id"])["summary"] is None

        folder = owner.request("POST", "/folders", {"name": "潮汐"}, status=201)
        assert folder["starred"] is False
        url = f"/folders/{folder['id']}"
        owner.request("PUT", url + "/star", {"starred": True}, status=403, protect=False)
        for invalid in ({}, {"starred": None}):
            owner.request("PUT", url + "/star", invalid, status=400)
        other.request("PUT", url + "/star", {"starred": True}, status=404)
        owner.request("PUT", "/folders/uncategorized/star", {"starred": True}, status=404)
        for _ in range(2):
            assert owner.request("PUT", url + "/star", {"starred": True})["starred"] is True
        assert owner.request("PATCH", url, {"name": "海岸"})["starred"] is True
        assert owner.request("GET", "/folders") == [{**folder, "name": "海岸", "starred": True}]
        other_folder = owner.request("POST", "/folders", {"name": "风向"}, status=201)
        other_pin = f"/folders/{other_folder['id']}/star"
        owner.request("PUT", other_pin, {"starred": True})
        owner.request("PUT", url + "/star", {"starred": True})
        assert [item["id"] for item in owner.request("GET", "/folders")] == [other_folder["id"], folder["id"]]
        assert other.request("GET", "/folders") == []
        assert owner.request("PUT", url + "/star", {"starred": False})["starred"] is False
        owner.request("PUT", url + "/star", {"starred": True})
        assert [item["id"] for item in owner.request("GET", "/folders")] == [folder["id"], other_folder["id"]]
        # Fill the three preview slots with recent reads first and unread documents after them.
        new_unread = owner.upload("new-unread.md", b"# New unread")
        for item in (doc, empty, unread, new_unread):
            owner.request("PUT", url + "/documents", {"documentIds": [item["id"]]})
        owner.request("PUT", url + "/documents", {"documentIds": [doc["id"], doc["id"]]})
        other_path = f"/folders/{other_folder['id']}/documents"
        owner.request("PUT", other_path, {"documentIds": [doc["id"], str(uuid4())]}, status=404)
        assert owner.request("GET", "/documents?folderId=" + other_folder["id"]) == []
        owner.request("PUT", other_path, {"documentIds": []}, status=400)
        owner.request("PUT", other_path, {"documentIds": [doc["id"]]}, status=403, protect=False)
        assert owner.request("GET", "/documents?view=favorites") == []
        preview, = owner.request("GET", "/folders/previews")
        assert preview["folderId"] == folder["id"] and preview["total"] == 4
        assert [item["id"] for item in preview["recent"]] == [empty["id"], doc["id"], new_unread["id"]]
        assert other.request("GET", "/folders/previews") == []
        print("首页独立入口、上传摘要、空文档、新版本、置顶顺序与幂等、CSRF 和账号隔离通过")
    finally:
        for client in accounts:
            client.request("DELETE", "/me", {"password": password})


if __name__ == "__main__":
    run()
