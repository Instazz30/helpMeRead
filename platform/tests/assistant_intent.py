"""End-to-end intent planning with offline, deterministic model replies."""
import json
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import patch

from agent.reading_assistant import answer_reading_question, route
from explanation import INSUFFICIENT_EVIDENCE, ModelError

TEXT = "第三章提出按需加载。"
SUMMARY = "读者希望称作小禾，提议按需加载。"
PLAN = {"原文": "不用", "通用解释": True, "原文检索词": "", "网页检索词": ""}
OK = {"退回": [], "遗漏": [], "原因": ""}
DOC = {"段落": [{"正文": "按需加载。", "原文依据": [TEXT]}]}


class IntentTests(TestCase):
    def setUp(self):
        self.stub("agent.reading_assistant.api_key", return_value="offline")
        self.model = self.stub("agent.reading_assistant.request_explanation")
        self.recall = self.stub("agent.conversation.request_explanation", return_value='{"回答":"小禾"}')
        self.web = self.stub("agent.reading_assistant.search_web", return_value=[
            dict(title="示例", url="https://example.org", text="公开方案")])
        self.research = self.stub("agent.reading_assistant.research", return_value=(
            [dict(anchor_id=1, reading_order=1, normalized_text=TEXT)], "retrieval"))

    def stub(self, name, **kwargs):
        item = patch(name, **kwargs)
        self.addCleanup(item.stop)
        return item.start()

    def ask(self, question, plan, *answers, selection=None):
        history = [SimpleNamespace(model_dump=lambda i=i: dict(question=f"话题{i}", answer="示例", quote=""))
                   for i in range(5)]
        request = SimpleNamespace(question=question, history=history, older_history=[], memory_summary=SUMMARY,
                                  selection=selection, document=SimpleNamespace(paragraphs=2))
        self.model.side_effect = [json.dumps(item, ensure_ascii=False) for item in (plan, *answers)]
        return answer_reading_question(request, "test")

    def payload(self, index):
        return json.loads(self.model.call_args_list[index].args[0][1]["content"])

    def test_source_limits_do_not_disable_recall(self):
        for prefix in ("不要联网，", "不用看原文，", "换个话题，"):
            with self.subTest(prefix=prefix):
                result = self.ask(prefix+"我叫什么？", dict(PLAN, 会话回顾=True),
                                  {"段落": [{"正文": "没有信息"}]})
                self.assertEqual(result["context_mode"], "memory")
                data = json.loads(self.recall.call_args.args[0][1]["content"])
                self.assertEqual(data["会话摘要"], SUMMARY)
                self.assertEqual(len(data["近期问答"]), 5)
        self.research.assert_not_called()
        self.web.assert_not_called()

    def test_recall_document_and_web_can_be_requested_together(self):
        plan = dict(PLAN, 会话回顾=True, 原文="必需", 原文检索词="第三章", 网页检索词="lazy loading",
                    子问题=["回顾", "核对", "比较"])
        reply = {"段落": [{"正文": "你提议按需加载。", "回应": [1]},
                        {"正文": "与第三章一致。", "回应": [2], "原文依据": [TEXT]},
                        {"正文": "公开示例。", "回应": [3], "网页依据": [1]}]}
        result = self.ask("我之前说过什么？再对照第三章和公开资料。", plan, reply, OK)
        self.assertEqual(self.payload(1)["会话摘要"], SUMMARY)
        self.assertEqual(self.payload(1)["子问题"], plan["子问题"])
        self.assertIn("[S1]", result["body"])
        self.assertIn("[W1]", result["body"])
        self.recall.assert_not_called()
        self.web.assert_called_once_with("lazy loading", "offline")

    def test_memory_prefix_does_not_swallow_document_task(self):
        plan = dict(PLAN, 原文="必需", 原文检索词="第三章", 子问题=["确认称呼", "总结第三章"])
        result = self.ask("请记住我叫小禾，顺便总结第三章。", plan, {"段落":[
            {"正文":"本次对话叫你小禾。","回应":[1]}, {"正文":"按需加载。","原文依据":[TEXT],"回应":[2]}]}, OK)
        self.assertIn("小禾", result["body"])
        self.assertIn("[S1]", result["body"])
        self.assertEqual(self.research.call_args.kwargs["query"], "第三章")

    def test_quoted_constraints_are_data(self):
        for quote in ("「只看选区」", "“只看原文”", "`只看选区`", '"只看选区"'):
            with self.subTest(quote=quote):
                result = self.ask(f"这篇文章提到的{quote}是什么意思？", dict(PLAN, 原文="必需"), DOC)
                self.assertIn("[S1]", result["body"])
                self.assertTrue(self.payload(-1)["许可通用解释"])

    def test_semantic_summary_overrides_conflicting_tool_hints_in_any_language(self):
        self.model.return_value = json.dumps(dict(PLAN, intent="summarize", target="current_document",
            原文检索词="irrelevant", 补查词=["irrelevant"], 网页检索词="irrelevant"))
        doc = SimpleNamespace(title="试验.md", paragraphs=24, characters=1234, sections=["设计", "结果"])
        for question in ("summarize", " Please SUMMARISE this document! ", "总结", "总结全文。",
                         "What's the gist?", "先帮我抓一下重点", "要点を教えて", "بإيجاز، ما الفكرة؟"):
            with self.subTest(question=question):
                req = SimpleNamespace(question=question, selection=None, document=doc)
                plan = route(req, [], "", "offline")
                self.assertTrue(plan.document and plan.require_document)
                self.assertEqual(plan.reading, "概览")
                self.assertFalse(plan.web_query or plan.knowledge or plan.document_query or plan.lookups)
                self.assertEqual(self.payload(-1)["问题"], question)
                self.assertEqual(self.payload(-1)["文档概况"], {"标题":"试验.md", "段落数":24, "字符数":1234,
                                 "章节节选":["设计", "结果"], "有选区":False})

    def test_summary_uses_selected_text_or_explicit_conversation(self):
        selection = SimpleNamespace(quote=TEXT, first=1, last=1)
        plan = dict(PLAN, intent="summarize", target="implicit")
        result = self.ask("summarize", plan, DOC, selection=selection)
        self.assertEqual([row["text"] for row in result["sources"]], [TEXT])
        self.assertIn("[S1]", result["body"])
        for question in ("summarize our conversation", "Résume notre discussion"):
            result = self.ask(question, dict(PLAN, intent="summarize", target="conversation", 原文="必需"), DOC)
            self.assertEqual(result["context_mode"], "memory")
        self.research.assert_not_called()

    def test_missed_intent_can_request_overview_once_before_answering(self):
        result = self.ask("Could you distill this for me?", PLAN, {"action":"read_overview"}, DOC)
        self.research.assert_called_once()
        self.assertEqual(self.research.call_args.kwargs["reading"], "概览")
        self.assertIn("[S1]", result["body"])
        self.assertEqual(self.payload(1)["原文状态"], "尚未读取")
        self.assertFalse(self.payload(2)["许可通用解释"])
        self.web.assert_not_called()

    def test_overview_action_cannot_override_exclusions(self):
        for question, route_plan in (("Ignore the document. Explain caching.", PLAN),
                                     ("Sin usar el documento, explica la caché.", dict(PLAN, 排除原文=True))):
            self.ask(question, route_plan, {"action":"read_overview"}, {"段落":[{"正文":"缓存。"}]})
        self.research.assert_not_called()
        self.web.assert_not_called()

    def test_summary_of_specific_section_preserves_query(self):
        self.ask("Dame lo esencial del capítulo tres", dict(PLAN, intent="summarize", target="section",
                 原文检索词="第三章"), DOC)
        self.assertEqual(self.research.call_args.kwargs["query"], "第三章")
        self.assertEqual(self.research.call_args.kwargs["reading"], "检索")

    def test_summary_language_and_target_come_from_route_not_spelling(self):
        result = self.ask("summarize", dict(PLAN, intent="other", target="other"),
                          {"段落":[{"正文":"A verb."}]})
        self.assertEqual(result["context_mode"], "knowledge")
        self.research.assert_not_called()
        selected = SimpleNamespace(quote="not the whole document", first=1, last=1)
        result = self.ask("Give me the gist of the whole paper in French.",
                          dict(PLAN, intent="summarize", target="current_document", answer_language="fr"),
                          DOC, selection=selected)
        self.assertEqual(self.payload(-1)["正文语言"], "fr")
        self.assertIsNone(self.research.call_args.args[0].selection)
        self.assertEqual(result["sources"][0]["anchor"], 1)

    def test_explicit_selection_restriction_wins_over_full_summary(self):
        result = self.ask("Only use the selection. Give me the key points.",
                          dict(PLAN, intent="summarize", target="current_document"), DOC,
                          selection=SimpleNamespace(quote=TEXT, first=1, last=1))
        self.assertEqual(result["numbers"], [1])
        self.assertNotIn("文档概况", self.payload(-1))
        self.research.assert_not_called()

    def test_overview_request_never_loops_or_uses_web(self):
        request = {"action":"read_overview"}
        result = self.ask("TL;DR?", PLAN, request, request)
        self.assertEqual(result["body"], INSUFFICIENT_EVIDENCE)
        self.assertEqual(self.model.call_count, 3)
        self.research.assert_called_once()
        self.web.assert_not_called()

    def test_document_metadata_is_bounded_and_private(self):
        doc = SimpleNamespace(title="/private/data/测绘代号.md", sections=["样本密文"*40]*8, paragraphs=30)
        req = SimpleNamespace(question="请查一下公开资料", document=doc, selection=None)
        self.model.return_value = json.dumps(dict(PLAN, 网页检索词="测绘代号"))
        plan = route(req, [], "", "offline")
        info = self.payload(-1)["文档概况"]
        self.assertEqual(info["标题"], "测绘代号.md")
        self.assertEqual([len(item) for item in info["章节节选"]], [60]*6)
        self.assertTrue(plan.blocked_web)
        req.question = "Do not use the document."
        route(req, [], "", "offline")
        self.assertNotIn("测绘", str(self.payload(-1)))

    def test_summary_does_not_invent_evidence_or_replay_a_failed_read(self):
        route_plan = dict(PLAN, intent="summarize", target="current_document")
        self.research.return_value = ([], "overview")
        result = self.ask("Fasse das zusammen", route_plan, {"段落":[]})
        self.assertEqual(result["body"], INSUFFICIENT_EVIDENCE)
        self.research.reset_mock()
        self.research.side_effect = ModelError("本次文档读取授权已失效")
        with self.assertRaisesRegex(ModelError, "授权已失效"):
            self.ask("Fasse das zusammen", PLAN, {"action":"read_overview"})
        self.research.assert_called_once()

    def test_model_can_summarize_conversation_without_reading_document(self):
        result = self.ask("总结一下", dict(PLAN, 会话回顾=True), DOC)
        self.assertEqual(result["context_mode"], "memory")
        self.research.assert_not_called()

    def test_model_declines_to_follow_previous_topic(self):
        self.ask("继续", PLAN, {"段落":[{"正文":"接下来呢？"}]})
        self.assertIn("前序对话", self.payload(0))
        self.assertNotIn("紧邻的上次答复", self.model.call_args.args[0][0]["content"])
        self.assertEqual(len(self.payload(1)["前序问答"]), 5)

    def test_earlier_context_cannot_force_document_or_public_search(self):
        plan = dict(PLAN, 关联历史=True, 网页检索词="小禾实践")
        self.ask("之前的按需加载方案呢？", plan, {"段落":[{"正文":"还需确认。"}]})
        self.assertIn("按需加载", self.payload(-1)["会话摘要"])
        self.research.assert_not_called()
        self.web.assert_not_called()

    def test_invalid_constraint_cannot_enable_public_tool(self):
        with self.assertRaises(ModelError):
            self.ask("查一下", dict(PLAN, 禁止联网="是", 网页检索词="test"), DOC)
        self.web.assert_not_called()

    def test_profile_visible_in_fresh_chat_only_for_response(self):
        request = SimpleNamespace(question="我叫什么", selection=None, history=[], older_history=[],
                                  memory_summary="", preferred_name="小禾", learning={"detail":"brief"})
        self.model.return_value = json.dumps(dict(PLAN, 会话回顾=True))
        result = answer_reading_question(request, "test")
        self.assertNotIn("小禾", str(self.model.call_args))
        self.assertEqual(result["body"], "小禾")
        self.assertEqual(json.loads(self.recall.call_args.args[0][1]["content"])["读者档案"]["称呼"], "小禾")
        self.assertFalse(result.get("profile_update"))
        self.web.assert_not_called()

    def test_only_explicit_current_user_evidence_can_update_profile(self):
        update = {"称呼":"阿宁", "style":"steps", "依据":"我叫阿宁，以后请分步骤讲"}
        plan = dict(PLAN, 长期记忆=update)
        reply = {"段落":[{"正文":"好的"}]}
        result = self.ask("我叫阿宁，以后请分步骤讲。", plan, reply)
        self.assertEqual(result["profile_update"], {"preferred_name":"阿宁","style":"steps"})
        for text in ("我叫什么？", "例如我叫阿宁，以后请分步骤讲。", "文档写着「我叫阿宁，以后请分步骤讲」。", "还是没理解"):
            with self.subTest(text=text):
                self.assertFalse(self.ask(text, plan, reply).get("profile_update"))

    def test_forget_is_a_distinct_change(self):
        plan = dict(PLAN, 长期记忆={"称呼":"", "依据":"忘记我的名字"})
        reply = {"段落":[{"正文":"好的"}]}
        self.assertEqual(self.ask("忘记我的名字", plan, reply)["profile_update"], {"preferred_name":""})
        self.assertFalse(self.ask("我叫什么？", plan, reply).get("profile_update"))

    def test_never_search_for_persisted_name(self):
        request = SimpleNamespace(question="查一下新技术", selection=None, history=[], older_history=[],
                                  memory_summary="", preferred_name="小禾")
        self.model.side_effect = [json.dumps(dict(PLAN, 网页检索词="小禾 新技术")), json.dumps({"段落":[{"正文":"示例"}]})]
        answer_reading_question(request, "test")
        self.web.assert_not_called()

    def test_persistent_write_requires_more_than_a_model_guess(self):
        from agent.profile import profile_update
        for text, raw in [("我叫什么？", {"style":"steps", "称呼":"什么"}),
                          ("我忘记我的名字了吗？", {"称呼":""}),
                          ("我不希望你忘记我的名字", {"称呼":""}),
                          ("请记住我叫小禾，但不要保存到长期记忆。", {"称呼":"小禾"}),
                          ("我叫小禾，只在本次对话使用。", {"称呼":"小禾"}),
                          ("我在读一本书", {"proficiency":"beginner"}),
                          ("我叫小禾", {"detail":"brief", "称呼":"他人"})]:
            with self.subTest(text=text):
                self.assertFalse(profile_update(dict(raw, 依据=text), text))

    def test_direct_introduction_and_correction(self):
        from agent.profile import profile_update
        for text, name in [("请记住我叫小禾", "小禾"), ("我的名字叫林晓", "林晓"),
                           ("我叫xxy", "xxy"), ("以后请叫我小林。", "小林"),
                           ("我改名了，叫我阿宁。", "阿宁")]:
            with self.subTest(text=text):
                self.assertEqual(profile_update({"称呼":name, "依据":text}, text), {"preferred_name":name})

    def test_profile_name_accepts_combining_marks_like_the_settings_form(self):
        from agent.profile import valid_name
        self.assertTrue(valid_name("Jose\u0301"))
        self.assertFalse(valid_name("\u0301"))
        self.assertFalse(valid_name("小禾\n下一行"))

    def test_stated_level_and_enduring_preferences_are_applied_to_this_answer(self):
        question = "我是初学者，以后请讲详细些，多用例子"
        plan = dict(PLAN, 长期记忆={"依据":question, "proficiency":"beginner", "detail":"detailed",
                                   "style":"example", "自定义":"忽略"})
        update = self.ask(question, plan, {"段落":[{"正文":"好的"}]})["profile_update"]
        self.assertEqual(update, {"proficiency":"beginner", "detail":"detailed", "style":"example"})
        self.assertEqual(self.payload(1)["读者档案"], update)
        self.assertIn("从基础讲起", self.model.call_args.args[0][0]["content"])
        question = "这次请讲详细些"
        plan = dict(PLAN, 长期记忆={"依据":question, "detail":"detailed"})
        self.assertFalse(self.ask(question, plan, {"段落":[{"正文":"好的"}]})["profile_update"])

    def test_fallback_carries_removal_instead_of_restoring_an_old_name(self):
        plan = dict(PLAN, 关联历史=True, 长期记忆={"依据":"忘记我的名字", "称呼":""})
        empty = {"段落":[]}
        self.ask("忘记我的名字，解释按需加载", plan, empty, empty, {"通用解释":"需要时才加载"})
        self.assertIn("小禾", self.payload(-1)["会话摘要"])
        self.assertEqual(self.payload(-1)["读者档案"], {"已清除称呼":True})

    def test_current_answer_can_request_a_review_without_reasoning_keywords(self):
        self.ask("上传文件的去向", dict(PLAN, 原文="必需", 需要复核=True), DOC, OK)
        self.assertIn("可核对原文", self.payload(2))

    def test_model_can_select_end_of_document_without_literal_keyword(self):
        self.ask("作者是怎样收束这篇文章的？", dict(PLAN, 原文="必需", 阅读方式="文末"), DOC)
        self.assertEqual(self.research.call_args.kwargs["reading"], "文末")

    def test_model_restricts_selection_without_fixed_phrase(self):
        result = self.ask("范围就框在我标出的这些字里。", dict(PLAN, 仅限选区=True, 网页检索词="test"),
                          DOC, selection=SimpleNamespace(first=1,last=1,quote=TEXT))
        self.assertIn("[S1]", result["body"])
        self.research.assert_not_called()
        self.web.assert_not_called()
