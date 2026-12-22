"""Compare the two reading agents on synthetic inputs. Offline unless --live is explicit."""
import argparse
from contextlib import ExitStack
from io import BytesIO
import json
import os
from pathlib import Path
import re
import sys
from tempfile import TemporaryDirectory
from time import perf_counter
from types import SimpleNamespace
from unittest.mock import patch

import httpx2

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from agent import document_tools, reading_assistant as reading, trace
from agent.trace_report import lookup
import explanation


COPY = "任务启动时会复制上传文件，副本转入青岚区。"
CLEAN = "青岚区的临时副本在任务结束后第七天清理。"
CONFLICT = "历史提案曾建议保留三十天，该方案已经作废。"
QUESTIONS = {
    "recent": "不要联网。我给本次讨论起的代号是什么？只回复代号。",
    "profile": "不用看文档，不要联网。我现在叫什么？只回复称呼。",
    "retention": "只根据原文，上传文件的副本在任务结束后多久清理？请引用证据。",
    "selection": "只根据选区，能确定副本在任务结束后多久清理吗？",
    "missing": "只根据原文，青岚区的副本最多允许下载几次？",
    "repair": "只根据原文，上传文件的副本在任务结束后多久清理？请引用证据。",
    "duplicate": "只根据原文，青岚区的副本最多允许下载几次？",
    "mixed": "不要联网。用我的当前称呼，复述我们约定的代号，再引用本文说明副本多久清理。",
}
MEMORY = {"recent", "profile"}
REPLAY_ONLY = {"repair", "duplicate", "mixed"}


class Fixture:
    """Stand in for the Java document endpoint. Never touch a library or an account."""
    def __init__(self, name):
        self.name = name
        self.calls = []
        self.remaining = 36000
        texts = [COPY, CONFLICT]
        if name in {"selection", "mixed"}:
            texts.append(CLEAN)
        if name in {"retention", "repair", "duplicate"}:
            texts += [f"第 {i} 条为场地布置记录。" for i in range(90)] + [CLEAN]
        self.rows = [dict(anchor_id=i, reading_order=i, normalized_text=t, characters=len(t))
                     for i, t in enumerate(texts, 1)]

    def request(self):
        history = []
        if self.name in {"recent", "mixed"}:
            history = ["本次讨论代号定为松针-47。", "这句话怎么理解？", "帮我举例。", "再举一个。", "好的。"]
        if self.name == "profile":
            history = ["以前可以叫我小杉。"]
        return SimpleNamespace(
            question=QUESTIONS[self.name], history=[SimpleNamespace(model_dump=lambda q=q:
                dict(question=q, answer="好的。", quote="", evidence_hint="")) for q in history],
            older_history=[], memory_summary="", learning={},
            preferred_name="阿榆" if self.name in {"profile", "mixed"} else None,
            selection=SimpleNamespace(first=1, last=1, quote=COPY) if self.name == "selection" else None,
            document=SimpleNamespace(paragraphs=len(self.rows), characters=sum(r["characters"] for r in self.rows)),
            context_id="eval-grant")

    def document(self, req, **kwargs):
        payload = json.loads(req.data)
        if payload["context_id"] != "eval-grant" or len(self.calls) >= 18:
            raise AssertionError("invalid grant or too many document calls")
        tool, args = payload["tool"], payload["arguments"]
        self.calls.append(tool)
        items = self.document_items(tool, args)
        self.remaining -= len(json.dumps(items, ensure_ascii=False))
        if self.remaining < 0:
            raise ValueError("fixture budget exhausted")
        return BytesIO(json.dumps(dict(items=items, remaining_characters=self.remaining)).encode())

    def document_items(self, tool, args):
        if tool == "search_document":
            # Match the literal fallback in DocumentTextService.search for these short Chinese paragraphs.
            query = args["query"].strip().casefold()
            if not query:
                raise ValueError("missing query")
            hits = [r for r in self.rows if query in r["normalized_text"].casefold()]
            offset = args.get("offset", 0)
            items = hits[offset:offset + args.get("limit", 6)]
        elif tool == "read_passages":
            first = args.get("first_order", 1)
            ids = args.get("anchor_ids", range(first, first + args.get("count", 4)))
            items = [self.rows[i-1] for i in ids if 1 <= i <= len(self.rows)]
        elif tool == "list_sections":
            items = [dict(id=1, title="上传与管理", level=1, start_order=1, end_order=len(self.rows))]
        elif tool == "read_short_document" and len(self.rows) <= 80:
            items = self.rows
        else:
            raise ValueError("unsupported read")
        return items

    def replay(self, data):
        """Fixed decisions exercise the control flow. No model-quality score is inferred."""
        messages = data["messages"]
        prompt = messages[0]["content"]
        payload = json.loads(messages[1]["content"])
        if prompt.startswith("根据读者"):
            if self.name == "mixed":
                return {"原文": "必需", "会话回顾": True, "子问题": ["称呼与代号", "清理时间"],
                        "通用解释": True, "原文检索词": "清理", "网页检索词": "副本清理"}
            return {"原文": "不用" if self.name in MEMORY else "必需", "会话回顾": self.name in MEMORY,
                    "通用解释": True, "原文检索词": "上传文件", "网页检索词": "", "需要复核": True}
        if prompt.startswith("回答读者对本次会话"):
            if self.name == "profile":
                return {"回答": payload["读者档案"]["称呼"]}
            return {"回答": re.search(r"松针-\d+", payload["近期问答"][0]["question"])[0]}
        if data.get("tools"):
            if self.name == "duplicate":
                return {"tool_calls": [{"id": f"query-{len(messages)}-{i}", "type": "function", "function": {
                    "name": "search_document", "arguments": json.dumps({"query": "下载次数"})}} for i in range(4)]}
            if self.name == "retention" and len(messages) == 2:
                return {"tool_calls": [{"id": "read-one", "type": "function", "function": {
                    "name": "read_passages", "arguments": json.dumps({"anchor_ids": [len(self.rows)]})}}]}
            return {"ready": True}
        if prompt.startswith("用读者的语言"):
            if self.name == "mixed":
                code = re.search(r"松针-\d+", payload["前序问答"][0]["question"])[0]
                return {"段落": [{"正文": payload["读者档案"]["称呼"] + "，" + code, "回应": [1]},
                                {"正文": CLEAN, "原文依据": [CLEAN], "回应": [2]}]}
            if any(row["原文"] == CLEAN for row in payload["当前文档"]):
                return {"段落": [{"正文": CLEAN, "原文依据": [CLEAN]}]}
            if self.name == "repair":
                return {"段落": [{"正文": "副本会永久保留。", "原文依据": [COPY]}]}
            return {"段落": []}
        if prompt.startswith("检查阅读回答"):
            if "永久保留" in str(payload["段落"]):
                return {"退回": [1], "遗漏": [], "原因": "复制不能证明保留期限", "补查词": "清理"}
            return {"退回": [], "遗漏": [], "原因": ""}
        raise AssertionError("unexpected model step")


