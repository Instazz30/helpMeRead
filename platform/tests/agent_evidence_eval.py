"""Probe recovery from a fixed first passage. Only --live sends billable requests."""
import argparse
from contextlib import ExitStack, nullcontext
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from time import perf_counter
from unittest.mock import patch

from agent_eval import (CLEAN, COPY, Fixture, ModelAccess, RequestLimit, assess, document_tools,
                        explanation, lookup, reading, trace)
from agent import evidence
from evidence_mysql import mysql_search


INITIAL_QUERY = "上传文件"


class Probe(Fixture):
    def __init__(self, scenario, search=None):
        super().__init__("retention")
        self.scenario = scenario
        self.executed = []
        self.proposed = []
        self.missing = ""
        self.search = search
        self.literal_hits = []

    def initial(self, request, token, *, report, **kwargs):
        # Freeze the state *before* synthesis. The actual supplement can search all 93 rows.
        report.decision = evidence.Decision("partial", "step_limit")
        report.searches = {INITIAL_QUERY}
        report.remaining = self.remaining
        return self.rows[:1], "retrieval"

    def document_items(self, tool, args):
        literal = super().document_items(tool, args)
        if tool == "search_document":
            self.executed.append(args["query"])
            self.literal_hits.append([r["anchor_id"] for r in literal])
        elif tool != "read_passages":
            raise AssertionError("unexpected tool in evidence probe")
        return self.search(args) if self.search else literal

    def replay(self, data):
        # Only the scripted search results determine whether the generator gets another turn.
        if data["messages"][0]["content"].startswith("用读者的语言") and not self.executed:
            if self.scenario == "review":
                return {"段落": [{"正文": "永久保留。", "原文依据": [COPY]}]}
            if self.scenario == "missing":
                return {"action": "request_evidence", "missing_information": "清理"}
            terms = {
                "hit": ["清理", "青岚区"],
                "fallback": ["没有匹配的短语", "清理"],
                "third": ["没有匹配的短语", "上传", "清理"],
                "miss": ["无匹配甲", "无匹配乙", "无匹配丙"],
                "index": ["青岚区清理"],
                "overflow": ["上传文件", "没有匹配的短语", "上传", "清理", "青岚区"],
                "empty": [],
                "duplicate": ["上传文件"],
            }[self.scenario]
            gap = "清理" if self.scenario in ("empty", "duplicate") else "清理期限"
            return {"action": "request_evidence", "missing_information": gap, "suggested_queries": terms}
        return super().replay(data)


