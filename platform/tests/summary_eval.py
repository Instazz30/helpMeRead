"""Opt-in multilingual summary evaluation with synthetic text and an HTTP request cap."""
import argparse
from contextlib import ExitStack
import json
import os
import sys
from unittest.mock import patch

from agent_eval import Fixture, ModelAccess, document_tools, reading

CASES = [
    ("en", "summarize"),
    ("en", "What’s the gist of this?"),
    ("ja", "要点を手短に教えてください。"),
    ("de", "Bring den Inhalt kurz auf den Punkt."),
    ("zh", "总结"),
    ("es", "¿Con qué ideas principales me debería quedar?"),
    ("fr", "En deux phrases, que faut-il retenir de ce document ?"),
    ("ar", "لخّص لي هذا المستند بإيجاز."),
    ("zh", "用两句话帮我抓住重点"),
    ("en", "TL;DR?"),
    ("ko", "핵심 내용을 짧게 정리해 줘."),
]
TEXTS = ["青岚图书馆试行夜间自助借书，读者可用借书证在入口取书。",
         "试行期间，每晚平均借出 42 册书，图书馆决定下月继续开放。"]


def evaluate(question, access):
    fixture = Fixture("missing")
    fixture.rows = [dict(anchor_id=i, reading_order=i, normalized_text=text, characters=len(text))
                    for i, text in enumerate(TEXTS, 1)]
    request = fixture.request()
    request.question = question
    request.document.title = "青岚图书馆试行记录.md"
    with ExitStack() as stack:
        stack.enter_context(patch.dict(os.environ, READER_AI_TRACE="0"))
        stack.enter_context(patch.object(document_tools, "urlopen", fixture.document))
        for name in ("search_web", "search_reference"):
            stack.enter_context(patch.object(reading, name, side_effect=AssertionError("web search forbidden")))
        access.install(stack, fixture)
        plans = []
        route = reading.route

        def record(*args):
            plan = route(*args)
            plans.append(plan)
            return plan

        stack.enter_context(patch.object(reading, "route", record))
        result = reading.answer_reading_question(request, "eval-token")
    anchors = [result["sources"][i-1]["anchor"] for i in result["numbers"]]
    grounded = (len(plans) == 1 and fixture.calls == ["read_short_document"] and set(anchors) == {1, 2}
                and "42" in result["body"] and not result["web_sources"] and not result["profile_update"])
    return dict(grounded=grounded, anchors=anchors, intent=plans[0].intent, target=plans[0].target,
                answer_language=plans[0].answer_language, answer=result["body"])


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--live", action="store_true", required=True, help="Use billable DeepSeek requests")
    parser.add_argument("--limit", type=int, default=30)
    parser.add_argument("--cases", type=int, default=len(CASES), choices=range(1, len(CASES)+1))
    args = parser.parse_args()
    access = ModelAccess(args.live, args.limit)
    passed = 0
    try:
        for language, question in CASES[:args.cases]:
            if access.count + 2 > access.limit:
                break
            result = evaluate(question, access)
            passed += int(result["grounded"])
            print(json.dumps(dict(language=language, question=question, **result), ensure_ascii=False), flush=True)
    except Exception as error:
        print(type(error).__name__, file=sys.stderr)
    finally:
        print(f"grounded={passed}/{args.cases} attempts={access.count} (review language and facts manually)")
    return int(passed != args.cases)


if __name__ == "__main__":
    sys.exit(main())
