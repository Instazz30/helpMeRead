"""Strict structure for the document graph. Never return provider values in error messages."""
from typing import Annotated, Literal

from pydantic import BaseModel, Field, StringConstraints, TypeAdapter, ValidationError

from agent.evidence import GenerationAction


class Answer(BaseModel):
    action: Literal["answer"]
    evidence_status: Literal["sufficient", "partial", "conflict", "unassessed"] = "unassessed"
    # Validate paragraphs separately so one bad quote cannot discard its siblings.
    段落: list[object] = Field(max_length=40)


class RequestEvidence(BaseModel):
    action: Literal["request_evidence"]
    missing_information: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
    # Omission can use the existing fallback. Explicit null and non-arrays still fail.
    suggested_queries: list[object] = Field(default_factory=list)
    段落: list[object] | None = Field(default=None, max_length=0)


class ReadOverview(BaseModel, extra="forbid"):
    action: Literal["read_overview"]


class Clarify(BaseModel):
    action: Literal["clarify"]


ACTIONS = TypeAdapter(Annotated[Answer | RequestEvidence | ReadOverview | Clarify, Field(discriminator="action")])
LEGACY_ANSWER_FIELDS = ("原文回答", "通用解释", "网页回答")


def failure_code(error):
    # Only classify known fields. Pydantic messages, input values and unknown keys are private.
    loc, kind = error["loc"], error["type"]
    if len(loc) < 2:
        return "action_unknown"
    action, field = loc[:2]
    if field == "missing_information":
        return {"missing": "missing_information_absent", "string_too_short": "missing_information_empty",
                "string_too_long": "missing_information_length"}.get(kind, "missing_information_type")
    if field == "suggested_queries":
        return "queries_type"
    if field == "evidence_status":
        return "status_invalid"
    if field == "段落":
        if action == "request_evidence":
            return "mixed_actions"
        return {"missing": "paragraphs_missing", "list_type": "paragraphs_type"}.get(kind, "paragraphs_count")
    return "action_invalid"


def feedback(code):
    if code.startswith(("query_", "queries_")):
        return "提供补查词时须使用数组，建议给出一至三个非空短词，每词最多 100 字。"
    if code.startswith("missing_information_"):
        return "补查缺少有效的缺口说明，说明须为 1 至 200 字的文本。"
    if code == "mixed_actions":
        return "一次只能选择一个动作，补查申请不能附带段落。"
    if code == "status_invalid":
        return "证据状态只能使用 sufficient、partial 或 conflict。"
    if code.startswith("paragraphs_"):
        return "回答须提供段落数组，最多 40 段。"
    return "回答动作格式无效。"


def submitted_action(result):
    if "action" not in result:
        return "legacy" if any(k in result for k in ("段落", *LEGACY_ANSWER_FIELDS)) else "missing"
    name = result["action"]
    return name if name in ("answer", "clarify", "request_evidence", "read_overview") else "unknown"


def clean_query(value):
    """Use the same limits for alternatives, the original question and the evidence gap."""
    if not isinstance(value, str):
        return None
    text = " ".join(value.split())
    return text if 0 < len(text) <= 100 else None


def query_field_state(result):
    """Classify the submitted field before defaults or validation discard its shape."""
    if result.get("action") != "request_evidence":
        return None
    if "suggested_queries" not in result:
        return "missing"
    queries = result["suggested_queries"]
    if not isinstance(queries, list):
        return "wrong_type"
    return "array" if queries else "empty"


def parse_action(result):
    query_field = query_field_state(result)
    if "action" not in result:
        # Old paragraph formats are validated by answer.legacy_rows / validate_paragraphs.
        if submitted_action(result) != "legacy":
            return GenerationAction("invalid", error="action_missing")
        result = {"action": "answer", "段落": [], **result}
    try:
        parsed = ACTIONS.validate_python(result, strict=True)
    except ValidationError as exc:
        error = exc.errors(include_input=False, include_context=False, include_url=False)[0]
        return GenerationAction("invalid", error=failure_code(error), query_field=query_field)
    if isinstance(parsed, RequestEvidence):
        # Older answer fields are otherwise ignored by the action schema.
        if any(result.get(k) for k in LEGACY_ANSWER_FIELDS):
            return GenerationAction("invalid", error="mixed_actions", query_field=query_field)
        # None preserves original ranks for diagnostics without retaining malformed values.
        queries = tuple(clean_query(q) for q in parsed.suggested_queries)
        return GenerationAction(parsed.action, "partial", queries, parsed.missing_information,
                                query_field=query_field)
    if isinstance(parsed, Answer):
        return GenerationAction(parsed.action, parsed.evidence_status)
    return GenerationAction(parsed.action)
