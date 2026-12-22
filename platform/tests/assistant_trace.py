"""No network, real accounts or provider credentials are needed for these checks."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from io import BytesIO
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import patch

from agent import trace
from agent.reading_assistant import answer_reading_question
from assistant_events import event_sink
from explanation import request_explanation


class AssistantTraceTests(TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name) / "logs"
        env = patch.dict(os.environ, READER_AI_TRACE_DIR=str(self.folder), READER_AI_TRACE="1")
        env.start()
        self.addCleanup(env.stop)

    def rows(self):
        return [json.loads(line) for file in self.folder.glob("*.jsonl") for line in file.read_text().splitlines()]

    def ask(self, question, enabled="1", retry=False, model_recall=False):
        previous = {"question": "我叫小禾", "answer": "知道了", "quote": "私人摘录"}
        request = SimpleNamespace(question=question, history=[SimpleNamespace(model_dump=lambda: previous)],
                                  older_history=[], memory_summary="", selection=None)
        decision = {"原文": "不用", "通用解释": True, "原文检索词": "", "网页检索词": "",
                    "会话回顾": model_recall, "承接上轮": False, "关联历史": False}
        result = {"段落": [{"正文": "样例答复"}]}
        responses = [decision, {"段落": "bad"}, result] if retry else [decision, result]
        with patch("agent.reading_assistant.api_key", return_value="private-key"), \
             patch("agent.reading_assistant.request_explanation", side_effect=list(map(json.dumps, responses))) as llm, \
             patch("agent.conversation.request_explanation", return_value='{"回答":"小禾"}') as recall, \
             patch.dict(os.environ, READER_AI_TRACE=enabled), trace.request("agent", "answer"):
            answer = answer_reading_question(request, "private-token")
            return answer, llm.call_args_list, recall.call_args_list

    def test_recent_survives_unlinked_decision_and_retry_with_or_without_trace(self):
        original = self.ask("我叫什么", enabled="0", retry=True)
        self.assertFalse(self.folder.exists())
        traced = self.ask("我叫什么", retry=True)
        self.assertEqual(original, traced)
        rows = self.rows()
        router = next(r for r in rows if r["event"] == "router")
        self.assertFalse(router["model_recall"])
        self.assertFalse(router["linked"])
        self.assertEqual(router["candidates"], [0])
        selected = next(r for r in rows if r["event"] == "selection")
        self.assertEqual((selected["reason"], selected["dropped"], selected["kept"]), ("recent", [], [0]))
        self.assertEqual([r["turns"] for r in rows if r["event"] == "generation_input"], [1, 1])
        self.assertEqual(len([r for r in rows if r["event"] == "validation"]), 2)
        self.assertNotRegex(str(rows), "小禾|私人摘录|我叫什么|private-key|private-token|样例答复")

    def test_recall_keeps_turns_without_logging_text(self):
        answer, _, _ = self.ask("我叫什么", model_recall=True)
        self.assertEqual(answer["context_mode"], "memory")
        rows = self.rows()
        self.assertTrue(next(r["model_recall"] for r in rows if r["event"] == "router"))
        self.assertEqual(next(r["turns"] for r in rows if r["event"] == "recall_input"), 1)
        self.assertEqual(next(r["kept"] for r in rows if r["event"] == "selection"), [0])
        self.assertNotIn("小禾", str(rows))

    def test_unwritable_directory_and_model_error(self):
        self.folder.touch()
        with self.assertLogs("agent.trace", level="WARNING"), patch.object(trace, "_warned", False):
            self.assertEqual(self.ask("我叫什么")[0]["body"], "样例答复")
        self.folder.unlink()
        with self.assertRaisesRegex(ValueError, "PRIVATE"), trace.request("agent", "answer"):
            raise ValueError("PRIVATE")
        self.assertEqual(self.rows()[-1]["error"], "ValueError")
        self.assertNotIn("PRIVATE", str(self.rows()))

    def test_concurrent_traces_and_background_thread(self):
        def ask(index):
            with trace.request("agent", "stream", "bad-value") as tid:
                with ThreadPoolExecutor(1) as pool:
                    pool.submit(trace.background(trace.event), "test", index=index).result()
                return tid
        with ThreadPoolExecutor(4) as pool:
            ids = list(pool.map(ask, range(12)))
        self.assertEqual(len(set(ids)), 12)
        rows = self.rows()
        self.assertEqual(len(rows), 36)
        for index, tid in enumerate(ids):
            events = [row for row in rows if row["trace_id"] == tid]
            self.assertEqual([r["event"] for r in events], ["start", "test", "end"])
            self.assertEqual(events[1]["index"], index)

    @patch.dict(os.environ, AGENT_ENGINE="legacy")
    def test_provider_usage_in_json_and_stream_without_request_changes(self):
        for stream, usage in [(False, True), (True, True), (True, False)]:
            token = event_sink.set((lambda *args: None) if stream else None)
            try:
                result = {"choices": [{"delta" if stream else "message": {"content": "{}"}}]}
                if usage:
                    result["usage"] = {"prompt_tokens": 15, "completion_tokens": 4, "extra": "SECRET"}
                raw = json.dumps(result).encode()
                data = b"data: " + raw + b"\n\ndata: [DONE]\n\n" if stream else raw
                with trace.request("agent", "answer"), patch("explanation.open_deepseek", return_value=BytesIO(data)) as http:
                    self.assertEqual(request_explanation([], "SECRET", preview_fields=("回答",)), "{}")
                    self.assertNotIn("trace", str(http.call_args.args[0].data))
                    http.assert_called_once()
            finally:
                event_sink.reset(token)
        self.assertEqual([(r["input_tokens"], r["output_tokens"]) for r in self.rows() if r["event"] == "model"],
                         [(15, 4), (15, 4), (None, None)])
        self.assertNotIn("SECRET", str(self.rows()))

    def test_rotation_retention_and_unrelated_files(self):
        now = datetime.now(timezone.utc)
        trace._append(self.folder, "local", now-timedelta(days=15), b"old\n")
        unrelated = self.folder / "local-other.jsonl"
        unrelated.write_text("kept")
        with patch.object(trace, "_MAX_BYTES", 5):
            for i in range(16):
                trace._append(self.folder, "local", now + timedelta(seconds=i), b"1234\n")
        own = [p for p in self.folder.glob("local-*.jsonl") if p != unrelated]
        self.assertEqual(len(own), 14)
        self.assertTrue(all(p.read_bytes() == b"1234\n" for p in own))
        self.assertEqual(unrelated.read_text(), "kept")

    def test_report_maps_fallback_positions_and_skips_damaged_lines(self):
        from agent.trace_report import lookup
        with trace.request("agent", "answer") as tid:
            trace.event("history", ids=[11, 12], older_ids=[8, 9, 10])
            trace.event("window", fallback_turns=2)
            trace.event("selection", turns=4, kept=[0, 3], dropped=[1, 2])
            trace.event("saved", answer_id=13)
        with next(self.folder.glob("*.jsonl")).open("a") as output:
            output.write('{"incomplete":')
        rows = lookup(self.folder, answer_id=13)
        self.assertEqual(rows, lookup(self.folder, trace_id=tid))
        self.assertEqual(rows, lookup(self.folder))
        selected = next(r for r in rows if r["event"] == "selection")
        self.assertEqual(selected["kept_ids"], [9, 12])
        self.assertEqual(selected["dropped_ids"], [10, 11])
        self.assertEqual(lookup(self.folder, local=True), [])

    def test_local_turns_and_http_error_are_distinct(self):
        import reader
        from contextlib import closing
        from agent.trace_report import lookup
        with closing(reader.connect(":memory:")) as db:
            db.executescript((reader.ROOT / "schema.sql").read_text())
            reader.init_threads(db)
            digest = "a" * 64
            db.execute("INSERT INTO documents VALUES(1,?,?,?)", (digest, "sample.md", "sample.md"))
            db.execute("INSERT INTO document_parses VALUES(1,1,?)", (reader.FORMATS["md"][1],))
            old = reader.store_answer(db, 1, "我叫小禾", "好的", [], [], is_question=True)
            data = dict(parse_id=1, sha256=digest, question="我之前说过什么", history=[old], history_through=old)
            with trace.request("local", "ask"), patch("reader.api_key", return_value="test"), \
                 patch("agent.reading_assistant.request_explanation", return_value=json.dumps(
                     {"原文":"不用","通用解释":False,"会话回顾":True,"原文检索词":"","网页检索词":""})), \
                 patch("agent.conversation.request_explanation", return_value='{"回答":"小禾"}'):
                response = reader.ask_document(db, data, None)
                trace.local_response(200, response)
        rows = lookup(self.folder, local=True, answer_id=response["answer_id"])
        self.assertEqual(next(r["kept_ids"] for r in rows if r["event"] == "selection"), [old])
        self.assertNotIn("小禾", str(rows))
        with trace.request("local", "ask") as tid:
            trace.local_response(400, {"error": "SECRET"})
        failed = lookup(self.folder, local=True, trace_id=tid)
        self.assertEqual(failed[-1]["status"], "error")
        self.assertNotIn("SECRET", str(failed))
