"""Real MySQL coverage for chapter indexing, literal full-text hits, UTF-16 ranges and ownership."""
import json
import os
from pathlib import Path
import re
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from uuid import uuid4

from integration import sample_password, BASE, Client
from reading_progress import snapshot, save_markdown


def monitor_document():
    filler = "\n\n".join(f"第 {i} 条学习记录。" + "阅读工具应保留资料版本及段落位置。" * 10 for i in range(160))
    return ("# Agent 工具实践\n\n前缀😀这里使用 **monitor** 作为通知对象。\n\nAI is a reading helper.\n\n## 1 基础知识\n\n" + filler
            + "\n\n## 5 进度上报\n\n### 5.1 为什么工具里要调用 monitor\n\n"
            + "第 9 章已经写过 monitor.py。它的作用是把工具调用、子智能体调用和任务结果推给前端。\n\n"
            + "本文保留的星河参数是 731。\n\n## 6 更多记录\n\n" + filler
            + '\n\n## 10 调用示例\n\n```python\nmonitor.report_tool(tool_name="网络搜索工具", args={"query": query})\n```\n')


def run(ai=False):
    owner, other = Client(timeout=240), Client()
    password = sample_password()
    created = []
    try:
        for client, address in [(owner, f"search-{uuid4()}@example.invalid"), (other, f"private-{uuid4()}@example.invalid")]:
            client.register({"email": address, "password": password, "displayName": "全文搜索验证"})
            client.login(address, password); created.append(client)
        text = monitor_document()
        folder = owner.request("POST", "/folders", {"name": "技术资料"}, status=201)["id"]
        document = owner.upload("工具实践.md", text.encode(), folder)["id"]
        parsed = snapshot(owner, document); parse = parsed["parse_id"]
        root = f"/documents/{document}/reader"
        sections = owner.request("GET", root + f"/sections?parse={parse}")["sections"]
        section = next(s for s in sections if s["title"].startswith("5.1"))
        assert section["level"] == 3 and section["start_order"] <= section["end_order"] and section["parent_id"]
        assert owner.request("GET", root + f"/sections?parse={parse}&limit=1&offset=1")["sections"] == sections[1:2]
        owner.request("GET", root + f"/sections?parse={parse}&limit=1000", status=400)
        def search(query, client=owner, **options):
            return client.request("GET", "/documents?" + urlencode({"q": query, **options}))
        found = search("子智能体调用和任务结果")
        assert [row["id"] for row in found] == [document]
        hits = found[0]["bodyHits"]
        assert hits and hits[0]["section_title"].startswith("5.1") and "子智能体调用和任务结果" in hits[0]["snippet"]
        assert hits[0]["parse_id"] == parse and hits[0]["version_id"] == parsed["version_id"]
        def source(hit, query, client=owner, target=None):
            return client.request("GET", root + "/search-hit?" + urlencode({"parse": hit["parse_id"], "paragraph": hit["paragraph_id"], "q": query, **({"targetParse": target} if target else {})}))
        precise = source(hits[0], "子智能体调用和任务结果")
        assert precise["quoted_text"] == "子智能体调用和任务结果" and not precise["historical"]
        assert all(p["start16"] >= 0 and p["end16"] > p["start16"] for p in precise["parts"])
        inline = search("使用 monitor")[0]["bodyHits"][0]
        cross_node = source(inline, "使用 monitor")
        assert cross_node["quoted_text"] == "使用 monitor" and len(cross_node["parts"]) == 2
        assert cross_node["parts"][0]["start16"] == 6, "😀之前的UTF-16偏移必须精确保留"
        assert search("MONITOR")[0]["bodyHits"], "英文检索应忽略大小写，原文仍保留实际大小写"
        assert search("AI")[0]["bodyHits"] and search("is")[0]["bodyHits"], "短词或全文索引停用词必须支持原文字面匹配"
        assert search("工具实践")[0]["nameMatched"]
        assert search("子智能体", folderId=folder)[0]["id"] == document
        assert search("子智能体", view="recent") == []
        owner.request("POST", root + "/progress/visit", {"parseId": parse})
        assert search("子智能体", view="recent")[0]["id"] == document
        assert search("不存在的关键词") == []
        private = other.upload("工具实践.md", text.replace("731", "742私密口令").encode())["id"]
        private_parse = snapshot(other, private)["parse_id"]
        assert search("私密口令") == [] and search("子智能体", other)[0]["id"] == private
        other.request("GET", root + f"/sections?parse={parse}", status=404)
        other.request("GET", root + "/search-hit?" + urlencode({"parse": parse, "paragraph": hits[0]["paragraph_id"], "q": "子智能体"}), status=404)
        owner.request("GET", root + f"/sections?parse={private_parse}", status=404)
        foreign_hit = search("私密口令", other)[0]["bodyHits"][0]
        owner.request("GET", root + "/search-hit?" + urlencode({"parse": parse, "paragraph": foreign_hit["paragraph_id"], "q": "私密口令"}), status=404)
        owner.request("POST", "/internal/reader-tools", {"context_id": "a" * 64, "tool": "read_passages", "arguments": {}}, status=404)
        # The internal route is outside /api/v1; a browser session alone never authorizes it.
        tools = BASE.removesuffix("/v1") + "/internal/reader-tools"
        agent = os.getenv("READER_TEST_PARSER", "http://127.0.0.1:8101")
        assert re.fullmatch(r"http://127\.0\.0\.1:\d+/api/internal/reader-tools", tools)
        assert re.fullmatch(r"http://127\.0\.0\.1:\d+", agent)
        payload = json.dumps({"context_id": "a"*64,"tool":"list_sections","arguments":{}}).encode()
        try:
            owner.opener.open(Request(tools, data=payload, headers={"Content-Type":"application/json"}),timeout=10)
            raise AssertionError("浏览器会话不能调用内部原文工具")
        except HTTPError as error:
            assert error.code == 403 and json.load(error)["code"] == "REQUEST_ORIGIN"
        token = os.getenv("READER_AGENT_TOKEN")
        callback = os.getenv("READER_CALLBACK_TOKEN")
        if not token:
            assert "READER_TEST_URL" not in os.environ and "READER_TEST_PARSER" not in os.environ
            config = json.loads((Path(__file__).resolve().parents[2]/".platform/development.json").read_text())
            token, callback = config["agent"], config.get("callback")
        try:
            urlopen(Request(tools,data=payload,
                headers={"Authorization":"Bearer "+(callback or token),"Content-Type":"application/json"}),timeout=10)
            raise AssertionError("缺失或已撤销的原文能力凭证不能使用")
        except HTTPError as error:
            assert error.code == 404
        try:
            urlopen(Request(agent+"/answer",data=json.dumps({"context_id":"a"*64,"document":{"characters":1,"paragraphs":1},"paragraphs":[{"normalized_text":"不得传入整篇原文"}]}).encode(),
                headers={"Authorization":"Bearer "+token,"Content-Type":"application/json"}),timeout=10)
            raise AssertionError("Agent协议必须拒绝旧版的整篇段落数组")
        except HTTPError as error:
            assert error.code == 422
        if ai:
            page,item = next((p+1,i) for p,values in enumerate(parsed["pages"]) for i,value in enumerate(values) if "monitor.report_tool" in value)
            raw = parsed["pages"][page-1][item]; left = raw.index("monitor.report_tool")
            answer = owner.request("POST", root + "/ask", {"parse_id":parse,"sha256":parsed["content_sha256"],"question":"monitor 是什么？请讲清它在本文中的作用。",
                "parts":[{"page_no":page,"item_no":item,"start16":left,"end16":left+len("monitor.report_tool")}]})
            assert all(word in answer["explanation"] for word in ["工具调用", "子智能体", "任务结果", "前端"]), answer["explanation"]
            tools = answer["tool_trace"]
            assert any(t["tool"] == "search_document" and "monitor" in t.get("query", "") for t in tools)
            assert any(t["tool"] == "read_passages" for t in tools)
            assert sum(t["characters"] for t in tools) < len(text), "原文工具总读取量应小于整篇长文"
            references = [owner.request("GET", root + f"/citations/{answer['answer_id']}/{number}?parse={parse}") for number in re.findall(r"\[S(\d+)\]", answer["explanation"])]
            assert any("子智能体调用和任务结果推给前端" in ref["quoted_text"] for ref in references), "必须引用第5.1节的主要释义"
            print("通过真实 DeepSeek 工具检索与补读、monitor 第5.1节释义回答及精确引用。")
        old_hit = search("星河参数")[0]["bodyHits"][0]
        current = save_markdown(owner, document, parsed["version_id"], "新增说明。\n\n" + text)
        mapped = source(old_hit, "星河参数", target=current["parse_id"])
        assert not mapped["historical"] and mapped["parse_id"] == current["parse_id"]
        changed = save_markdown(owner, document, current["version_id"], "# 修改版\n\n原文已经重写。")
        assert search("星河参数") == [], "全文搜索只能命中当前版本"
        assert source(old_hit, "星河参数", target=changed["parse_id"])["historical"]
        pdf = owner.upload("河岸笔记.pdf", (Path(__file__).resolve().parents[2]/"tests/fixtures/field-notes.pdf").read_bytes())["id"]
        pdf_snapshot = snapshot(owner,pdf)
        pdf_hit = search("沿着河岸")[0]["bodyHits"][0]
        pdf_source = owner.request("GET", f"/documents/{pdf}/reader/search-hit?"+urlencode({"parse":pdf_hit["parse_id"],"paragraph":pdf_hit["paragraph_id"],"q":"沿着河岸"}))
        assert pdf_source["quoted_text"] == "沿着河岸" and pdf_source["parts"][0]["page_no"] == 2
        assert int(pdf_hit["page_no"]) == pdf_source["parts"][0]["page_no"]
        assert owner.request("GET", f"/documents/{pdf}/reader/sections?parse={pdf_snapshot['parse_id']}")["sections"]
        print("通过标题章节索引、正文命中片段、UTF-16跨节点定位、大小写、分页过滤、PDF页码和新旧版本映射。")
        print("通过同内容跨账号隔离、伪造快照/段落拦截及内部工具会话认证。")
    finally:
        for client in reversed(created): client.request("DELETE", "/me", {"password": password})


if __name__ == "__main__":
    import sys
    run("--ai" in sys.argv)
