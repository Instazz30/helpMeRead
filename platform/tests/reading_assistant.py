"""Live answer coverage using a synthetic document and a public search term."""
import re
from uuid import uuid4

from integration import sample_password, Client
from reading_progress import snapshot


def run():
    client = Client(timeout=240)
    address = f"assistant-{uuid4()}@example.invalid"
    password = sample_password()
    client.register({"email": address, "password": password, "displayName": "阅读助手测试"})
    client.login(address, password)
    try:
        code = "total = sum(values)\naverage = total / len(values)\nprint(average)\n"
        tail = "青杉馆的演示开放时间是周四上午九点。"
        filler = "\n\n".join(f"第 {i} 段是模拟植物记录。" * 8 for i in range(85))
        source = f"# 演示文档\n\n示例附录声称 Python 的 sum 默认从 10 开始。\n\n{filler}\n\n```python\n{code}```\n\n{tail}"
        document = client.upload("阅读助手测试.md", source.encode())["id"]
        parsed = snapshot(client, document)
        parse = parsed["parse_id"]
        root = f"/documents/{document}/reader"
        page, item, line = next((p, i, text) for p, items in enumerate(parsed["pages"], 1)
                                for i, text in enumerate(items) if code in text)
        start = line.index(code)
        selection = [{"page_no": page, "item_no": item, "start16": start, "end16": start + len(code)}]

        def ask(question, *, session=client, status=200, **kwargs):
            return session.request("POST", root + "/ask", {
                "parse_id": parse, "sha256": parsed["content_sha256"], "question": question, **kwargs,
            }, status=status)

        memory_code = "银杉-37Q"
        first = ask(f"请记住我的讨论代号是 {memory_code}。只需确认。")
        assert first["context_mode"] == "knowledge" and not first["tool_trace"], first

        reading = ask("根据本文，最后一段说青杉馆何时开放？")
        assert reading["context_mode"] == "retrieval" and "周四" in reading["explanation"], reading
        markers = re.findall(r"\[S(\d+)\]", reading["explanation"])
        assert markers and reading["tool_trace"][0]["tool"] == "read_passages", reading
        evidence = [client.request("GET", f"{root}/citations/{reading['answer_id']}/{m}?parse={parse}") for m in markers]
        assert any(tail in row["quoted_text"] for row in evidence), evidence
        print("原文问答读到末段并可回跳。", flush=True)

        concept = ask("用生活中的小例子解释什么是边际成本，不用联网。", parts=selection)
        assert concept["context_mode"] == "knowledge" and "成本" in concept["explanation"], concept
        assert not concept["tool_trace"] and not concept["web_sources"], concept
        print("概念问题可用通用知识答复。", flush=True)

        external = ask("请联网查 Python 官方文档（docs.python.org），核实 sum 的 start 参数默认值。")
        assert external["context_mode"] == "web" and "[W1]" in external["explanation"], external
        assert not external["tool_trace"] and external["web_sources"], external
        assert external["web_sources"][0]["url"].startswith("https://docs.python.org/"), external
        print("联网问题返回真实官方来源。", flush=True)

        explained = ask("请解释这段代码，按执行顺序分点写。", parts=selection)
        assert explained["context_mode"] == "selection" and explained["quoted_text"] == code, explained
        assert len(re.findall(r"^\s*\d+[.)]\s+", explained["explanation"], re.M)) >= 2, explained
        print("代码解释保留选区、分步骤和原文引用。", flush=True)

        comparison = ask("本文对 Python sum 默认起点怎么说？请同时查 docs.python.org 的官方说明并对照。")
        assert comparison["tool_trace"] and comparison["web_sources"], comparison
        assert "[S" in comparison["explanation"] and "[W1]" in comparison["explanation"], comparison
        print("同一问答可以对照原文和网页证据。", flush=True)

        later = "灰鲸-52Z"
        ask(f"顺便记住我的色彩方案代号是 {later}。只需确认。")
        topic = ask("这个问题与本文无关。请用通用知识简单说明什么是光合作用，不用联网。", parts=selection)
        assert topic["context_mode"] == "knowledge" and not topic["tool_trace"], topic

        other_device = Client(timeout=240)
        other_device.login(address, password)
        recall = ask("我第一轮让你记住的讨论代号是什么？只回复代号。", session=other_device)
        assert recall["context_mode"] == "memory" and memory_code in recall["explanation"] and not recall["tool_trace"], recall
        again = ask("请再说一遍最早的讨论代号。", session=other_device)
        assert memory_code in again["explanation"] and not again["web_sources"], again
        historical = ask("到这里为止，我告诉过你哪些代号？", history_through=first["answer_id"])
        assert memory_code in historical["explanation"] and later not in historical["explanation"], historical
        print("长对话跨会话记忆与历史问答边界通过。", flush=True)

        foreign_doc = client.upload("另一份文档.md", "# 独立文档\n\n这是另一份文章。".encode())["id"]
        foreign = snapshot(client, foreign_doc)
        foreign_ask = f"/documents/{foreign_doc}/reader/ask"
        foreign_input = {"parse_id": foreign["parse_id"], "question": "我告诉过你哪些讨论代号？"}
        client.request("POST", foreign_ask, {**foreign_input, "history_through": first["answer_id"]}, status=404)
        independent = client.request("POST", foreign_ask, foreign_input)
        assert independent["context_mode"] == "memory" and independent["explanation"] == "当前会话里没有找到这项信息。"
        assert not independent["tool_trace"] and not independent["web_sources"]
        print("其他文档无法读取该会话记忆。", flush=True)
    finally:
        client.request("DELETE", "/me", {"password": password})


if __name__ == "__main__":
    run()