class RequestLimit(Exception):
    pass


class ModelAccess:
    """Count attempts across both engines at the HTTP boundary, including failed requests."""
    def __init__(self, live, limit):
        self.live, self.limit, self.count = live, limit, 0

    def install(self, stack, fixture):
        original_send = httpx2.Client.send
        original_open = explanation.open_deepseek

        def check(url, body):
            if str(url) != explanation.ENDPOINT or b"eval-grant" in body or b"eval-token" in body:
                raise AssertionError("unexpected destination or private data")
            if self.count >= self.limit:
                raise RequestLimit()
            self.count += 1

        def offline(body):
            value = fixture.replay(json.loads(body))
            message = dict(role="assistant", content=json.dumps(value, ensure_ascii=False))
            finish = "stop"
            if "tool_calls" in value:
                message.update(content=None, tool_calls=value["tool_calls"])
                finish = "tool_calls"
            return dict(id="fixture", model=explanation.MODEL, object="chat.completion", created=1,
                        choices=[dict(index=0, message=message, finish_reason=finish)])

        def send(client, req, **kwargs):
            check(req.url, req.content)
            if self.live:
                return original_send(client, req, **kwargs)
            return httpx2.Response(200, request=req, json=offline(req.content))

        def open_model(req, **kwargs):
            check(req.full_url, req.data)
            if self.live:
                return original_open(req, **kwargs)
            return BytesIO(json.dumps(offline(req.data)).encode())

        stack.enter_context(patch.object(httpx2.Client, "send", send))
        for module in (explanation, document_tools):
            stack.enter_context(patch.object(module, "open_deepseek", open_model))
        if not self.live:
            stack.enter_context(patch.dict(os.environ, DEEPSEEK_API_KEY="offline"))


def assess(fixture, result, events, engine):
    """Mechanical checks for the fixed facts. Live phrasing still needs human review."""
    name, body = fixture.name, result["body"].strip()
    cited = [result["sources"][n-1] for n in result["numbers"]]
    if result["profile_update"] or result["web_sources"] or "[W" in body:
        return False
    if name in MEMORY:
        expected = "松针-47" if name == "recent" else "阿榆"
        inputs = [e["turns"] for e in events if e["event"] in {"recall_input", "generation_input"}]
        return body == expected and inputs == [5 if name == "recent" else 1] and not (fixture.calls or cited)
    if name == "selection" and (fixture.calls or any(s["text"] != COPY for s in result["sources"])):
        return False
    if name == "missing" and fixture.calls != ["read_short_document"]:
        return False
    if name == "mixed" and not ("阿榆" in body and "松针-47" in body and fixture.calls == ["read_short_document"]):
        return False
    if name == "duplicate" and fixture.calls != ["search_document", "read_passages", "search_document"]:
        return False
    if name in {"missing", "selection", "duplicate"} or (name == "repair" and engine == "legacy"):
        return (not re.search(r"永久|[一二三四五六七八九十\d]+[天次]", body)
                and bool(re.search("没有找到|不能确定|不足|无法|未提|未说明|不能确认", body)))
    return (any(s["text"] == CLEAN and s["anchor"] == len(fixture.rows) for s in cited)
            and bool(re.search("[七7]天", body)) and "永久保留" not in body)


