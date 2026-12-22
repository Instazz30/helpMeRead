"""Offline coverage for grounded answers, explanations and public lookup."""
import json
import sqlite3
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import patch

import reader
from agent.reading_assistant import answer_reading_question, WEB_UNAVAILABLE
from explanation import INSUFFICIENT_EVIDENCE, ModelError

QUOTE = "连接管理器按 thread_id 查找连接。"
WHY = "为什么会出现同一个 thread_id 的情况？"
EXAMPLE = "一种可能是同一会话断线重连。例如第一次和第二次连接都属于会话 A。"
WEB = {"title": "示例协议", "url": "https://example.org/sessions", "text": "会话可重连。"}
ROUTE = {"原文": "必需", "通用解释": True, "原文检索词": "thread_id", "网页检索词": ""}


class SupplementTests(TestCase):
    def setUp(self):
        self.model = self.enter_mock("agent.reading_assistant.request_explanation")
        self.enter_mock("agent.reading_assistant.api_key", return_value="offline")
        self.search = self.enter_mock("agent.reading_assistant.search_web", return_value=[WEB])
        self.research = self.enter_mock("agent.reading_assistant.research",
            return_value=([{"normalized_text": QUOTE, "anchor_id": 4, "reading_order": 1}], "selection"))

    def enter_mock(self, name, **kwargs):
        mock = patch(name, **kwargs)
        self.addCleanup(mock.stop)
        return mock.start()

    def responses(self, *values):
        self.model.side_effect = [json.dumps(item, ensure_ascii=False) if isinstance(item, dict) else item for item in values]

    def ask(self, question=WHY, selected=True):
        request = SimpleNamespace(question=question, history=[], older_history=[], memory_summary="", learning=None,
            document=SimpleNamespace(paragraphs=5),
            selection=SimpleNamespace(quote=QUOTE, first=1, last=1) if selected else None)
        return answer_reading_question(request, "offline")

    def test_why_can_go_beyond_the_selected_fact(self):
        self.responses(ROUTE, {"原文回答": "这里的键是 thread_id。", "原文依据": [QUOTE], "通用解释": EXAMPLE})
        answer = self.ask()
        self.assertEqual(answer["numbers"], [1])
        self.assertIn("[S1]", answer["body"])
        self.assertIn(EXAMPLE, answer["body"])
        self.assertEqual(self.model.call_count, 2)
        self.search.assert_not_called()

    def test_question_about_identifier_uses_model_selected_evidence(self):
        self.responses(dict(ROUTE, 原文="必需"), {"原文回答":"连接由标识定位。", "原文依据":[QUOTE], "通用解释":EXAMPLE})
        answer = self.ask("为什么会出现同一个 threadId 的情况？")
        self.assertEqual(answer["numbers"], [1])
        self.assertIn(EXAMPLE, answer["body"])
        self.research.assert_called_once()

    def test_selection_with_no_matching_quote_recovers_only_independent_explanation(self):
        invalid = {"原文回答": "本文断言该连接被重用了。", "原文依据": ["不存在的句子"], "通用解释": EXAMPLE}
        self.responses(ROUTE, invalid, invalid)
        result = self.ask()
        self.assertEqual(result["context_mode"], "knowledge")
        self.assertEqual(result["numbers"], [])
        self.assertIn(EXAMPLE, result["body"])
        self.assertNotIn("本文断言", result["body"])
        self.assertNotIn("[S", result["body"])
        self.assertIn(QUOTE, self.model.call_args.args[0][1]["content"])

    def test_explain_button_can_recover_without_a_citation(self):
        self.responses(ROUTE, {"原文回答": "错误", "原文依据": []}, {"通用解释": EXAMPLE})
        result = self.ask("解释这段原文")
        self.assertIn(EXAMPLE, result["body"])
        self.assertEqual(result["numbers"], [])

    def test_unrelated_question_skips_reading_and_search(self):
        self.responses(ROUTE, {"通用解释": "散射。"})
        result = self.ask("与本文无关，不用联网，天空为什么是蓝色？")
        self.assertEqual(result["body"], "散射。")
        self.research.assert_not_called()
        self.search.assert_not_called()
        self.assertNotIn(QUOTE, str(self.model.call_args))

    def test_no_hits_still_answer_with_general_knowledge(self):
        self.research.return_value = ([], "retrieval")
        self.responses(ROUTE, {"通用解释": EXAMPLE})
        result = self.ask(selected=False)
        self.assertEqual(result["context_mode"], "knowledge")
        self.assertIn(EXAMPLE, result["body"])
        self.assertFalse(result["numbers"])

    def test_strict_scope_does_not_search_or_use_knowledge(self):
        self.responses(dict(ROUTE, 通用解释=True, 网页检索词="sessions"), {"通用解释": EXAMPLE}, {})
        result = self.ask("请仅根据本文回答，作者说重复的原因是什么？")
        self.search.assert_not_called()
        self.assertEqual(result["body"], INSUFFICIENT_EVIDENCE)
        self.assertFalse(result["numbers"])

    def test_selection_only_never_reads_surrounding_material(self):
        self.responses(dict(ROUTE, 网页检索词="session"), {"原文回答": "查找连接。", "原文依据": [QUOTE]}, ROUTE)
        answer = self.ask("只根据选区，解释这个变量。")
        self.research.assert_not_called()
        self.search.assert_not_called()
        self.assertEqual(answer["numbers"], [1])
        self.assertEqual([s["text"] for s in answer["sources"]], [QUOTE])
        with self.assertRaisesRegex(ValueError, "划选"):
            self.ask("只根据选区，解释这个变量。", selected=False)

    @patch("agent.reading_assistant.search_reference")
    @patch("agent.reading_assistant.document_materials")
    def test_short_followup_stays_offline(self, materials, lookup):
        materials.return_value = ([{"text": QUOTE, "role": "选中的文字"}], "selection", "os.path.join",
                                  ("os.path.join", "docs.python.org"))
        self.responses(dict(ROUTE, 承接上轮=True), {"原文回答": "解释", "原文依据": [QUOTE]})
        self.ask("为什么")
        lookup.assert_not_called()
        self.search.assert_not_called()

    def test_general_knowledge_does_not_replace_requested_current_verification(self):
        self.search.return_value = None
        self.responses(dict(ROUTE, 原文="不用", 网页检索词="latest status", 通用解释=False))
        result = self.ask("请联网核实今天的服务状态", selected=False)
        self.assertEqual(result["body"], WEB_UNAVAILABLE)
        self.assertFalse(result["web_sources"])

    def test_public_search_failure_still_allows_explanation_of_the_mechanism(self):
        self.search.return_value = None
        self.research.return_value = ([], "retrieval")
        self.responses(dict(ROUTE, 网页检索词="session reconnection"), {"通用解释": EXAMPLE})
        result = self.ask("查阅公开资料，解释为什么连接可能使用相同的标识", selected=False)
        self.assertIn(EXAMPLE, result["body"])
        self.assertIn(WEB_UNAVAILABLE, result["body"])
        self.assertEqual(result["context_mode"], "knowledge")
        self.assertFalse(result["web_sources"])

    def test_web_result_survives_invalid_local_response(self):
        result = {"原文回答": "错误[S9]", "原文依据": [QUOTE], "网页回答": "协议允许重连。", "网页依据": [1]}
        self.responses(dict(ROUTE, 网页检索词="session reconnection"), result, result)
        answer = self.ask("结合这段原文查官方资料解释重连")
        self.search.assert_called_once_with("session reconnection", "offline")
        self.assertNotIn("错误", answer["body"])
        self.assertIn("[W1]", answer["body"])
        self.assertEqual(answer["web_sources"][0]["url"], WEB["url"])
        self.assertEqual(answer["context_mode"], "web")

    def test_bad_web_reference_cannot_erase_verified_document(self):
        invalid = {"原文回答": "按标识查找连接。", "原文依据": [QUOTE], "网页回答": "错误", "网页依据": [99]}
        self.responses(dict(ROUTE, 网页检索词="session"), invalid, {})
        answer = self.ask()
        self.assertIn("[S1]", answer["body"])
        self.assertNotIn("错误", answer["body"])
        self.assertFalse(answer["web_sources"])

    def test_explicit_no_network_and_unavailable_web(self):
        self.responses(dict(ROUTE, 网页检索词="session"), {"通用解释": EXAMPLE})
        self.research.return_value = ([], "retrieval")
        self.assertIn(EXAMPLE, self.ask(WHY + "不用联网", selected=False)["body"])
        self.search.assert_not_called()
        self.search.return_value = None
        self.responses(dict(ROUTE, 网页检索词="session", 通用解释=True), {"通用解释": EXAMPLE})
        answer = self.ask(WHY + "查证公开资料", selected=False)
        self.assertIn(WEB_UNAVAILABLE, answer["body"])
        self.assertIn(EXAMPLE, answer["body"])
        self.assertFalse(answer["web_sources"])

    @patch("agent.reading_assistant.search_reference", return_value=[WEB])
    @patch("agent.reading_assistant.document_materials")
    def test_known_public_api_gets_official_material_when_useful(self, materials, lookup):
        api = ("json.loads", "docs.python.org")
        materials.return_value = ([{"text":"json.loads(config)", "role":"选中的文字"}], "selection", api[0], api)
        self.responses(dict(ROUTE, 查接口文档=True), {"原文回答":"调用了解析函数。", "原文依据":["json.loads(config)"],
                        "网页回答":"解析 JSON 文本。", "网页依据":[1]})
        answer = self.ask("解释这段原文")
        lookup.assert_called_once_with(api, "offline")
        self.assertIn("[S1]", answer["body"])
        self.assertIn("[W1]", answer["body"])

    def test_provider_failure_is_not_an_evidence_error(self):
        self.responses(ROUTE, ModelError("模型服务未连接"))
        with self.assertRaisesRegex(ModelError, "模型服务未连接"):
            self.ask()
        self.assertEqual(self.model.call_count, 2)

    @patch("agent.reading_assistant.search_reference")
    @patch("agent.reading_assistant.document_materials")
    def test_network_opt_out_applies_to_api_and_model_queries(self, materials, lookup):
        materials.return_value = ([{"text": QUOTE, "role": "选中的文字"}], "selection", "os.path.join",
                                  ("os.path.join", "docs.python.org"))
        for restriction in ("不要搜索", "不要使用网络", "不要查外部资料", "不要访问互联网", "no web search"):
            with self.subTest(restriction=restriction):
                for query in ("", "python paths"):
                    self.responses(dict(ROUTE, 网页检索词=query, 查接口文档=True), {"原文回答": "解释", "原文依据": [QUOTE]})
                    self.ask(restriction + "，解释这段代码")
        lookup.assert_not_called()
        self.search.assert_not_called()

    def test_generated_private_search_terms_never_reach_search(self):
        for query in (QUOTE, "内部代号 CUSTOMER_X89", "window.CUSTOMER_X89", "test@example.invalid",
                      "http://192.168.0.2/login", "sk-1234567890abcdef1234567890"):
            with self.subTest(query=query):
                self.responses(dict(ROUTE, 网页检索词=query), {"原文回答":"按标识查找。","原文依据":[QUOTE]})
                answer = self.ask()
                self.assertIn("[S1]", answer["body"])
                self.search.assert_not_called()

    @patch("agent.reading_assistant.search_reference", return_value=[])
    @patch("agent.reading_assistant.document_materials")
    def test_auto_lookup_does_not_send_private_member_names(self, materials, lookup):
        name = "window.CUSTOMER_X89"
        materials.return_value = ([{"text":QUOTE,"role":"选中的文字"}], "selection", name, (name,"developer.mozilla.org"))
        self.responses(dict(ROUTE, 查接口文档=True), {"原文回答":"按标识查找。","原文依据":[QUOTE]})
        self.ask("解释这段原文")
        lookup.assert_called_once()
        self.assertNotIn("CUSTOMER_X89", str(lookup.call_args_list))

    def test_verified_section_survives_repair_timeout(self):
        self.responses(ROUTE, {"原文回答": "按标识查找。", "原文依据": [QUOTE], "网页回答":"错误[W7]"},
                       ModelError("等待超时"))
        answer = self.ask()
        self.assertEqual(answer["numbers"], [1])
        self.assertNotIn("错误", answer["body"])

    def test_two_bad_citations_trigger_fresh_uncited_explanation(self):
        bad = {"原文回答": "未经核对的说法[S8]", "原文依据": ["不存在"]}
        self.responses(ROUTE, bad, bad, {"通用解释": EXAMPLE})
        result = self.ask()
        self.assertIn(EXAMPLE, result["body"])
        self.assertNotIn("未经核对", str(self.model.call_args))
        self.assertNotIn("[S8]", result["body"])
        self.assertEqual((result["context_mode"], result["numbers"]), ("knowledge", []))
        self.assertIn(QUOTE, self.model.call_args.args[0][1]["content"])

    def test_fallback_cannot_synthesize_its_own_sources(self):
        bad = {"原文回答": "未经核对的说法", "原文依据": ["不存在"]}
        self.responses(ROUTE, bad, bad, {"通用解释": "错误[S1][W1]"})
        result = self.ask()
        self.assertNotIn("错误", result["body"])
        self.assertEqual(result["numbers"], [])
        self.assertFalse(result["web_sources"])

    def test_short_followup_after_supplement_uses_selection(self):
        turn = {"question": WHY, "quote": QUOTE, "answer": "### 补充解释\n\n" + EXAMPLE}
        request = SimpleNamespace(question="还是没理解", history=[SimpleNamespace(model_dump=lambda: turn)],
            older_history=[], memory_summary="", learning=None, document=SimpleNamespace(paragraphs=5), selection=None)
        self.responses(dict(ROUTE, 承接上轮=True, 原文检索词=""), {"原文回答": "按标识找连接。", "原文依据": [QUOTE]})
        answer = answer_reading_question(request, "offline")
        self.assertEqual(answer["numbers"], [1])
        self.assertEqual(self.research.call_args.kwargs["query"], QUOTE)
        self.search.assert_not_called()

    def test_negated_document_only_allows_supplement(self):
        self.responses(ROUTE, {"原文回答": "标识用于找连接。", "原文依据": [QUOTE], "通用解释": EXAMPLE})
        self.assertIn(EXAMPLE, self.ask("不要只根据原文，解释这段代码。")["body"])

    @patch("reader.api_key", return_value="offline")
    def test_sqlite_selection_persists_without_fabricated_citation(self, _):
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        db.row_factory = sqlite3.Row
        db.executescript((reader.ROOT / "schema.sql").read_text())
        reader.init_threads(db)
        digest = "b"*64
        db.execute("INSERT INTO documents VALUES(1,?,?,?)", (digest, "test.md", "test.md"))
        db.execute("INSERT INTO document_parses VALUES(1,1,?)", (reader.FORMATS["md"][1],))
        db.execute("INSERT INTO text_items VALUES(1,1,0,?,?)", (QUOTE, len(QUOTE)))
        reader.index_paragraphs(db, 1, [(1, 0, QUOTE, len(QUOTE))], [], [])
        server = SimpleNamespace(sample_hash=digest)
        data = {"parse_id":1, "sha256":digest, "question":WHY}
        part = dict(page_no=1, item_no=0, start16=0, end16=len(QUOTE))
        self.responses(ROUTE, {"通用解释": EXAMPLE}, {"通用解释": EXAMPLE})
        answer = reader.ask_document(db, dict(data, parts=[part]), server)
        self.assertEqual(answer["quoted_text"], QUOTE)
        self.assertEqual(answer["context_mode"], "knowledge")
        self.assertIsNotNone(answer["selection_anchor_id"])
        self.assertIn(EXAMPLE, db.execute("SELECT body FROM answers").fetchone()[0])
        self.assertEqual(db.execute("SELECT COUNT(*) FROM citations").fetchone()[0], 0)
        self.responses(dict(ROUTE, 承接上轮=True), {"原文回答": "查找连接。", "原文依据": [QUOTE], "通用解释": EXAMPLE})
        follow = reader.ask_document(db, dict(data, question="再举个例子", history=[answer["answer_id"]],
                                     selection_anchor_id=answer["selection_anchor_id"]), server)
        self.assertIn("[S1]", follow["explanation"])
        self.assertEqual(reader.read_citation(db, follow["answer_id"], 1, target_parse=1)["quoted_text"], QUOTE)
        self.assertEqual(db.execute("SELECT COUNT(*) FROM selections").fetchone()[0], 1)
