"""Offline scenarios for the reading assistant's context and answer pipeline."""
import json
import sqlite3
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import patch

import reader
from agent.reading_assistant import answer_reading_question
from assistant_events import answer_preview
from explanation import INSUFFICIENT_EVIDENCE, ModelError

COPY = "任务启动时将上传文件复制到 output。"
PLAN = "后续可以补充定期清理。"
QUESTION = "那服务端会清理 output 吗？用户越来越多怎么办？"
ROUTE = {"原文": "必需", "通用解释": True, "原文检索词": "output", "网页检索词": "",
         "子问题": ["项目是否自动清理", "文件增长怎么办"], "补查词": ["定期清理"]}
OK = {"退回": [], "遗漏": [], "原因": ""}
FIRST = {"正文": "文章把清理列为后续工作，尚不能确认部署中会定期清理。", "原文依据": [PLAN], "回应": [1]}
SECOND = {"正文": "例如，临时文件可以过期，用户成果单独设置配额。", "回应": [2]}
ANSWER = {"段落": [FIRST, SECOND]}
OLD = {"question": "output 是什么", "answer": "会话的结果目录 [S9]", "quote": COPY}
OTHER = {"question": "join 的用法", "answer": "拼接字符串", "quote": ""}


class ContextManagerTests(TestCase):
    def setUp(self):
        self.stub("agent.reading_assistant.api_key", return_value="fake")
        self.stub("reader.api_key", return_value="fake")
        self.generate = self.stub("agent.reading_assistant.request_explanation")
        self.web = self.stub("agent.reading_assistant.search_web", return_value=[])
        self.research = self.stub("agent.reading_assistant.research",
            return_value=([{"anchor_id": i, "reading_order": i, "normalized_text": text}
                           for i, text in enumerate((COPY, PLAN), 1)], "retrieval"))

    def stub(self, path, **options):
        item = patch(path, **options)
        self.addCleanup(item.stop)
        return item.start()

    def respond(self, *items):
        self.generate.side_effect = [it if isinstance(it, Exception) else json.dumps(it, ensure_ascii=False)
                                     for it in items]

    def ask(self, question=QUESTION, history=(), memory="", selection=None):
        turns = [SimpleNamespace(model_dump=lambda row=row: dict(row)) for row in history]
        return answer_reading_question(SimpleNamespace(question=question, history=turns, older_history=[],
            memory_summary=memory, selection=selection, document=SimpleNamespace(paragraphs=2)), "test")

    def payload(self, index):
        return json.loads(self.generate.call_args_list[index].args[0][1]["content"])

    def test_recent_five_survive_negative_routing_without_triggering_retrieval(self):
        history = [dict(OTHER, question=f"话题{i}", answer=f"回答{i} [S3]", evidence_hint="定位提示")
                   for i in range(7)]
        history[2]["question"] = "我叫小禾"
        self.respond(dict(ROUTE, 原文="不用", 子问题=[], 会话回顾=False, 关联历史=False, 承接上轮=False),
                     {"段落":[{"正文":"小禾"}]})
        self.ask("我叫什么", history, "很早的摘要")
        expected = [turn["question"] for turn in history[-5:]]
        self.assertEqual([turn["问题"] for turn in self.payload(0)["前序对话"]], expected)
        self.assertEqual([turn["question"] for turn in self.payload(1)["前序问答"]], expected)
        self.assertEqual([turn["answer"] for turn in self.payload(1)["前序问答"]], [f"回答{i}" for i in range(2, 7)])
        self.assertNotRegex(str(self.payload(1)), "定位提示|很早的摘要")
        self.research.assert_not_called()
        self.web.assert_not_called()

    @patch("agent.conversation.request_explanation", return_value='{"回答":"小禾"}')
    def test_model_recall_without_keyword_or_link(self, recall):
        self.respond(dict(ROUTE, 原文="不用", 子问题=[], 会话回顾=True, 关联历史=False, 承接上轮=False),
                     {"段落":[{"正文":"未知"}]})
        history = [dict(OTHER, question="我叫小禾"), OTHER]
        result = self.ask("我叫什么", history)
        self.assertEqual(result["context_mode"], "memory")
        self.assertEqual(json.loads(recall.call_args.args[0][1]["content"])["近期问答"], history)
        self.research.assert_not_called()
        self.web.assert_not_called()

    @patch("explanation.api_key", return_value="fake")
    @patch("explanation.request_explanation")
    def test_selection_explanation_with_history_includes_five(self, generate, _):
        generate.return_value = json.dumps({"解读":"解释", "依据":[COPY]})
        turns = [dict(OTHER, question=str(i)) for i in range(6)]
        request = SimpleNamespace(question=None, learning=None, selection=SimpleNamespace(quote=COPY, first=1, last=1),
                                  history=[SimpleNamespace(model_dump=lambda row=row: row) for row in turns],
                                  older_history=[], memory_summary="", document=SimpleNamespace(paragraphs=2))
        answer_reading_question(request, "test")
        data = json.loads(generate.call_args.args[0][1]["content"])
        self.assertEqual(data["前序对话"], turns[-5:])

    def test_restart_as_part_of_a_technical_question_preserves_recent_turns(self):
        self.respond(dict(ROUTE, 原文="不用", 子问题=[]), {"段落":[{"正文":"好的"}]})
        self.ask("重新开始上传会怎样？", [OLD])
        self.assertIn("会话的结果目录", str(self.payload(1)["前序问答"]))

    def test_explicit_restart_excludes_history_for_current_answer(self):
        self.respond(dict(ROUTE, 原文="不用", 子问题=[]), {"段落":[{"正文":"好的"}]})
        self.ask("重新开始，解释 output", [OLD], "output 旧摘要")
        self.assertEqual(self.payload(0)["前序对话"], [])
        self.assertEqual(self.payload(1)["前序问答"], [])
        self.assertEqual(self.payload(1)["会话摘要"], "")

    def test_recent_turns_and_only_relevant_summary_reach_answer(self):
        self.respond(dict(ROUTE, 关联历史=True), ANSWER, OK)
        result = self.ask(history=[OLD, OTHER], memory="output 存储量是用户的顾虑。[W2]\n用户在学 join。")
        data = self.payload(1)
        self.assertIn("会话的结果目录", str(data["前序问答"]))
        self.assertIn("存储量", data["会话摘要"])
        self.assertIn(OTHER, data["前序问答"])
        self.assertNotRegex(str(data), r"用户在学 join|\[S9\]|\[W2\]")
        self.assertEqual(data["子问题"], ROUTE["子问题"])
        self.assertIn("[S2]", result["body"])
        self.assertIn(SECOND["正文"], result["body"])
        self.assertNotRegex(result["body"], "原文解读|补充解释|网页查证")

    def test_missing_subquestion_is_repaired_before_display(self):
        self.respond(ROUTE, {"段落": [FIRST]}, ANSWER, OK)
        answer = self.ask()
        self.assertIn("配额", answer["body"])
        self.assertIn("2", self.generate.call_args_list[2].args[0][-1]["content"])

    def test_verbatim_but_irrelevant_evidence_and_overclaim_are_rejected(self):
        wrong = {"正文": "复制证明文件永远不会清理。", "原文依据": [COPY], "回应": [1]}
        self.respond(ROUTE, {"段落": [wrong, SECOND]}, {"退回": [1], "遗漏": [], "原因": "复制无法证明保留期限"},
                     ANSWER, OK)
        result = self.ask()
        self.assertNotIn("永远", result["body"])
        self.assertIn("尚不能确认", result["body"])
        self.assertEqual(result["numbers"], [2])
        self.assertIn("复制无法证明", self.generate.call_args_list[3].args[0][-1]["content"])

    def test_document_only_never_publishes_unsourced_paragraph(self):
        self.respond(dict(ROUTE, 子问题=[]), {"段落":[SECOND]}, {"段落":[SECOND]})
        self.assertEqual(self.ask("只看原文，上传文件会过期吗？")["body"], INSUFFICIENT_EVIDENCE)
        self.web.assert_not_called()

    def test_switch_and_selection_keep_recent_without_old_summary(self):
        for question, selection in (("换个话题，output 是什么？", None),
                                    ("这段里的 output 是什么？", SimpleNamespace(quote=PLAN, first=2, last=2))):
            self.respond(dict(ROUTE, 子问题=[], 承接上轮=False, 关联历史=False), {"段落":[dict(FIRST, 回应=[])]})
            self.ask(question, [OLD], "output 私人摘要", selection)
            self.assertEqual(self.payload(-1)["会话摘要"], "")
            self.assertNotIn("私人摘要", str(self.payload(-1)))
            self.assertIn("会话的结果目录", str(self.payload(-1)["前序问答"]))

    def test_preview_shows_only_display_text(self):
        data = '{"段落":[{"正文":"第一段","原文依据":["私有资料"]},{"正文":"第二段\\n示例'
        self.assertEqual(answer_preview(data, ("段落",)), "第一段\n\n第二段\n示例")

    def test_sqlite_selection_can_lookup_a_distant_second_topic(self):
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        db.row_factory = sqlite3.Row
        db.executescript((reader.ROOT / "schema.sql").read_text())
        reader.init_threads(db)
        digest = "a"*64
        db.execute("INSERT INTO documents VALUES(1,?,?,?)", (digest, "test.md", "test.md"))
        db.execute("INSERT INTO document_parses VALUES(1,1,?)", (reader.FORMATS["md"][1],))
        rows = [(i, 0, s, len(s)) for i, s in enumerate([COPY]+["无关材料"*250]*10+[PLAN], 1)]
        db.executemany("INSERT INTO text_items VALUES(1,?,?,?,?)", rows)
        reader.index_paragraphs(db, 1, rows, [], [])
        self.respond(ROUTE, ANSWER, OK)
        result = reader.ask_document(db, dict(parse_id=1, sha256=digest, question=QUESTION,
            parts=[dict(page_no=1,item_no=0,start16=0,end16=len(COPY))]), SimpleNamespace(sample_hash=digest))
        self.assertIn(PLAN, str(self.payload(1)["当前文档"]))
        self.assertIn("配额", result["explanation"])
        self.assertEqual(result["quoted_text"], COPY)
        self.assertEqual(db.execute("SELECT COUNT(*) FROM citations").fetchone()[0], 1)

    def test_local_old_topic_respects_visible_parent_and_branch(self):
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        db.row_factory = sqlite3.Row
        db.executescript((reader.ROOT / "schema.sql").read_text())
        reader.init_threads(db)
        digest = "a"*64
        db.execute("INSERT INTO documents VALUES(1,?,?,?)", (digest, "test.md", "test.md"))
        db.execute("INSERT INTO document_parses VALUES(1,1,?)", (reader.FORMATS["md"][1],))
        def save(text):
            return reader.store_answer(db, 1, text, text, [], [], is_question=True)
        earliest = save("output 早期细节")
        ids = [save("无关话题" + str(i)) for i in range(5)]
        data = dict(parse_id=1, sha256=digest, question="之前的 output 怎么办？", history=ids)
        branch = reader.create_thread(db, dict(data,parent_id=0,fork_answer_id=ids[-1]), None)
        save("output 后来的主线内容")
        for extra, expected in [({}, False), (dict(history_through=ids[-1]), True),
                                (dict(history_through=ids[-1], thread_id=branch["id"]), True)]:
            self.respond(dict(ROUTE, 子问题=[], 关联历史=True), {"段落":[dict(SECOND, 回应=[])]})
            reader.ask_document(db, dict(data, **extra), None)
            recent = self.payload(-1)["前序问答"]
            self.assertEqual([r["question"] for r in recent[-5:]], ["无关话题" + str(i) for i in range(5)])
            self.assertEqual(len(recent), 5 + int(expected))
            turns = str(recent)
            self.assertEqual("早期细节" in turns, expected)
            self.assertNotIn("后来的主线内容", turns)
        # A cached four-ID client still pins the end of the conversation.
        self.respond(dict(ROUTE, 原文="不用", 子问题=[]), {"段落":[{"正文":"好的"}]})
        reader.ask_document(db, dict(data, question="另一个问题，怎么用", history=ids[1:], history_through=ids[-1]), None)
        self.assertEqual([t["question"] for t in self.payload(-1)["前序问答"]],
                         ["无关话题" + str(i) for i in range(5)])
        with self.assertRaises(ValueError):
            reader.ask_document(db, dict(data, history_through=ids[0]), None)
        with self.assertRaises(ValueError):
            reader.ask_document(db, dict(data, history=[earliest] + ids), None)

    def test_incomplete_fallback_must_pass_semantic_review(self):
        incomplete = {"段落":[dict(FIRST, 正文="文件永远保留。", 原文依据=[COPY])]}
        self.respond(ROUTE, incomplete, incomplete, {"退回":[1], "遗漏":[2], "原因":"复制不能证明期限"},
                     {"通用解释":"通常可以设置保留期。"})
        result = self.ask()
        self.assertNotIn("永远", result["body"])
        self.assertIn("保留期", result["body"])
        self.assertFalse(result["numbers"])

    def test_no_private_chinese_name_in_expanded_web_query(self):
        old = {"question":"内部代号是青榆岭", "answer":"已记录", "quote":""}
        for history, selection in [([old], None), ([old] + [OTHER] * 4, None),
                                   ([], SimpleNamespace(quote="青榆岭", first=1, last=1))]:
            self.respond(dict(ROUTE, 子问题=[], 网页检索词="青榆岭行业背景"), {"段落":[dict(FIRST, 回应=[])]})
            self.ask("请联网查它的行业背景",history,selection=selection)
        self.web.assert_not_called()

    def test_second_incomplete_answer_discloses_gap(self):
        self.respond(ROUTE, {"段落":[FIRST]}, {"段落":[FIRST]}, dict(OK, 遗漏=[2]))
        result = self.ask()
        self.assertIn("尚不能确认", result["body"])
        self.assertIn("未完整", result["body"])

    def test_no_unrelated_references_or_web_number_gaps(self):
        self.web.return_value = [dict(title="A", url="https://example.org/a", text="A"),
                                 dict(title="B", url="https://example.org/b", text="B")]
        self.respond(dict(ROUTE, 网页检索词="retention policy"), {"段落":[FIRST,dict(SECOND,网页依据=[2,2])]}, OK)
        answer = self.ask()
        self.assertEqual(answer["numbers"], [2])
        self.assertEqual(answer["body"].count("[W1]"), 1)
        self.assertEqual(answer["web_sources"][0]["title"], "B")

    def test_review_outage_is_disclosed_without_replaying_answer(self):
        self.respond(ROUTE, ANSWER, ModelError("timeout"))
        result = self.ask()
        self.assertIn("未能完成内容复核", result["body"])
        self.assertEqual(self.generate.call_count, 3)

    @patch("agent.conversation.request_explanation", return_value='{"回答":"旧目录"}')
    def test_recall_does_not_promote_history_match_to_document_search(self, remember):
        self.respond(dict(ROUTE, 原文="不用", 子问题=[], 会话回顾=True, 关联历史=True))
        result = self.ask("还记得之前约定的 output 目录是哪个吗？", [OLD, OTHER])
        self.assertEqual(result["context_mode"], "memory")
        self.research.assert_not_called()

    def test_reviewer_sees_negation_outside_the_quote(self):
        quote = "服务端会自动清理文件。"
        original = "错误说法：" + quote + "实际需要人工清理。"
        self.research.return_value = ([dict(anchor_id=1, reading_order=1, normalized_text=original)], "retrieval")
        self.respond(dict(ROUTE, 子问题=[], 需要复核=True), {"段落":[{"正文":quote,"原文依据":[quote]}]},
                     dict(OK, 退回=[1], 原因="引文是反例"),
                     {"段落":[{"正文":"文中说明需要人工清理。","原文依据":["实际需要人工清理。"]}]}, OK)
        result = self.ask("会自动清理吗？")
        self.assertIn(original, str(self.payload(2)["可核对原文"]))
        self.assertNotIn(quote, result["body"])
        self.assertIn("人工清理", result["body"])

    def test_budget_keeps_selection_and_hit_at_end(self):
        from agent.context import budget_sources, document_digest
        from agent.reading_assistant import ReadingPlan
        rows = [dict(role="选中的文字", text="a"*4000, anchor=0)]
        rows.extend(dict(role=f"第{i}段", text="填充"*1000, anchor=i) for i in range(1, 41))
        rows.append(dict(role="第41段", text=PLAN, anchor=41))
        result = budget_sources(rows, QUESTION, ReadingPlan(True,lookups=("定期清理",)), [], [])
        self.assertEqual(result[0], rows[0])
        self.assertEqual(result[-1], rows[-1])
        self.assertLessEqual(sum(len(row["text"]) for row in result), 27500)
        self.assertIn(PLAN, str(document_digest(result)))

    def test_tool_budget_and_duplicate_calls(self):
        from agent.document_tools import research
        request = SimpleNamespace(context_id="id",question=QUESTION, selection=None,
                                  document=SimpleNamespace(characters=20000, paragraphs=200))
        calls = []
        def fetch(name, args):
            calls.append((name, args))
            return {"items":[]}
        task = {"id":"1","function":{"name":"search_document","arguments":'{"query":"清理周期"}'}}
        with patch("agent.document_tools.DocumentTools.call",side_effect=fetch), \
                patch("agent.document_tools.api_key",return_value="test"), \
                patch("agent.document_tools.plan",return_value={"tool_calls":[task]}) as planner:
            research(request,"fake",query="output",lookups=("过期","配额","多余"))
        self.assertEqual([args["query"] for name,args in calls if name=="search_document"],
                         ["output","过期","配额","清理周期"])
        self.assertEqual(planner.call_count,2)

    def test_mixed_private_code_never_reaches_web(self):
        old = {"question":"内部代号是 Q7Z", "answer":"已记录", "quote":""}
        self.respond(dict(ROUTE, 子问题=[], 网页检索词="Q7Z 行业背景"), {"段落":[dict(FIRST, 回应=[])]})
        self.ask("请联网查它的行业背景",[old])
        self.web.assert_not_called()

    def test_old_format_cannot_bypass_compound_review(self):
        wrong = {"原文回答":"复制证明文件永远不会清理。", "原文依据":[COPY]}
        self.respond(ROUTE, wrong, wrong, dict(OK, 退回=[1], 遗漏=[2]), {"通用解释":"通常要制定保留策略。"})
        result = self.ask()
        self.assertNotIn("永远", result["body"])
        self.assertFalse(result["numbers"])