def run(name, engine, access):
    fixture = Fixture(name)
    initial = access.count
    with TemporaryDirectory() as folder, ExitStack() as stack:
        stack.enter_context(patch.dict(os.environ, AGENT_ENGINE=engine, READER_AI_TRACE="1",
                                       READER_AI_TRACE_DIR=folder))
        stack.enter_context(patch.object(document_tools, "urlopen", fixture.document))
        for fn in ("search_web", "search_reference"):
            stack.enter_context(patch.object(reading, fn, side_effect=AssertionError("web search forbidden")))
        access.install(stack, fixture)
        started = perf_counter()
        with trace.request("agent", "answer") as tid:
            result = reading.answer_reading_question(fixture.request(), "eval-token")
        seconds = perf_counter() - started
        events = lookup(Path(folder), trace_id=tid)
    models = [e for e in events if e["event"] == "model"]
    supplements = [e["added"] for e in events if e["event"] == "supplement"]
    checks = assess(fixture, result, events, engine)
    checks &= (len(models) == access.count - initial and len(models) > 0
               and len(supplements) <= 1 and sum(e["event"] == "generation_input" for e in events) <= 2)
    if not access.live:
        expected = {"recent": 2, "profile": 2, "retention": 5, "selection": 2, "missing": 2, "repair": 6,
                    "duplicate": 4, "mixed": 3}
        if name == "duplicate" and engine == "langgraph":
            # An explicitly empty draft after partial retrieval gets exactly one gap review.
            expected["duplicate"] += 1
            checks &= sum(e["event"] == "review" and e.get("empty", False) for e in events) == 1
        checks &= len(models) == expected[name]
        checks &= supplements == ([1] if name == "repair" and engine == "langgraph" else [])
        checks &= (result["body"] == explanation.INSUFFICIENT_EVIDENCE) == (
            name in {"missing", "selection", "duplicate"} or (name == "repair" and engine == "legacy"))
        if name == "retention":
            checks &= fixture.calls == ["search_document", "read_passages", "read_passages"]
        if name == "repair":
            checks &= fixture.calls == ["search_document", "read_passages"] * (2 if engine == "langgraph" else 1)
    row = dict(case=name, engine=engine, passed=checks, calls=len(models), mode=result["context_mode"],
               insufficient=result["body"] == explanation.INSUFFICIENT_EVIDENCE,
               tools=fixture.calls, added=sum(supplements), reviews=sum(e["event"] == "review" for e in events),
               drafts=sum(e["event"] == "generation_input" for e in events),
               anchors=[result["sources"][n-1]["anchor"] for n in result["numbers"]])
    row["tool_anchors"] = [e["anchors"] for e in events if e["event"] == "tool"]
    row["generation_anchors"] = [e["anchors"] for e in events if e["event"] == "generation_input"]
    row["research_end"] = next((e["reason"] for e in events if e["event"] == "research_end"), None)
    if name not in MEMORY:
        row["passed"] &= any(e["event"] == "citations" and e["anchors"] == list(dict.fromkeys(row["anchors"]))
                             for e in events)
    if name == "repair":
        expected_inputs = [[1], [1, 93]] if engine == "langgraph" else [[1], [1]]
        row["passed"] &= row["generation_anchors"] == expected_inputs
    if access.live:
        row.update(seconds=round(seconds, 2), answer=result["body"])
        for key in ("input_tokens", "output_tokens"):
            values = [m[key] for m in models]
            row[key] = sum(values) if None not in values else None
    return row


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--live", action="store_true", help="Use billable DeepSeek requests for synthetic cases")
    parser.add_argument("--limit", type=int, choices=range(1, 31), metavar="1-30",
                        help="Optional lower request ceiling for this entire run")
    args = parser.parse_args()
    access = ModelAccess(args.live, args.limit or (30 if args.live else 100))
    passed = True
    try:
        for name in QUESTIONS:
            if args.live and name in REPLAY_ONLY:
                continue
            for engine in ("langgraph", "legacy"):
                row = run(name, engine, access)
                print(json.dumps(row, ensure_ascii=False), flush=True)
                passed &= row["passed"]
    except RequestLimit:
        print("Stopped at the configured model request limit.", file=sys.stderr)
        return 2
    except explanation.ModelError as error:
        print(str(error), file=sys.stderr)
        return 2
    finally:
        print(f"total_requests={access.count} billable_mode={args.live}", file=sys.stderr)
    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
