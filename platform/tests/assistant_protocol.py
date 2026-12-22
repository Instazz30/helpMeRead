"""Replay the two failure paths with fixed responses and no model connection."""
import json
from unittest import TestCase
from unittest.mock import patch

import agent_evidence_eval as probe
from agent import evidence, trace, workflow
from agent.answer import validate_paragraphs
from agent.reading_assistant import ReadingPlan, answer_example


MORE = {"action": "request_evidence", "missing_information": "期限", "suggested_queries": ["清理"]}
ACCEPT = {"退回": [], "遗漏": [], "原因": ""}
ROW = {"正文": "任务结束后第七天清理。", "原文依据": [probe.CLEAN], "回应": [1]}
ANSWER = {"action": "answer", "evidence_status": "sufficient", "段落": [ROW]}


class ProtocolTests(TestCase):
    def replay(self, *outputs):
        sent = []
        def respond(_, data):
            sent.append(data["messages"])
            return outputs[len(sent)-1]
        with patch.object(probe.Probe, "replay", respond):
            row = probe.trial(probe.ModelAccess(False, 5), "offline")
        self.assertEqual(len(sent), len(outputs))
        return row, sent

    def test_correct_quote_survives_irrelevant_coverage_in_second_draft(self):
        result, sent = self.replay(MORE, ANSWER, ACCEPT)
        self.assertEqual(result["citations"], [93])
        self.assertEqual(result["inputs"], [[1], [1, 93]])
        for messages in sent[:2]:
            self.assertIn('"回应":[]', messages[0]["content"])
            self.assertNotIn('"回应":[1]', messages[0]["content"])
        self.assertEqual(json.loads(sent[-1][1]["content"])["段落"][0]["回应"], [])
        self.assertEqual(result["paragraph_checks"][0]["normalized"], 1)
        self.assertFalse(result["degradations"])

    def test_coverage_errors_on_actual_subquestions_still_reject_the_row(self):
        sources = [{"role": "原文", "text": probe.CLEAN}]
        plan = ReadingPlan(document=True, questions=("甲", "乙"))
        self.assertEqual(json.loads(answer_example(plan, True))["段落"][0]["回应"], [1])
        row = dict(ROW, 回应=[1, 1, 2])
        checked, rows, issues = validate_paragraphs({"段落": [row]}, sources, [], plan, "retrieval")
        self.assertFalse(issues)
        self.assertEqual(rows[0]["回应"], [1, 2])
        self.assertEqual(checked[0].covers, (1, 2))
        for ids in ([0], [3], [True], "1"):
            rejected, _, issues = validate_paragraphs({"段落": [dict(row, 回应=ids)]}, sources, [], plan, "retrieval")
            self.assertFalse(rejected)
            self.assertTrue(issues)

    def test_rejected_rows_and_empty_answer_have_distinct_reasons(self):
        for rows, reason in [
                ([], "empty_answer"),
                ([dict(ROW, 原文依据=["七天后清理。"])], "quote_mismatch"),
                ([dict(ROW, 正文="答案 [S2]")], "source_marker"),
                ([dict(ROW, 网页依据=[1])], "web_index"),
                ([dict(ROW, 原文依据=[])], "missing_evidence")]:
            with self.subTest(reason=reason):
                result, _ = self.replay(MORE, dict(ANSWER, 段落=rows))
                self.assertFalse(result["citations"])
                check = result["paragraph_checks"][-1]
                self.assertEqual((check["accepted"], check["rejected"]), (0, len(rows)))
                self.assertIn(reason, check["reasons"])
                self.assertEqual(result["degradations"], ["empty_answer" if not rows else "paragraph_invalid"])

    def test_action_rejection_and_repair_are_bounded_and_redacted(self):
        private = "不应出现在日志中的字符串"
        for bad, submitted, code in [
                (dict(MORE, missing_information=""), "request_evidence", "missing_information_empty"),
                ({"action": "request_evidence"}, "request_evidence", "missing_information_absent"),
                ({"suggested_queries": [private]}, "missing", "action_missing"),
                (dict(MORE, suggested_queries=private), "request_evidence", "queries_type"),
                (dict(MORE, suggested_queries=None), "request_evidence", "queries_type"),
                (dict(MORE, suggested_queries={"query": private}), "request_evidence", "queries_type"),
                ({"action": "request_evidence", "missing_information": private, "段落": [ROW]},
                 "request_evidence", "mixed_actions"),
                ({"action": "request_evidence", "missing_information": "清理", "原文回答": private},
                 "request_evidence", "mixed_actions"),
                (dict(MORE, 段落=[ROW]), "request_evidence", "mixed_actions"),
                (dict(ANSWER, evidence_status=private), "answer", "status_invalid"),
                (dict(ANSWER, 段落=private), "answer", "paragraphs_type"),
                ({"action": private}, "unknown", "action_unknown")]:
            with self.subTest(code=code):
                result, sent = self.replay(bad, bad)
                self.assertEqual(result["actions"], ["invalid", "invalid"])
                self.assertEqual(result["submitted_actions"], [submitted]*2)
                self.assertEqual(result["action_errors"], [code]*2)
                self.assertEqual(result["degradations"], ["action_invalid"])
                self.assertEqual(result["tools"], [])
                self.assertNotIn(private, json.dumps([result, sent], ensure_ascii=False))

    def test_malformed_json_and_unknown_actions_never_enter_trace(self):
        for raw, submitted, reason in [('{"秘密":', "unparsed", "json_invalid"),
                                       ('{"action":"秘密"}', "unknown", "action_unknown")]:
            with patch.object(trace, "event") as log:
                state = workflow.validate({"plan": ReadingPlan(document=True), "attempt": 1, "raw": raw})
            self.assertEqual(state["action"].name, "invalid")
            self.assertEqual(log.call_args.kwargs["submitted"], submitted)
            self.assertEqual(log.call_args.kwargs["error"], reason)
            self.assertNotIn("秘密", str(log.call_args_list))

    def test_one_bad_row_does_not_erase_a_verified_sibling(self):
        pair = dict(ANSWER, 段落=[ROW, dict(ROW, 原文依据=["无效引文"])])
        result, _ = self.replay(MORE, pair, ACCEPT)
        self.assertEqual(result["citations"], [93])
        self.assertEqual(result["degradations"], ["partial_answer"])
        self.assertEqual(result["paragraph_checks"][0]["reasons"], ["quote_mismatch"])
        self.assertEqual(result["paragraph_checks"][0]["accepted"], 1)

    def test_empty_retrieval_is_not_reported_as_validation_error(self):
        row, _ = self.replay(dict(MORE, suggested_queries=["未找到甲"]))
        self.assertEqual(row["degradations"], ["no_new_evidence"])
        self.assertFalse(row["paragraph_checks"])

    def test_legacy_paragraph_actions_and_strict_types(self):
        self.assertEqual(evidence.generation_action({"段落": [ROW]}).name, "answer")
        self.assertEqual(evidence.generation_action(dict(MORE, suggested_queries=["  任务  结束 "])).queries,
                         ("任务 结束",))
        for bad in (dict(MORE, missing_information="甲"*201), dict(MORE, missing_information=42),
                    {"action": ["answer"]}, {"action": "answer"}):
            self.assertEqual(evidence.generation_action(bad).name, "invalid")

    def test_clean_and_deduplicate_before_capping_preserves_original_ranks(self):
        terms = ["上传文件", True, " ", "甲"*101, {"bad": "清理"}, "a  b", " A b ", "空结果", "清理", "多余词"]
        result, _ = self.replay(dict(MORE, suggested_queries=terms), ANSWER, ACCEPT)
        self.assertEqual(result["citations"], [93])
        self.assertEqual(result["calls"], 3)
        plan = result["query_plans"][0]
        self.assertEqual([plan[k] for k in ("proposed_count", "valid_count", "duplicate_count",
                                            "truncated_count", "selected_count")], [10, 6, 2, 1, 3])
        self.assertIsNone(plan["fallback_reason"])
        self.assertEqual([q["rank"] for q in result["query_results"] if q["executed"]], [6, 8, 9])
        self.assertEqual((result["executed_count"], result["added_count"]), (3, 1))
        self.assertNotIn("多余词", json.dumps(result, ensure_ascii=False))

    def test_three_misses_do_not_run_fourth_term_or_fallback(self):
        result, _ = self.replay(dict(MORE, suggested_queries=["甲甲", "乙乙", "丙丙", "清理"]))
        self.assertEqual(result["tools"], ["search_document"]*3)
        self.assertFalse(result["citations"])
        self.assertEqual(result["query_plans"][0]["truncated_count"], 1)
        self.assertIsNone(result["query_plans"][0]["fallback_reason"])

    def test_missing_and_empty_share_execution_but_preserve_original_field(self):
        missing = {"action": "request_evidence", "missing_information": "清理"}
        omitted, _ = self.replay(missing, ANSWER, ACCEPT)
        empty, _ = self.replay(dict(missing, suggested_queries=[]), ANSWER, ACCEPT)
        for row, origin in [(omitted, "missing"), (empty, "empty")]:
            self.assertEqual(row["actions"], ["request_evidence", "answer"])
            self.assertEqual(row["action_errors"], [None, None])
            self.assertEqual(row["query_plans"][0]["fallback_reason"], origin)
            self.assertEqual(row["query_fields"], [origin, None])
            self.assertEqual(row["request_compliance"], [False, None])
            self.assertEqual(row["citations"], [93])
            self.assertEqual(row["calls"], 3)
        self.assertEqual(omitted["query_results"], empty["query_results"])
        counts = probe.summarize_trials([omitted, empty])
        self.assertEqual((counts["missing"], counts["empty"]), (1, 1))
        self.assertEqual((counts["fallback_triggered"], counts["fallback_executed"],
                          counts["fallback_searches"], counts["fallback_delivered_93"],
                          counts["fallback_correct_with_citation"]), (2, 2, 4, 2, 2))

    def test_compliance_and_validity_have_separate_denominators(self):
        normal, _ = self.replay(MORE, ANSWER, ACCEPT)
        over, _ = self.replay(dict(MORE, suggested_queries=["清理"]*4), ANSWER, ACCEPT)
        wrong = dict(MORE, suggested_queries=None)
        invalid, _ = self.replay(wrong, wrong)
        self.assertEqual(invalid["query_fields"], ["wrong_type"]*2)
        self.assertFalse(invalid["query_plans"])
        counts = probe.summarize_trials([normal, over, invalid])
        self.assertEqual((counts["submitted_requests"], counts["compliant_requests"],
                          counts["valid_requests"]), (3, 1, 2))
        self.assertEqual((counts["generation_actions"], counts["valid_generation_actions"]), (6, 4))
        self.assertEqual(counts["request_compliance_rate"], 1/3)
        self.assertEqual(counts["request_validity_rate"], 2/3)
        self.assertEqual(counts["fallback_triggered"], 0)

    def test_fallback_distinguishes_unusable_misses_and_irrelevant_material(self):
        missing = {"action": "request_evidence", "missing_information": "甲"*101}
        with patch.object(probe.Probe, "request", return_value=probe.Fixture("retention").request()) as req:
            req.return_value.question = "上传文件"
            skipped, _ = self.replay(missing)
        miss, _ = self.replay(missing)
        old = {"action": "answer", "段落": [{"正文": probe.COPY, "原文依据": [probe.COPY]}]}
        irrelevant, _ = self.replay(dict(missing, missing_information="历史提案"), old, ACCEPT)
        self.assertEqual(irrelevant["inputs"], [[1], [1, 2]])
        counts = probe.summarize_trials([skipped, miss, irrelevant])
        self.assertEqual((counts["fallback_triggered"], counts["fallback_executed"],
                          counts["fallback_delivered_93"], counts["fallback_correct_with_citation"]),
                         (3, 2, 0, 0))
        ignored, _ = self.replay(dict(missing, missing_information="清理"), old, ACCEPT)
        counts = probe.summarize_trials([ignored])
        self.assertEqual((counts["fallback_delivered_93"], counts["fallback_correct_with_citation"]), (1, 0))
        self.assertIsNone(probe.summarize_trials([])["request_compliance_rate"])

    def test_empty_invalid_and_repeated_terms_use_question_then_gap(self):
        for terms, reason in [([], "empty"), ([False, 32, {}, " ", "甲"*101], "no_valid"),
                              (["上传文件"]*4, "duplicate")]:
            with self.subTest(reason=reason):
                result, _ = self.replay(dict(MORE, suggested_queries=terms, missing_information="清理"), ANSWER, ACCEPT)
                self.assertEqual(result["query_plans"][0]["fallback_reason"], reason)
                self.assertEqual([q["query_source"] for q in result["query_results"] if q["executed"]],
                                 ["question", "missing_information"])
                self.assertEqual(result["citations"], [93])
                self.assertIsNone(result["executed_candidate"])
                self.assertEqual(result["calls"], 3)

    def test_no_safe_fallback_terminates_without_search_or_rewrite(self):
        with patch.object(probe.Probe, "request", return_value=probe.Fixture("retention").request()) as request:
            request.return_value.question = "上传文件"
            result, _ = self.replay(dict(MORE, suggested_queries=[], missing_information="甲"*101))
        self.assertEqual(result["calls"], 1)
        self.assertEqual(result["tools"], [])
        self.assertEqual(result["degradations"], ["no_new_query"])
        self.assertEqual(result["executed_count"], 0)

    def test_fallback_order_reuses_route_and_never_repeats_prior_queries(self):
        report = evidence.ResearchReport(searches={"已查"})
        for settings in ({"follow_up": True}, {"questions": ("时间", "位置")}):
            plan = ReadingPlan(document=True, **settings)
            result = workflow.new_queries((), plan, report, fallback=("原问题", "缺口"))
            self.assertEqual([q.source for q in result], ["missing_information", "question"])
            self.assertEqual(len(workflow.new_queries((), plan, report, fallback=("原问题", " 原问题 "))), 1)
            self.assertFalse(workflow.new_queries((), plan, report, fallback=("已查", "已查")))