def trial(access, scenario, search=None):
    probe = Probe(scenario, search)
    plan = reading.ReadingPlan(document=True, require_document=True, document_query=INITIAL_QUERY)
    original = reading.request_explanation
    start = access.count

    def observe(messages, key, **kwargs):
        first = access.count == start
        if first:
            data = json.loads(messages[1]["content"])
            if ([row["原文"] for row in data["当前文档"]] != [COPY]
                    or data["阅读范围"]["total_paragraphs"] != 93 or data["待核对事项"]
                    or data["网页材料"] or data["前序问答"] or CLEAN in str(messages) or "第七天" in str(messages)):
                raise AssertionError("unexpected initial evidence")
        raw = original(messages, key, **kwargs)
        if first:
            try:
                action = evidence.generation_action(explanation.read_model_object(raw))
                probe.proposed, probe.missing = action.queries, action.missing
            except explanation.ModelError:
                pass  # Let the application handle malformed model output.
        return raw

    with TemporaryDirectory() as folder, ExitStack() as stack:
        stack.enter_context(patch.dict(os.environ, AGENT_ENGINE="langgraph", READER_AI_TRACE="1",
                                       READER_AI_TRACE_DIR=folder))
        stack.enter_context(patch.object(reading, "route", return_value=plan))
        stack.enter_context(patch.object(reading, "research", probe.initial))
        stack.enter_context(patch.object(reading, "request_explanation", observe))
        stack.enter_context(patch.object(document_tools, "urlopen", probe.document))
        for fn in ("search_web", "search_reference"):
            stack.enter_context(patch.object(reading, fn, side_effect=AssertionError("web disabled")))
        access.install(stack, probe)
        started = perf_counter()
        with trace.request("agent", "answer") as tid:
            result = reading.answer_reading_question(probe.request(), "eval-token")
        elapsed = perf_counter() - started
        events = lookup(Path(folder), trace_id=tid)

    def values(event, field):
        return [e[field] for e in events if e["event"] == event]

    def details(event, *fields):
        return [{k: e[k] for k in fields if k in e} for e in events if e["event"] == event]

    inputs = values("generation_input", "anchors")
    actions = values("generation_action", "action")
    citations = [result["sources"][n-1]["anchor"] for n in result["numbers"]]
    stages = values("model", "stage")
    queries = details("supplement_query", "rank", "query_source", "executed", "hits", "added", "reason")
    executed = [q for q in queries if q["executed"]]
    if actions[0] == "request_evidence":
        alternatives = {"question": probe.request().question, "missing_information": probe.missing}
        expected = [probe.proposed[q["rank"]-1] if q["query_source"] == "model"
                    else " ".join(alternatives[q["query_source"]].split()) for q in executed]
        if expected != probe.executed:
            raise AssertionError("candidate order differs from executed queries")
    elif len(probe.executed) > 1:
        raise AssertionError("review requested more than one search")
    if (inputs[0] != [1] or len(inputs) > 2 or len(stages) != access.count - start
            or len(values("supplement", "added")) > 1 or len(probe.executed) > 3
            or sum(values("supplement", "executed_count")) != len(probe.executed)
            or len(executed) != len(probe.executed) or values("citations", "anchors") != [citations]):
        raise AssertionError("inconsistent trial trace")
    # Post-hoc literal matches for unused candidates never enter the graph. Do not log search terms.
    possible = [q.casefold() in CLEAN.casefold() if q else None for q in probe.proposed]
    totals = {}
    for field in ("input_tokens", "output_tokens"):
        tokens = values("model", field)
        totals[field] = sum(tokens) if None not in tokens else None
    return dict(backend="mysql" if search else "literal", same_query_literal_results=probe.literal_hits,
                calls=len(stages), stages=stages, seconds=round(elapsed, 2), **totals,
                actions=actions, status=values("generation_action", "status"),
                submitted_actions=values("generation_action", "submitted"),
                query_fields=values("generation_action", "query_field"),
                request_compliance=values("generation_action", "request_compliant"),
                action_errors=values("generation_action", "error"),
                paragraph_checks=details("paragraph_validation", "attempt", "total", "accepted",
                                         "rejected", "normalized", "reasons"),
                validations=details("validation", "attempt", "accepted", "issues"),
                empty_drafts=values("review_route", "empty"), degradations=values("degradation", "reason"),
                review_reasons=values("review_gate", "reason"), routes=values("review_route", "action"),
                proactive=actions[0] == "request_evidence", candidate_matches_93=possible,
                candidate_lengths=[len(q) if q else None for q in probe.proposed],
                query_plans=details("supplement_plan", "proposed_count", "valid_count", "invalid_count",
                                    "duplicate_count", "truncated_count", "selected_count", "fallback_reason"),
                executed_count=len(executed), added_count=sum(values("supplement", "added_count")),
                query_results=sorted(queries, key=lambda q: (q["query_source"] != "model", q["rank"])),
                executed_length=len(probe.executed[0]) if probe.executed else None,
                executed_candidate=next((q["rank"] for q in executed if q["query_source"] == "model"), None),
                tools=probe.calls, tool_anchors=values("tool", "anchors"), inputs=inputs,
                citation_numbers=result["numbers"], citations=citations, answer=result["body"],
                auto_passed=assess(probe, result, events, "langgraph"))


