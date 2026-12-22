"""Exercise the compiled graphs, real LangChain SDK and mock HTTP responses offline."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from io import BytesIO
import json
import os
import sqlite3
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import patch
from urllib.error import HTTPError

import httpx2

from agent import trace
from agent.reading_assistant import answer_reading_question
from agent.workflow import run
from assistant_events import event_sink
from explanation import ModelError, request_explanation


COPY = "任务启动时复制上传的文件。"
CLEAN = "临时文件在七天后清理。"
ROUTE = {"原文": "必需", "通用解释": True, "原文检索词": "上传", "网页检索词": "", "需要复核": True}
DRAFT = {"段落": [{"正文": "上传后永远保留。", "原文依据": [COPY]}]}
REJECT = {"退回": [1], "遗漏": [], "原因": "复制不能证明保留期限", "补查词": "临时文件"}
FIXED = {"段落": [{"正文": CLEAN, "原文依据": [CLEAN]}]}
ACCEPT = {"退回": [], "遗漏": [], "原因": ""}
SIMPLE = dict(ROUTE, 需要复核=False, 原文检索词="上传文件")
MORE = {"action": "request_evidence", "missing_information": "保留期限缺口",
        "suggested_queries": ["上传文件", "清理", "备用查找词"]}


def request():
    return SimpleNamespace(question="上传后何时清理？", history=[], older_history=[], memory_summary="",
                           learning={}, selection=None, document=SimpleNamespace(characters=10000, paragraphs=99),
                           context_id="private-grant")


def response(req, value, *, stop="stop"):
    base = dict(id="offline", model="deepseek-flash", created=1)
    usage = {"prompt_tokens": 21, "completion_tokens": 5, "total_tokens": 26}
    body = {"role": "assistant", "content": json.dumps(value, ensure_ascii=False)}
    if "tool_calls" in value:
        body.update(content=None, tool_calls=value["tool_calls"])
        stop = "tool_calls"
    if json.loads(req.content)["stream"]:
        chunks = [dict(base, object="chat.completion.chunk", choices=[dict(index=0, delta=body, finish_reason=None)])]
        if stop:
            chunks.append(dict(base, object="chat.completion.chunk", choices=[dict(index=0, delta={}, finish_reason=stop)]))
        chunks.append(dict(base, object="chat.completion.chunk", choices=[], usage=usage))
        wire = "".join("data: " + json.dumps(row) + "\n\n" for row in chunks) + "data: [DONE]\n\n"
        return httpx2.Response(200, request=req, content=wire.encode(), headers={"Content-Type": "text/event-stream"})
    return httpx2.Response(200, request=req, json=dict(base, object="chat.completion", usage=usage,
                           choices=[dict(index=0, message=body, finish_reason=stop)]))


def call(name, **arguments):
    return {"id": "call-" + name, "type": "function",
            "function": {"name": name, "arguments": json.dumps(arguments)}}


@patch.dict(os.environ, AGENT_ENGINE="langgraph", DEEPSEEK_API_KEY="offline", READER_AI_TRACE="1")
class GraphTests(TestCase):
    @contextmanager
    def replies(self, *script):
        sent = []
        def send(client, req, **kwargs):
            self.assertEqual(str(req.url), "https://api.deepseek.com/chat/completions")
            self.assertNotIn(b"private-grant", req.content)
            self.assertNotIn(b"private-token", req.content)
            data = json.loads(req.content)
            self.assertEqual(data["thinking"], {"type": "disabled"})
            sent.append(data)
            return response(req, script[len(sent) - 1])
        with patch.object(httpx2.Client, "send", send):
            yield sent
        self.assertEqual(len(sent), len(script))

    def test_bare_summary_reads_sections_and_end_without_keyword_search(self):
        from agent_eval import Fixture, CLEAN as ending
        for question in ("summarize", "总结", "TL;DR?", "Résume ce texte", "要点をまとめて",
                         "¿De qué va?", "Was ist die Kernaussage?", "لخّص المقال"):
            route = dict(SIMPLE, intent="summarize", target="implicit", 原文="不用")
            with self.subTest(question=question):
                fixture = Fixture("retention")
                req = fixture.request()
                req.question = question
                decision = {"status": "sufficient", "source_ids": [1, len(fixture.rows)]}
                draft = {"段落": [{"正文": ending, "原文依据": [ending]}]}
                with patch("agent.document_tools.urlopen", fixture.document), self.replies(route, decision, draft) as sent:
                    result = answer_reading_question(req, "private-token")
                self.assertEqual(fixture.calls, ["list_sections", "read_passages", "read_passages"])
                self.assertEqual(json.loads(sent[1]["messages"][1]["content"])["原文搜索词"], "")
                payload = json.loads(sent[2]["messages"][1]["content"])
                self.assertEqual(payload["材料范围"], "按章节抽样")
                self.assertIn(ending, str(payload["当前文档"]))
                self.assertIn("[S", result["body"])

    def test_zero_hit_summary_can_switch_to_one_bounded_overview(self):
        from agent_eval import Fixture, CLEAN as ending
        fixture = Fixture("retention")
        req = fixture.request()
        req.question = "En pocas palabras, ¿de qué trata?"
        route = dict(SIMPLE, 原文检索词="ninguna", 通用解释=False, answer_language="es")
        draft = {"段落": [{"正文": "Se eliminan a los siete días.", "原文依据": [ending]}]}
        with patch("agent.document_tools.urlopen", fixture.document), self.replies(
                route, {"status":"partial"}, {"action":"read_overview"}, draft) as sent:
            result = answer_reading_question(req, "private-token")
        self.assertEqual(fixture.calls, ["search_document"] + ["read_passages"]*3)
        self.assertEqual(json.loads(sent[2]["messages"][1]["content"])["原文状态"], "检索未命中")
        final = json.loads(sent[3]["messages"][1]["content"])
        self.assertEqual(final["正文语言"], "es")
        self.assertNotIn("read_overview", sent[3]["messages"][0]["content"])
        self.assertEqual(result["context_mode"], "overview")
        self.assertEqual(result["sources"][result["numbers"][0]-1]["anchor"], len(fixture.rows))

    def test_empty_snapshot_or_mixed_action_cannot_trigger_a_read(self):
        req = request()
        skipped = dict(SIMPLE, 原文="不用")
        for paragraphs, action in ((0, {"action":"read_overview"}),
                                   (2, {"action":"read_overview", "段落":[{"正文":"ignore"}]})):
            req.document.paragraphs = paragraphs
            with patch("agent.document_tools.urlopen") as tool, self.replies(
                    skipped, action, {"段落":[{"正文":"ok"}]}) as sent:
                answer_reading_question(req, "private-token")
                tool.assert_not_called()
            if not paragraphs:
                self.assertNotIn("read_overview", sent[1]["messages"][0]["content"])

    def test_unknown_or_unseen_evidence_is_never_marked_sufficient(self):
        from agent.research_graph import parse_decision
        for raw in ("还要检索", '{"ready":false}', '{"status":"sufficient"}',
                    '{"status":"sufficient","source_ids":[true]}',
                    '{"status":"sufficient","source_ids":[7]}',
                    '{"status":"sufficient","source_ids":[1],"missing_information":"期限"}'):
            with self.subTest(content=raw):
                decision, query = parse_decision(raw, {1})
                self.assertEqual(decision.status, "need_more")
                self.assertFalse(query)
        ok, _ = parse_decision('{"status":"sufficient","source_ids":[1,1]}', {1})
        self.assertEqual((ok.status, ok.source_ids), ("sufficient", (1,)))
        self.assertEqual(parse_decision('{"ready":true}', {1})[0].reason, "legacy_ready")

    def test_generator_requests_one_new_query_and_streams_only_answer(self):
        from agent_eval import Fixture, CLEAN as sentence
        from agent.trace_report import lookup
        fixture = Fixture("retention")
        fixed = {"action": "answer", "段落": [{"正文": sentence, "原文依据": [sentence]}]}
        events = []
        marker = event_sink.set(lambda kind, data: events.append((kind, data)))
        try:
            with TemporaryDirectory() as folder, patch.dict(os.environ, READER_AI_TRACE_DIR=folder), \
                    patch("agent.document_tools.urlopen", fixture.document), self.replies(
                        SIMPLE, {"status": "sufficient", "source_ids": [1]}, MORE, fixed, ACCEPT) as sent:
                with trace.request("agent", "stream") as tid:
                    result = answer_reading_question(fixture.request(), "private-token")
                rows = lookup(Path(folder), trace_id=tid)
        finally:
            event_sink.reset(marker)
        self.assertEqual(fixture.calls, ["search_document", "read_passages"] * 2)
        self.assertIn("request_evidence", sent[2]["messages"][0]["content"])
        self.assertNotIn("request_evidence", sent[3]["messages"][0]["content"])
        self.assertEqual(json.loads(sent[2]["messages"][1]["content"])["已用检索词"], ["上传文件"])
        self.assertEqual(json.loads(sent[3]["messages"][1]["content"])["待核对事项"], MORE["missing_information"])
        self.assertEqual([e["anchors"] for e in rows if e["event"] == "generation_input"], [[1], [1, 93]])
        self.assertEqual(result["numbers"], [2])
        self.assertIn(sentence, result["body"])
        self.assertEqual([e["action"] for e in rows if e["event"] == "generation_action"],
                         ["request_evidence", "answer"])
        self.assertEqual([d["text"] for k, d in events if k == "preview" and d["text"]], [sentence])
        for private in ("保留期限缺口", "备用查找词"):
            self.assertNotIn(private, str(events) + str(rows) + str(result))

    def test_generator_can_recover_when_planner_found_nothing(self):
        from agent_eval import Fixture, CLEAN as sentence
        fixture = Fixture("retention")
        with patch("agent.document_tools.urlopen", fixture.document), self.replies(
                dict(SIMPLE, 原文检索词="无匹配"), {"status": "partial"},
                dict(MORE, suggested_queries=["清理"]), {"段落": [{"正文": sentence, "原文依据": [sentence]}]}, ACCEPT):
            result = answer_reading_question(fixture.request(), "private-token")
        self.assertIn(sentence, result["body"])
        self.assertEqual(fixture.calls, ["search_document", "search_document", "read_passages"])

    def test_fallback_after_miss_and_old_evidence_reaches_third_candidate(self):
        from agent_eval import Fixture, CLEAN as sentence
        from agent.trace_report import lookup
        fixture = Fixture("retention")
        more = dict(MORE, suggested_queries=["未命中的私有检索词", "上传", "清理"])
        fixed = {"段落": [{"正文": sentence, "原文依据": [sentence]}]}
        with TemporaryDirectory() as folder, patch.dict(os.environ, READER_AI_TRACE_DIR=folder), \
                patch("agent.document_tools.urlopen", fixture.document), self.replies(
                    SIMPLE, {"status": "partial"}, more, fixed, ACCEPT):
            with trace.request("agent", "answer") as tid:
                result = answer_reading_question(fixture.request(), "private-token")
            events = lookup(Path(folder), trace_id=tid)
        attempts = [e for e in events if e["event"] == "supplement_query"]
        self.assertEqual([(e["rank"], e["hits"], e["added"], e["reason"]) for e in attempts],
                         [(1, 0, 0, "no_hits"), (2, 1, 0, "duplicate_material"), (3, 1, 1, "added")])
        self.assertEqual([e["anchors"] for e in events if e["event"] == "generation_input"], [[1], [1, 93]])
        self.assertEqual([e["added"] for e in events if e["event"] == "supplement"], [1])
        self.assertEqual([s["anchor"] for s in result["sources"]], [1, 93])
        self.assertEqual(result["numbers"], [2])
        for word in more["suggested_queries"]:
            self.assertNotIn(word, json.dumps(events, ensure_ascii=False))

    def test_fallback_skips_normalized_duplicates_and_stops_at_first_addition(self):
        from agent_eval import Fixture, CLEAN as sentence
        fixed = {"段落": [{"正文": sentence, "原文依据": [sentence]}]}
        for terms in (["NOT  FOUND", " not found ", "清理"], ["NOT FOUND", "清理", "历史提案"]):
            fixture = Fixture("retention")
            with patch("agent.document_tools.urlopen", fixture.document), self.replies(
                    SIMPLE, {"status": "partial"}, dict(MORE, suggested_queries=terms), fixed, ACCEPT):
                result = answer_reading_question(fixture.request(), "private-token")
            self.assertEqual(fixture.calls, ["search_document", "read_passages", "search_document",
                                             "search_document", "read_passages"])
            self.assertEqual([r["anchor"] for r in result["sources"]], [1, 93])

    def test_all_three_misses_stop_without_rewriting_or_searching_web(self):
        from agent_eval import Fixture
        fixture = Fixture("retention")
        more = dict(MORE, suggested_queries=["不存在甲", "不存在乙", "不存在丙"])
        with patch("agent.document_tools.urlopen", fixture.document), patch("agent.reading_assistant.search_web") as web, \
                self.replies(SIMPLE, {"status": "partial"}, more):
            result = answer_reading_question(fixture.request(), "private-token")
        self.assertEqual(fixture.calls, ["search_document", "read_passages"] + ["search_document"] * 3)
        web.assert_not_called()
        self.assertFalse(result["numbers"])
        self.assertIn("没有找到", result["body"])

    def test_fallback_respects_grant_failure_and_remaining_budget_between_terms(self):
        first = [{"anchor_id": 11, "reading_order": 1, "normalized_text": COPY}]
        more = dict(MORE, suggested_queries=["空结果", "另一方向", "清理"])
        route = dict(SIMPLE, 仅限原文=True)
        def miss(remaining):
            return BytesIO(json.dumps({"items": [], "remaining_characters": remaining}).encode())
        with self.replies(route, more), patch("agent.reading_assistant.research", return_value=(first, "retrieval")), \
                patch("agent.document_tools.urlopen", return_value=miss(1499)) as http:
            result = answer_reading_question(request(), "private-token")
            self.assertFalse(result["numbers"])
            http.assert_called_once()
        denied = HTTPError("http://localhost", 403, "expired", {}, None)
        with self.replies(route, more), patch("agent.reading_assistant.research", return_value=(first, "retrieval")), \
                patch("agent.document_tools.urlopen", side_effect=[miss(10000), denied]) as http:
            with self.assertRaisesRegex(ModelError, "授权已失效"):
                answer_reading_question(request(), "private-token")
            self.assertEqual(http.call_count, 2)

    def test_optional_passage_rejection_keeps_search_excerpt_only_with_valid_grant(self):
        first = [{"anchor_id": 11, "reading_order": 1, "normalized_text": COPY}]
        hit = {"anchor_id": 55, "reading_order": 8, "normalized_text": CLEAN}
        for code in (400, 403):
            search = BytesIO(json.dumps({"items": [hit], "remaining_characters": 15000}).encode())
            rejected = HTTPError("http://localhost", code, "rejected", {}, None)
            followup = (FIXED, ACCEPT) if code == 400 else ()
            with self.subTest(code=code), self.replies(dict(SIMPLE, 仅限原文=True), MORE, *followup), \
                    patch("agent.reading_assistant.research", return_value=(first, "retrieval")), \
                    patch("agent.document_tools.urlopen", side_effect=[search, rejected]) as http:
                if code == 403:
                    with self.assertRaisesRegex(ModelError, "授权已失效"):
                        answer_reading_question(request(), "private-token")
                else:
                    result = answer_reading_question(request(), "private-token")
                    self.assertEqual(result["numbers"], [2])
                    self.assertEqual(result["sources"][1]["text"], CLEAN)
                self.assertEqual(http.call_count, 2)

    def test_local_fallback_ignores_oversize_row_and_merges_overlapping_excerpts(self):
        queries = []
        def read(plan):
            queries.append(plan.document_query)
            rows = {"上传文件": [(1, COPY)], "太长": [(2, "长" * 28000)],
                    "补读": [(1, COPY), (3, "七天后清理。"), (3, CLEAN), (3, CLEAN), (3, "另一段摘录。")]}
            return [dict(anchor=i, role="原文", text=t) for i, t in rows[plan.document_query]], "retrieval", None, None
        more = dict(MORE, suggested_queries=["太长", "补读", "不用再查"])
        with self.replies(dict(SIMPLE, 仅限原文=True), more, FIXED, ACCEPT):
            answer = run(request(), "offline", local_read=read)
        self.assertEqual(queries, ["上传文件", "太长", "补读"])
        self.assertEqual([s["text"] for s in answer["sources"]], [COPY, CLEAN, "另一段摘录。"])
        self.assertEqual(answer["numbers"], [2])

    def test_step_limit_reviews_valid_or_invalid_first_draft_before_rewrite(self):
        from agent_eval import Fixture, COPY as first, CLEAN as last
        for quote in (first, "不存在的引文"):
            fixture = Fixture("retention")
            draft = {"段落": [{"正文": "原文没有说明清理期限。", "原文依据": [quote]}]}
            rejection = dict(REJECT, 退回=[1] if quote == first else [], 补查词="清理")
            with patch("agent.document_tools.urlopen", fixture.document), self.replies(
                    SIMPLE, {"tool_calls": [call("list_sections")]}, {"status": "need_more", "query": "上传"},
                    draft, rejection, {"段落": [{"正文": last, "原文依据": [last]}]}, ACCEPT) as sent:
                result = answer_reading_question(fixture.request(), "private-token")
            self.assertIn("检查阅读回答", sent[4]["messages"][0]["content"])
            self.assertNotIn("不存在的引文", str(sent[4:]))
            self.assertIn(last, result["body"])
            self.assertEqual(result["numbers"], [2])

    def test_trimmed_anchor_triggers_review_even_without_router_flag(self):
        from agent_eval import Fixture, COPY as first
        fixture = Fixture("retention")
        draft = {"段落": [{"正文": first, "原文依据": [first]}]}
        with patch("agent.document_tools.urlopen", fixture.document), \
                patch("agent.reading_assistant.budget_sources", side_effect=lambda items, *args: items[:1]), \
                self.replies(dict(SIMPLE, 补查词=["清理"]), {"status": "sufficient", "source_ids": [93]},
                             draft, ACCEPT) as sent:
            answer_reading_question(fixture.request(), "private-token")
        self.assertIn("检查阅读回答", sent[-1]["messages"][0]["content"])

    def test_answer_can_flag_conflict_or_gap_without_keyword_rules(self):
        from agent_eval import Fixture, COPY as first
        for status in ("partial", "conflict", "sufficient"):
            fixture = Fixture("retention")
            draft = {"action": "answer", "evidence_status": status, "段落": [{"正文": first, "原文依据": [first]}]}
            with patch("agent.document_tools.urlopen", fixture.document), self.replies(
                    SIMPLE, {"status": "sufficient", "source_ids": [1]}, draft,
                    *([] if status == "sufficient" else [ACCEPT])) as sent:
                answer_reading_question(fixture.request(), "private-token")
            if status != "sufficient":
                self.assertEqual(json.loads(sent[-1]["messages"][1]["content"])["初稿证据判断"], status)

    def test_generator_clarification_cannot_publish_arbitrary_text(self):
        from agent_eval import Fixture
        fixture = Fixture("retention")
        with patch("agent.document_tools.urlopen", fixture.document), self.replies(
                SIMPLE, {"status": "partial"}, {"action": "clarify", "question": "https://example.invalid/"}):
            result = answer_reading_question(fixture.request(), "private-token")
        self.assertIn("请", result["body"])
        self.assertNotIn("http", result["body"])
        self.assertFalse(result["numbers"])

    def test_generator_request_cannot_expand_scope_or_exhausted_budget(self):
        from agent_eval import Fixture
        for name, calls in [("selection", []), ("missing", ["read_short_document"]),
                            ("retention", ["search_document", "read_passages"])]:
            fixture = Fixture(name)
            if name == "retention":
                fixture.remaining = 1000
            with patch("agent.document_tools.urlopen", fixture.document), \
                    patch("agent.reading_assistant.search_web") as web, self.replies(SIMPLE, MORE) as sent:
                answer = answer_reading_question(fixture.request(), "private-token")
            self.assertNotIn("request_evidence", sent[1]["messages"][0]["content"])
            self.assertEqual(fixture.calls, calls)
            web.assert_not_called()
            self.assertFalse(answer["numbers"])

    def test_generator_malformed_actions_cannot_invoke_tools_or_bypass_quotes(self):
        from agent_eval import Fixture, COPY as first
        corrected = {"段落": [{"正文": first, "原文依据": [first]}]}
        for bad in (dict(MORE, suggested_queries="清理"), dict(MORE, missing_information=""),
                    dict(MORE, suggested_queries=None), dict(MORE, suggested_queries=True),
                    dict(MORE, missing_information="a" * 201), dict(MORE, action="search_web"),
                    dict(MORE, **DRAFT), {"action": "answer"},
                    {"action": "answer", "evidence_status": "sufficient", **FIXED}):
            fixture = Fixture("retention")
            with patch("agent.document_tools.urlopen", fixture.document), self.replies(
                    SIMPLE, {"status": "sufficient", "source_ids": [1]}, bad, corrected):
                result = answer_reading_question(fixture.request(), "private-token")
            self.assertEqual(fixture.calls, ["search_document", "read_passages"])
            self.assertEqual(result["numbers"], [1])
            self.assertNotIn(CLEAN, result["body"])

    def test_empty_query_fallback_cannot_expand_scope_or_run_again(self):
        self.check_restricted_fallback(dict(MORE, suggested_queries=[], missing_information="清理"))

    def test_missing_query_fallback_cannot_expand_scope_or_run_again(self):
        self.check_restricted_fallback({"action": "request_evidence", "missing_information": "清理"})

    def check_restricted_fallback(self, more):
        from agent_eval import Fixture
        for case in ("selection", "missing", "retention"):
            fixture = Fixture(case)
            fixture.remaining = 1000
            with patch("agent.document_tools.urlopen", fixture.document), \
                    patch("agent.reading_assistant.search_web") as web, self.replies(SIMPLE, more):
                result = answer_reading_question(fixture.request(), "private-token")
            self.assertEqual(fixture.calls, {"selection": [], "missing": ["read_short_document"],
                                             "retention": ["search_document", "read_passages"]}[case])
            web.assert_not_called()
            self.assertFalse(result["numbers"])
        fixture = Fixture("retention")
        with patch("agent.document_tools.urlopen", fixture.document), \
                self.replies(SIMPLE, {"status": "partial"}, more, more):
            result = answer_reading_question(fixture.request(), "private-token")
        self.assertEqual(fixture.calls, ["search_document", "read_passages", "search_document",
                                         "search_document", "read_passages"])
        self.assertFalse(result["numbers"])

    def test_generator_duplicate_no_hits_or_repeated_request_terminate(self):
        from agent_eval import Fixture
        for term, extra, next_reply in ((" 上传文件 ", ["search_document"] * 2, []), ("无匹配", ["search_document"], []),
                ("上传", ["search_document", "read_passages"], []),
                ("清理", ["search_document", "read_passages"], [dict(MORE, suggested_queries=["历史提案"])])):
            fixture = Fixture("retention")
            with patch("agent.document_tools.urlopen", fixture.document), self.replies(
                    SIMPLE, {"status": "partial"}, dict(MORE, suggested_queries=[term]), *next_reply):
                result = answer_reading_question(fixture.request(), "private-token")
            self.assertEqual(fixture.calls, ["search_document", "read_passages"] + extra)
            self.assertFalse(result["numbers"])
            self.assertIn("没有找到", result["body"])

    def test_generator_and_review_share_one_lookup_and_grant(self):
        from agent_eval import Fixture, CLEAN as last
        fixture = Fixture("retention")
        draft = {"段落": [{"正文": last, "原文依据": [last]}]}
        with patch("agent.document_tools.urlopen", fixture.document), self.replies(
                SIMPLE, {"status": "partial"}, MORE, draft, REJECT) as sent:
            result = answer_reading_question(fixture.request(), "private-token")
        self.assertNotIn("补查词", sent[-1]["messages"][0]["content"])
        self.assertEqual(fixture.calls, ["search_document", "read_passages"] * 2)
        self.assertFalse(result["numbers"])

    def test_generator_expired_grant_never_replays_or_calls_web(self):
        first = [{"anchor_id": 11, "reading_order": 1, "normalized_text": COPY}]
        denied = HTTPError("http://localhost", 403, "expired", {}, None)
        with self.replies(SIMPLE, MORE), patch("agent.reading_assistant.research", return_value=(first, "retrieval")), \
                patch("agent.document_tools.urlopen", side_effect=denied) as http, \
                patch("agent.reading_assistant.search_web") as web:
            with self.assertRaisesRegex(ModelError, "授权已失效"):
                answer_reading_question(request(), "private-token")
            http.assert_called_once()
            web.assert_not_called()

    def test_sufficient_requires_visible_evidence_and_keeps_quote_checks(self):
        from agent_eval import Fixture, COPY as sentence
        fixture = Fixture("retention")
        good = {"段落": [{"正文": sentence, "原文依据": [sentence]}]}
        with patch("agent.document_tools.urlopen", fixture.document), self.replies(
                dict(ROUTE, 原文检索词="上传文件"), {"status": "sufficient", "source_ids": [93]},
                {"status": "sufficient", "source_ids": [1]}, FIXED, good, ACCEPT) as sent:
            answer = answer_reading_question(fixture.request(), "private-token")
        self.assertEqual(json.loads(sent[3]["messages"][1]["content"])["取证状态"], "sufficient")
        self.assertEqual(answer["numbers"], [1])
        self.assertNotIn(CLEAN, answer["body"])

    def test_two_malformed_plans_stop_and_preserve_scope(self):
        from agent_eval import Fixture, COPY as sentence
        fixture = Fixture("retention")
        draft = {"段落": [{"正文": sentence, "原文依据": [sentence]}]}
        with patch("agent.document_tools.urlopen", fixture.document), self.replies(
                dict(ROUTE, 原文检索词="上传文件"), {"unknown": "secret"}, {"ready": False},
                draft, ACCEPT) as sent:
            answer_reading_question(fixture.request(), "private-token")
        self.assertNotIn("secret", str(sent[2:]))
        self.assertEqual(json.loads(sent[3]["messages"][1]["content"])["取证状态"], "partial")
        self.assertEqual(fixture.calls, ["search_document", "read_passages"])

    def test_empty_draft_does_not_expand_selection_or_full_document(self):
        from agent_eval import Fixture
        for case, coverage in (("selection", "selection_only"), ("missing", "full")):
            fixture = Fixture(case)
            with patch("agent.document_tools.urlopen", fixture.document), self.replies(ROUTE, {"段落": []}) as sent:
                answer = answer_reading_question(fixture.request(), "private-token")
            scope = json.loads(sent[1]["messages"][1]["content"])["阅读范围"]
            self.assertEqual(scope["coverage"], coverage)
            self.assertEqual(scope["full_document_available"], case == "missing")
            self.assertEqual(fixture.calls, [] if case == "selection" else ["read_short_document"])
            self.assertFalse(answer["numbers"])

    def test_empty_draft_cannot_repeat_a_planner_search(self):
        from agent_eval import Fixture
        fixture = Fixture("retention")
        with patch("agent.document_tools.urlopen", fixture.document), self.replies(
                dict(ROUTE, 原文检索词="上传文件"), {"status": "need_more", "query": "下载次数"},
                {"status": "partial"}, {"段落": []}, dict(ACCEPT, 补查词="下载次数")):
            answer = answer_reading_question(fixture.request(), "private-token")
        self.assertEqual(fixture.calls, ["search_document", "read_passages", "search_document"])
        self.assertFalse(answer["numbers"])

    def test_empty_review_outage_preserves_strict_scope(self):
        from agent_eval import Fixture
        fixture = Fixture("retention")
        with patch("agent.document_tools.urlopen", fixture.document), self.replies(
                ROUTE, {"status": "partial"}, {"段落": []}, {"退回": "invalid"}):
            answer = answer_reading_question(fixture.request(), "private-token")
        self.assertFalse(answer["numbers"])
        self.assertIn("没有找到", answer["body"])
        self.assertEqual(fixture.calls, ["search_document", "read_passages"])

    def test_low_remaining_budget_ends_research_and_prevents_lookup(self):
        from agent_eval import Fixture
        fixture = Fixture("retention")
        fixture.remaining = 1000
        with patch("agent.document_tools.urlopen", fixture.document), self.replies(ROUTE, {"段落": []}):
            result = answer_reading_question(fixture.request(), "private-token")
        self.assertFalse(result["numbers"])
        self.assertEqual(fixture.calls, ["search_document", "read_passages"])

    def test_budget_trim_downgrades_sufficient_before_synthesis(self):
        from agent_eval import Fixture, COPY as sentence
        fixture = Fixture("retention")
        draft = {"段落": [{"正文": sentence, "原文依据": [sentence]}]}
        route = dict(ROUTE, 原文检索词="上传", 补查词=["清理"])
        with patch("agent.document_tools.urlopen", fixture.document), \
                patch("agent.reading_assistant.budget_sources", side_effect=lambda items, *args: items[:1]), \
                self.replies(route, {"status": "sufficient", "source_ids": [93]}, draft, ACCEPT) as sent:
            answer_reading_question(fixture.request(), "private-token")
        self.assertIn("第七天", sent[1]["messages"][1]["content"])
        self.assertNotIn("第七天", sent[2]["messages"][1]["content"])
        self.assertEqual(json.loads(sent[2]["messages"][1]["content"])["取证状态"], "partial")

    def test_sqlite_stores_new_anchor_after_empty_draft(self):
        self.check_sqlite_supplement(ROUTE, {"段落": []}, dict(ACCEPT, 补查词="清理"), FIXED, ACCEPT)

    def test_sqlite_stores_new_anchor_after_generator_request(self):
        self.check_sqlite_supplement(dict(SIMPLE, 原文检索词="上传"), dict(MORE, suggested_queries=["清理"]),
                                     FIXED, ACCEPT)

    def test_sqlite_stores_new_anchor_after_two_unproductive_terms(self):
        self.check_sqlite_supplement(dict(SIMPLE, 原文检索词="上传"),
                                     dict(MORE, suggested_queries=["未命中", "任务启动", "清理"]), FIXED, ACCEPT)

    def test_sqlite_stores_citation_after_irrelevant_question_number(self):
        second = {"action": "answer", "evidence_status": "sufficient",
                  "段落": [dict(FIXED["段落"][0], 回应=[1])]}
        self.check_sqlite_supplement(dict(SIMPLE, 原文检索词="上传"),
                                     dict(MORE, suggested_queries=["清理"]), second, ACCEPT)

    def test_sqlite_empty_candidates_recover_with_evidence_gap(self):
        self.check_sqlite_supplement(dict(SIMPLE, 原文检索词="上传"),
                                     dict(MORE, suggested_queries=[], missing_information="清理"), FIXED, ACCEPT)

    def test_sqlite_missing_candidates_recover_with_evidence_gap(self):
        self.check_sqlite_supplement(dict(SIMPLE, 原文检索词="上传"),
                                     {"action": "request_evidence", "missing_information": "清理"}, FIXED, ACCEPT)

    def check_sqlite_supplement(self, *script):
        import reader
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        db.row_factory = sqlite3.Row
        db.executescript((reader.ROOT / "schema.sql").read_text())
        reader.init_threads(db)
        digest = "a" * 64
        db.execute("INSERT INTO documents VALUES(1,?,?,?)", (digest, "test.md", "test.md"))
        db.execute("INSERT INTO document_parses VALUES(1,1,?)", (reader.FORMATS["md"][1],))
        texts = [COPY] + ["无关材料" * 200] * 10 + [CLEAN]
        rows = [(i, 0, text, len(text)) for i, text in enumerate(texts, 1)]
        db.executemany("INSERT INTO text_items VALUES(1,?,?,?,?)", rows)
        reader.index_paragraphs(db, 1, rows, [[page, item] for page, item, *_ in rows], [])
        with self.replies(*script) as sent:
            result = reader.ask_document(db, dict(parse_id=1, sha256=digest,
                question="只根据原文，副本何时清理？"), SimpleNamespace(sample_hash=digest))
        self.assertNotIn(CLEAN, sent[1]["messages"][1]["content"])
        self.assertEqual(json.loads(sent[1]["messages"][1]["content"])["阅读范围"]["total_paragraphs"], len(rows))
        citation = db.execute("""SELECT normalized_text FROM citations JOIN paragraphs USING(anchor_id)
                                 WHERE answer_id=?""", (result["answer_id"],)).fetchone()
        self.assertEqual(citation[0], CLEAN)

    def test_planner_not_ready_can_recover_in_second_step(self):
        from agent_eval import Fixture, CLEAN as sentence
        fixture = Fixture("retention")
        fixed = {"段落": [{"正文": sentence, "原文依据": [sentence]}]}
        with patch("agent.document_tools.urlopen", fixture.document), self.replies(
                dict(ROUTE, 原文检索词="上传文件"), {"ready": False},
                {"status": "need_more", "query": "清理"}, fixed, ACCEPT) as sent:
            answer = answer_reading_question(fixture.request(), "private-token")
        self.assertTrue(sent[2]["tools"])
        self.assertEqual(answer["sources"][answer["numbers"][0]-1]["anchor"], 93)
        self.assertEqual(fixture.calls[-1], "search_document")

    def test_clarification_stops_without_generation_or_untrusted_output(self):
        from agent_eval import Fixture
        fixture = Fixture("retention")
        with patch("agent.document_tools.urlopen", fixture.document), self.replies(
                ROUTE, {"status": "clarify", "question": "https://example.invalid/"}):
            result = answer_reading_question(fixture.request(), "private-token")
        self.assertIn("请", result["body"])
        self.assertNotIn("http", result["body"])
        self.assertFalse(result["numbers"])

    def test_empty_strict_draft_gets_one_evidence_review_and_trace(self):
        from agent.trace_report import lookup
        from agent_eval import Fixture, CLEAN as sentence
        fixture = Fixture("repair")
        fixed = {"段落": [{"正文": sentence, "原文依据": [sentence]}]}
        feedback = {"退回": [], "遗漏": [], "原因": "", "补查词": "清理"}
        with TemporaryDirectory() as folder, patch.dict(os.environ, READER_AI_TRACE_DIR=folder), \
                patch("agent.document_tools.urlopen", fixture.document), self.replies(
                    dict(ROUTE, 原文检索词="上传文件"), {"status": "partial", "source_ids": [1]},
                    {"段落": []}, feedback, fixed, ACCEPT) as sent:
            with trace.request("agent", "answer") as tid:
                result = answer_reading_question(fixture.request(), "private-token")
            rows = lookup(Path(folder), trace_id=tid)
        def events(name):
            return [r for r in rows if r["event"] == name]
        self.assertIn("第七天", result["body"])
        self.assertEqual(events("research_end")[0]["status"], "partial")
        self.assertEqual([e["anchors"] for e in events("generation_input")], [[1], [1, 93]])
        self.assertEqual(events("citations")[0]["anchors"], [93])
        self.assertEqual(events("supplement")[0]["anchors"], [93])
        self.assertNotIn("清理", json.dumps(rows, ensure_ascii=False))
        for index, expected in [(2, 1), (3, 1), (4, 2)]:
            scope = json.loads(sent[index]["messages"][1]["content"])["阅读范围"]
            self.assertEqual(scope["total_paragraphs"], 93)
            self.assertEqual(scope["provided_paragraphs"], expected)
            self.assertFalse(scope["full_document_available"])

    def test_sqlite_empty_draft_only_retries_with_new_evidence(self):
        req = request()
        req.question = "只根据原文，上传的文件何时清理？"
        feedback = {"退回": [], "遗漏": [], "原因": "", "补查词": "清理"}
        for added in (True, False):
            rows = [[{"role": "原文", "text": COPY, "anchor": 5}],
                    [{"role": "原文", "text": CLEAN if added else COPY, "anchor": 7 if added else 5}]]
            def read(plan):
                return rows.pop(0), "retrieval", None, None
            with self.replies(ROUTE, {"段落": []}, feedback, *([FIXED, ACCEPT] if added else [])):
                answer = run(req, "offline", local_read=read)
            self.assertEqual(answer["numbers"], [2] if added else [])
            self.assertFalse(rows)

    def test_tool_messages_are_correlated_and_results_reach_synthesis(self):
        tasks = [{"tool_calls": [call("search_document", query="生命周期")]},
                 {"tool_calls": [call("read_passages", anchor_ids=[77])]}]
        calls = []
        def read(name, arguments):
            calls.append((name, arguments))
            if arguments.get("query") == "上传":
                return {"items": []}
            if name == "search_document":
                return {"items": [{"anchor_id": 77}]}
            return {"items": [{"anchor_id": 77, "reading_order": 7, "normalized_text": CLEAN}]}

        events = []
        marker = event_sink.set(lambda name, data: events.append((name, data)))
        try:
            with self.replies(ROUTE, *tasks, FIXED, ACCEPT) as sent, patch("agent.document_tools.urlopen") as http:
                def document(req, **kwargs):
                    data = json.loads(req.data)
                    self.assertEqual(data["context_id"], "private-grant")
                    return BytesIO(json.dumps(dict(read(data["tool"], data["arguments"]), remaining_characters=20000)).encode())
                http.side_effect = document
                result = answer_reading_question(request(), "private-token")
        finally:
            event_sink.reset(marker)
        self.assertEqual([n for n, _ in calls], ["search_document", "search_document", "read_passages"])
        self.assertEqual(result["numbers"], [1])
        self.assertEqual(sent[2]["messages"][-1]["tool_call_id"], "call-search_document")
        self.assertEqual(sent[2]["messages"][-1]["role"], "tool")
        self.assertIn("77", sent[2]["messages"][-1]["content"])
        self.assertEqual([e["text"] for n, e in events if n == "preview"][-1], CLEAN)
        self.assertTrue(any(n == "progress" and d["stage"] == "read_passages" for n, d in events))
        self.assertNotIn("private-grant", str(events))
        self.assertNotIn("tool_call_id", str(events))

    def test_review_can_acquire_new_evidence_without_changing_the_grant(self):
        first = [{"anchor_id": 11, "reading_order": 1, "normalized_text": COPY}]
        extra = {"anchor_id": 55, "reading_order": 8, "normalized_text": CLEAN}
        with self.replies(ROUTE, DRAFT, REJECT, FIXED, ACCEPT) as sent, \
             patch("agent.reading_assistant.research", return_value=(first, "retrieval")), \
             patch("agent.document_tools.urlopen") as http:
            http.side_effect = lambda *a, **kw: BytesIO(json.dumps({"items": [extra], "remaining_characters": 15000}).encode())
            answer = answer_reading_question(request(), "private-token")
            self.assertEqual(http.call_count, 2)
            for req in http.call_args_list:
                self.assertEqual(json.loads(req.args[0].data)["context_id"], "private-grant")
            self.assertEqual(json.loads(http.call_args_list[0].args[0].data)["arguments"]["query"], "临时文件")
        self.assertNotIn(CLEAN, sent[1]["messages"][1]["content"])
        self.assertIn(CLEAN, sent[3]["messages"][1]["content"])
        self.assertEqual(answer["numbers"], [2])
        self.assertEqual(answer["sources"][1]["anchor"], 55)
        self.assertNotIn("永远", answer["body"])

    def test_local_retry_and_denied_retry(self):
        local = [([{"role": "原文", "text": text, "anchor": i}], "retrieval", None, None)
                 for i, text in enumerate([COPY, CLEAN])]
        queries = []
        def read(plan):
            queries.append(plan.document_query)
            return local.pop(0)
        with self.replies(ROUTE, DRAFT, REJECT, FIXED, ACCEPT):
            answer = run(request(), "offline", local_read=read)
        self.assertEqual(queries, ["上传", "临时文件"])
        self.assertEqual(answer["numbers"], [2])
        req = request()
        req.selection = SimpleNamespace(first=1, last=1, quote=COPY)
        with self.replies(dict(ROUTE, 仅限选区=True), DRAFT, REJECT,
                          {"段落": [{"正文": COPY, "原文依据": [COPY]}]}, ACCEPT), \
                patch("agent.document_tools.urlopen") as http:
            answer_reading_question(req, "private-token")
            http.assert_not_called()

    def test_expired_grant_stops_repair_before_a_second_draft(self):
        first = [{"anchor_id": 11, "reading_order": 1, "normalized_text": COPY}]
        denied = HTTPError("http://localhost", 403, "expired", {}, None)
        with self.replies(ROUTE, DRAFT, REJECT), \
             patch("agent.reading_assistant.research", return_value=(first, "retrieval")), \
             patch("agent.document_tools.urlopen", side_effect=denied) as http:
            with self.assertRaisesRegex(ModelError, "授权已失效"):
                answer_reading_question(request(), "private-token")
            http.assert_called_once()

    def test_failed_rewrite_keeps_verified_paragraph_at_original_anchor(self):
        first = [{"anchor_id": 11, "reading_order": 1, "normalized_text": COPY}]
        extra = {"anchor_id": 55, "reading_order": 8, "normalized_text": CLEAN}
        draft = {"段落": [{"正文": COPY, "原文依据": [COPY]}, *DRAFT["段落"]]}
        with self.replies(ROUTE, draft, dict(REJECT, 退回=[2]), {"段落": "格式错误"}), \
             patch("agent.reading_assistant.research", return_value=(first, "retrieval")), \
             patch("agent.document_tools.urlopen") as http:
            http.side_effect = lambda *a, **kw: BytesIO(json.dumps({"items": [extra], "remaining_characters": 15000}).encode())
            answer = answer_reading_question(request(), "private-token")
        self.assertEqual(answer["numbers"], [1])
        self.assertEqual(answer["sources"][0]["anchor"], 11)
        self.assertIn(COPY, answer["body"])
        self.assertNotIn("永远", answer["body"])

    def test_bounded_rejection_and_no_external_retry(self):
        first = [{"anchor_id": 11, "reading_order": 1, "normalized_text": COPY}]
        with self.replies(ROUTE, DRAFT, REJECT, DRAFT, REJECT, {"通用解释": "无法确认。"}), \
             patch("agent.reading_assistant.research", return_value=(first, "retrieval")), \
             patch("agent.document_tools.DocumentTools.call", side_effect=ValueError("budget")) as lookup, \
             patch("agent.reading_assistant.search_web") as web:
            answer = answer_reading_question(request(), "private-token")
        self.assertEqual(lookup.call_count, 1)
        web.assert_not_called()
        self.assertNotIn("永远", answer["body"])

    def test_stream_requires_finish_and_only_metadata_is_traced(self):
        private = "私有标记"
        for stop in ("stop", None, "length"):
            with self.subTest(stop=stop), TemporaryDirectory() as folder:
                marker = event_sink.set(lambda *a: None)
                try:
                    with trace.request("agent", "stream", folder=Path(folder)), \
                         patch.object(httpx2.Client, "send",
                                      lambda _, req, **kw: response(req, {"回答": private}, stop=stop)):
                        def invoke():
                            return request_explanation([{"role": "user", "content": private}], "offline",
                                                       preview_fields=("回答",))
                        if stop == "stop":
                            self.assertIn(private, invoke())
                        else:
                            with self.assertRaises(ModelError):
                                invoke()
                finally:
                    event_sink.reset(marker)
                log = next(Path(folder).glob("*.jsonl")).read_text()
                self.assertNotIn(private, log)
                if stop == "stop":
                    usage = next(row for row in map(json.loads, log.splitlines()) if row["event"] == "model")
                    self.assertEqual((usage["input_tokens"], usage["output_tokens"]), (21, 5))

    def test_transport_error_is_not_replayed_on_another_engine(self):
        for code, match in [(401, "密钥"), (429, "限流")]:
            with self.subTest(code=code), patch.object(httpx2.Client, "send",
                     side_effect=lambda req, **kw: httpx2.Response(code, request=req, json={"error": "hidden"})) as send, \
                 patch("explanation.open_deepseek") as native:
                with self.assertRaisesRegex(ModelError, match):
                    request_explanation([{"role": "user", "content": "sample"}], "offline")
                send.assert_called_once()
                native.assert_not_called()

    def test_parallel_invocations_keep_context_isolated(self):
        def simulate(client, req, **kwargs):
            data = json.loads(req.content)
            if len(data["messages"]) == 2 and "来源限制" in data["messages"][1]["content"]:
                return response(req, dict(ROUTE, 原文="不用", 需要复核=False))
            name = json.loads(data["messages"][1]["content"])["读者档案"]["称呼"]
            return response(req, {"段落": [{"正文": name}]})
        def ask(name):
            req = request()
            req.preferred_name = name
            return answer_reading_question(req, "private-token")["body"]
        with patch.object(httpx2.Client, "send", simulate), ThreadPoolExecutor(2) as pool:
            self.assertEqual(list(pool.map(ask, ["甲", "乙"])), ["甲", "乙"])
