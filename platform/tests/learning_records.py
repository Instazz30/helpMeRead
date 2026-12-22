"""Exercise scoped learning searches with disposable accounts and no model calls."""
from urllib.parse import urlencode
from uuid import uuid4

from integration import sample_password, Client
from reading_progress import save_markdown, snapshot


def run():
    password = sample_password()
    clients = []
    try:
        for _ in range(2):
            client = Client()
            email = f"records-{uuid4()}@example.invalid"
            client.register({"email": email, "password": password, "displayName": "资料回顾"})
            client.login(email, password)
            clients.append(client)
        owner, other = clients
        doc = owner.upload("海岸.md", "# 😀海岸风速\n\n潮汐观察".encode())["id"]
        blank = owner.upload("无记录.md", b"# Empty")["id"]
        original = snapshot(owner, doc)
        reader = f"/documents/{doc}/reader"
        def notes(**query):
            return owner.request("GET", "/learning/notes?" + urlencode(query))

        assert not notes()
        part = dict(page_no=1, item_no=0, start16=2, end16=4)
        marks = [dict(part, color="yellow", stroke="one"),
                 dict(part, start16=4, end16=6, color="yellow", stroke="one")]
        payload = dict(parse_id=original["parse_id"], revision=0, marks=marks,
                       notes=[dict(id="one", text="比较两地的气温", parts=[part])])
        owner.request("POST", reader + "/highlights", payload)
        assert notes()[0]["total"] == 2
        assert notes(q="岸风")[0]["matched"] == 1
        assert notes(q="气温", documentId=doc)[0]["quote"] == "海岸"
        assert not notes(q="气温", documentId=blank)
        current = save_markdown(owner, doc, original["version_id"], "# 近海洋流记录")
        owner.request("POST", reader + "/highlights", dict(parse_id=current["parse_id"], revision=0,
                      marks=[], notes=[dict(id="two", text="补充观测日期", parts=[part])]))
        assert len(notes()) == 1 and notes()[0]["total"] == 3
        old = notes(documentId=doc, q="风速")
        assert len(old) == 1 and old[0]["historical"] and old[0]["versionId"] == original["version_id"]
        assert old[0]["mark"] == "1:0:2:4" and old[0]["documentId"] == doc
        assert not notes(documentId=doc, q="不存在")
        assert not notes(offset=1) and len(notes(documentId=doc, offset=1)) == 2
        assert not other.request("GET", f"/learning/notes?documentId={doc}")
        assert not other.request("GET", "/learning/notes")
        owner.request("GET", "/learning/notes?offset=-1", status=400)
        print("通过连续高光合并、注释和原文检索、跨版本计数、文档范围、分页与账号隔离。")
    finally:
        for client in clients:
            client.request("DELETE", "/me", {"password": password})


if __name__ == "__main__":
    run()