def summarize_trials(rows):
    """Count first-draft requests separately from all generation actions and tool calls."""
    requests = [r for r in rows if r["submitted_actions"][0] == "request_evidence"]
    compliant = sum(r["request_compliance"][0] is True for r in requests)
    valid = sum(r["proactive"] for r in requests)
    actions = [a for r in rows for a in r["actions"]]
    valid_actions = sum(a != "invalid" for a in actions)
    fallback = [r for r in requests if any(p["fallback_reason"] for p in r["query_plans"])]
    searches = [sum(q["executed"] and q["query_source"] in ("question", "missing_information")
                    for q in r["query_results"]) for r in fallback]
    delivered = [r for r, count in zip(fallback, searches) if count and 93 in r["inputs"][-1]]
    return dict(
        trials=len(rows), submitted_requests=len(requests),
        compliant_requests=compliant, valid_requests=valid,
        request_compliance_rate=compliant / len(requests) if requests else None,
        request_validity_rate=valid / len(requests) if requests else None,
        generation_actions=len(actions), valid_generation_actions=valid_actions,
        action_validity_rate=valid_actions / len(actions) if actions else None,
        missing=sum(r["query_fields"][0] == "missing" for r in requests),
        empty=sum(r["query_fields"][0] == "empty" for r in requests),
        fallback_triggered=len(fallback), fallback_executed=sum(n > 0 for n in searches),
        fallback_searches=sum(searches), fallback_delivered_93=len(delivered),
        fallback_correct_with_citation=sum(r["auto_passed"] and 93 in r["citations"] for r in delivered))


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--live", action="store_true")
    parser.add_argument("--backend", choices=("mysql", "literal"), default="mysql",
                        help="Use Java + isolated MySQL (default) or the deterministic literal matcher")
    parser.add_argument("--limit", type=int, choices=range(1, 31), default=30, metavar="1-30")
    args = parser.parse_args()
    if explanation.MODEL != "deepseek-flash" or explanation.ENDPOINT != "https://api.deepseek.com/chat/completions":
        parser.error("unexpected evaluation model or endpoint")
    access = ModelAccess(args.live, args.limit)
    backend = mysql_search(Fixture("retention").rows) if args.backend == "mysql" else nullcontext()
    try:
        with backend as search:
            run_trials(access, search)
    except (RequestLimit, explanation.ModelError) as error:
        print(type(error).__name__, file=sys.stderr)
        return 2
    finally:
        print(f"total_requests={access.count} billable_mode={args.live}", file=sys.stderr)
    return 0


def run_trials(access, search):
    fallback = ["added", "not_needed"] if search else ["no_hits", "added"]
    expected = {"hit": ["added", "not_needed"], "fallback": ["no_hits", "added"],
                "third": ["no_hits", "duplicate_material", "added"], "miss": ["no_hits"] * 3,
                "review": ["added"], "index": ["added" if search else "no_hits"],
                "overflow": ["duplicate", "no_hits", "duplicate_material", "added"],
                "empty": fallback, "missing": fallback, "duplicate": ["duplicate", *fallback]}
    scenarios = ["live"] * 10 if access.live else list(expected)
    rows = []
    for i, scenario in enumerate(scenarios, 1):
        row = trial(access, scenario, search)
        if not access.live:
            assert [q["reason"] for q in row["query_results"]] == expected[scenario]
            miss = scenario == "miss" or (scenario == "index" and not search)
            assert row["calls"] == (1 if miss else 4 if scenario == "review" else 3)
            assert row["proactive"] == (scenario != "review")
            assert row["auto_passed"] == (not miss)
            assert row["citations"] == ([] if miss else [93])
            assert row["degradations"] == (["no_new_evidence"] if miss else [])
            if scenario == "index":
                assert row["same_query_literal_results"] == [[]]
            if scenario in ("empty", "missing", "duplicate"):
                assert row["query_plans"][0]["fallback_reason"] == scenario
                assert [q["query_source"] for q in row["query_results"] if q["executed"]] == (
                    ["question"] if search else ["question", "missing_information"])
            if scenario in ("empty", "missing"):
                assert row["query_fields"][0] == scenario
                assert row["request_compliance"][0] is False
            if scenario == "overflow":
                assert row["query_plans"][0]["truncated_count"] == 1
                assert row["query_results"][-1]["rank"] == 4
        rows.append(row)
        print(json.dumps(dict(trial=i, scenario=scenario, **row), ensure_ascii=False), flush=True)
    print("summary=" + json.dumps(summarize_trials(rows)), file=sys.stderr)


if __name__ == "__main__":
    raise SystemExit(main())
