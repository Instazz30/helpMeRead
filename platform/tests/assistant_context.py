"""Deterministic checks for routing and compression fallback."""

import json
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import patch

from agent.conversation import conversation_context, recall_conversation
from agent.reading_assistant import ReadingPlan, format_answer, route
from explanation import INSUFFICIENT_EVIDENCE, ModelError


class AssistantContextTests(TestCase):
    @patch("agent.reading_assistant.request_explanation")
    def test_explicit_topic_switch_ignores_an_attached_selection(self, generate):
        question = SimpleNamespace(question="和本文无关，解释光合作用，不用联网。", selection=SimpleNamespace(quote="私人选区"))
        generate.return_value = json.dumps({"原文": "必需", "通用解释": False, "原文检索词": "光合作用", "网页检索词": "photosynthesis"})
        plan = route(question, [], "", "test")
        self.assertFalse(plan.document)
        self.assertTrue(plan.knowledge)
        self.assertEqual(plan.web_query, "")
        self.assertNotIn("私人选区", generate.call_args.args[0][1]["content"])

    def test_optional_document_can_be_skipped_without_a_disclaimer(self):
        body, links, mode = format_answer(json.dumps({"通用解释": "可以用一个生活例子说明。"}),
                                          [], [], ReadingPlan(True, knowledge=True), "retrieval")
        self.assertEqual((body, links, mode), ("可以用一个生活例子说明。", [], "knowledge"))

    @patch("agent.reading_assistant.request_explanation")
    def test_external_document_reference_does_not_mean_the_open_document(self, generate):
        question = SimpleNamespace(question="查 Python 官方文档中的 sum 参数说明。", selection=None)
        generate.return_value = json.dumps({"原文": "不用", "通用解释": False, "原文检索词": "", "网页检索词": "sum site:docs.python.org"})
        plan = route(question, [], "", "test")
        self.assertFalse(plan.document)
        self.assertEqual(plan.web_query, "sum site:docs.python.org")

    @patch("agent.reading_assistant.request_explanation")
    def test_normal_follow_up_can_check_recent_document_evidence(self, generate):
        question = SimpleNamespace(question="reporter 的作用是什么？", selection=None)
        generate.return_value = json.dumps({"原文": "必需", "通用解释": False, "会话回顾": False, "承接上轮": True,
                                            "原文检索词": "reporter", "网页检索词": ""})
        history = [{"question": "reporter 如何发送通知？", "answer": "通过事件流发送。[S1]", "quote": ""}]
        plan = route(question, history, "", "test")
        self.assertTrue(plan.document)
        self.assertFalse(plan.recall)
        self.assertTrue(json.loads(generate.call_args.args[0][1]["content"])["上轮有原文引用"])
        generate.return_value = json.dumps({"原文":"不用","会话回顾":True,"通用解释":False,"原文检索词":"","网页检索词":""})
        question.question = "reporter 的作用是什么？只复述我之前的说法。"
        memory = route(question, history, "", "test")
        self.assertTrue(memory.recall_only)
        self.assertFalse(memory.document)

    def test_document_only_without_evidence_keeps_its_scope(self):
        body, links, mode = format_answer("{}", [], [], ReadingPlan(True, require_document=True), "retrieval")
        self.assertEqual((body, links, mode), (INSUFFICIENT_EVIDENCE, [], "retrieval"))

    def test_selection_explanation_requires_grounding_when_it_answers_about_the_code(self):
        sources = [{"text": "average = total / count", "role": "选中的文字"}]
        plan = ReadingPlan(True, knowledge=True, require_document=True)
        with self.assertRaisesRegex(ModelError, "请先结合选区回答"):
            format_answer(json.dumps({"通用解释": "计算平均值。"}), sources, [], plan, "selection")
        body, _, mode = format_answer(json.dumps({"原文回答": "计算平均值。", "原文依据": [sources[0]["text"]]}),
                                      sources, [], plan, "selection")
        self.assertEqual(mode, "selection")
        self.assertIn("[S1]", body)

    @patch("agent.reading_assistant.request_explanation")
    @patch("agent.conversation.request_explanation", return_value='{"回答":"银杉-37Q"}')
    def test_recalling_an_early_turn_uses_the_summary(self, recall, router):
        question = "我第一轮让你记住的讨论代号是什么？只回复代号。"
        summary = "用户的讨论代号是银杉-37Q"
        router.return_value = json.dumps({"原文":"不用","通用解释":False,"会话回顾":True,"原文检索词":"","网页检索词":""})
        plan = route(SimpleNamespace(question=question, selection=None), [], summary, "test")
        self.assertTrue(plan.recall)
        self.assertFalse(plan.document)
        router.assert_called_once()
        self.assertEqual(recall_conversation(question, [], summary, "test"), "银杉-37Q")
        self.assertIn(summary, recall.call_args.args[0][1]["content"])

    @patch("agent.reading_assistant.request_explanation")
    def test_new_memory_is_a_statement_not_a_recall_request(self, generate):
        request = SimpleNamespace(question="请记住我的讨论代号是银杉-37Q。只需确认。", selection=None)
        generate.return_value = json.dumps({"原文":"不用","通用解释":True,"会话回顾":False,"原文检索词":"","网页检索词":""})
        plan = route(request, [], "", "test")
        self.assertTrue(plan.knowledge)
        self.assertFalse(plan.document or plan.recall)
        generate.assert_called_once()

    @patch("agent.conversation.request_explanation", side_effect=ModelError("Model timed out"))
    def test_failed_compaction_keeps_the_checkpoint_and_recent_turns(self, _):
        def turn(question):
            return SimpleNamespace(model_dump=lambda: {"question": question, "answer": "已记录", "quote": ""})

        request = SimpleNamespace(memory_summary="已保存的用户偏好", history=[turn("当前问题")],
                                  older_history=[turn("第一轮"), turn("第二轮"), turn("第三轮")])
        summary, history, checkpoint = conversation_context(request, "test")
        self.assertEqual(summary, request.memory_summary)
        self.assertEqual([row["question"] for row in history], ["第二轮", "第三轮", "当前问题"])
        self.assertIsNone(checkpoint)

    @patch("agent.conversation.request_explanation", return_value='{"摘要":"代号银杉-37Q [S1]"}')
    def test_compaction_keeps_conversation_details_without_old_citation_markers(self, _):
        request = SimpleNamespace(memory_summary="", history=[], older_history=[
            SimpleNamespace(model_dump=lambda: {"question": "代号银杉-37Q", "answer": "明白", "quote": ""}),
        ])
        summary, _, checkpoint = conversation_context(request, "test")
        self.assertEqual(summary, "代号银杉-37Q")
        self.assertEqual(checkpoint, summary)
