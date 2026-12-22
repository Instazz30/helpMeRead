"""One StateGraph invocation per question. The caller owns the persistence transaction."""
from dataclasses import dataclass, field, replace
from typing import Callable, TypedDict

from langgraph.config import get_stream_writer
from langgraph.graph import END, START, StateGraph
from langgraph.runtime import Runtime
from langsmith import tracing_context

from agent import actions, evidence, reading_assistant as reading, trace
from agent.answer import assemble_answer, review_draft, validate_paragraphs
from agent.context import budget_sources
from agent.document_tools import DocumentTools
from agent.profile import reader_profile
from assistant_events import event_sink, progress
from explanation import INSUFFICIENT_EVIDENCE, ModelError, read_model_object, source_numbers


CLARIFICATION = "请补充你指的是文档中的哪个对象，或划选相关段落再问一次。"
MAX_SUPPLEMENT_SEARCHES = 3


@dataclass(frozen=True)
class Lookup:
    rank: int
    source: str
    text: str = field(repr=False)


@dataclass(frozen=True)
class Context:
    request: object
    key: str = field(repr=False)
    token: str | None = field(repr=False)
    local_read: Callable | None = field(repr=False)


class State(TypedDict, total=False):
    history: list
    memory: str
    compacted: str | None
    plan: reading.ReadingPlan
    report: evidence.ResearchReport
    action: evidence.GenerationAction
    review_reason: str
    sources: list
    empty: bool
    mode: str
    symbol: str | None
    web: list | None
    attempt: int
    feedback: str
    degradation: str
    lookups: tuple[Lookup, ...]
    raw: str
    materials: dict
    instructions: str
    draft: tuple
    verified: list
    answer: tuple
    result: dict


def load(state: State, runtime: Runtime[Context]):
    ctx = runtime.context
    progress("route", "分析问题与会话上下文")
    if ctx.local_read:
        return {"memory": "", "compacted": None}
    memory, history, compacted = reading.load_window(ctx.request, ctx.key)
    return {"memory": memory, "history": history, "compacted": compacted}


def decide(state: State, runtime: Runtime[Context]):
    ctx = runtime.context
    request = ctx.request
    plan, turns, memory = reading.prepare_answer(request, state["history"], state["memory"], ctx.key)
    values = {"plan": plan, "history": turns, "memory": memory}
    if plan.follow_up and not (turns or request.selection or plan.recall or plan.questions or
                               plan.web_query or plan.profile_update):
        if ctx.local_read:
            raise ValueError("请先划选原文，或从历史问答打开想继续讨论的回答。")
        values["answer"] = ("你想让我换个说法解释哪一段？可以划选原文，或从历史问答打开对应回答。",
                            [], "knowledge")
    if (not ctx.local_read and plan.document and not plan.targets_document and request.selection
            and request.selection.last - request.selection.first > 12):
        raise ValueError("选区跨越的段落较多，请缩小选区后重试。")
    return values


def recall(state: State, runtime: Runtime[Context]):
    ctx = runtime.context
    progress("generate", "整理此前的对话")
    body = reading.recall_conversation(ctx.request.question, state["history"], state["memory"], ctx.key,
                                       reader_profile(ctx.request, state["plan"].profile_update))
    return {"answer": (body, [], "memory")}


def can_supplement(plan, mode, report, attempt):
    return (attempt == 1 and plan.document and not plan.selection_only and mode != "full"
            and (report.remaining is None or report.remaining >= 1500))


def retrieve(state: State, runtime: Runtime[Context]):
    ctx, plan, history = runtime.context, state["plan"], state["history"]

    report = evidence.ResearchReport()

    def read():
        if ctx.local_read:
            if not ctx.request.selection and plan.reading == "检索":
                report.searches.add((plan.document_query or ctx.request.question or "").strip().casefold())
            return ctx.local_read(plan)
        return reading.document_materials(ctx.request, ctx.token, plan, history[-1:] if plan.follow_up else [],
                                          report=report)

    # Forward nested ToolNode events to the parent stream. The subgraph itself uses invoke().
    marker = None
    if event_sink.get():
        writer = get_stream_writer()
        marker = event_sink.set(lambda kind, data: writer((kind, data)))
    try:
        sources, mode, symbol, web = reading.collect_materials(ctx.request, plan, ctx.key, history, read)
    finally:
        if marker is not None:
            event_sink.reset(marker)
    if report.decision is None:
        reason = "no_planner"
        if plan.selection_only:
            reason = "selection_only"
        elif ctx.local_read and plan.document:
            reason = "local"
        report.decision = evidence.Decision("unassessed", reason)
        trace.event("research_end", status="unassessed", reason=reason)
    if report.decision.status == "clarify" and ctx.request.question:
        # Never surface free-form planner text as a verified answer.
        return {"sources": [], "answer": (CLARIFICATION, [], "knowledge")}
    if set(report.decision.source_ids).difference(evidence.anchors(sources)):
        report.decision = evidence.Decision("partial", "sources_trimmed")
        trace.event("evidence_trimmed", reason="sources_trimmed")
    # A failed search in a non-empty document can still yield a new search term.
    can_recover = (can_supplement(plan, mode, report, state.get("attempt", 0) + 1)
                   and bool(getattr(getattr(ctx.request, "document", None), "paragraphs", 0)))
    if not ctx.request.question or not (sources or plan.knowledge or web or can_recover):
        if ctx.request.question and not sources:
            trace.event("degradation", reason="no_material")
        body, links, mode, sources = reading.answer_materials(ctx.request, plan, ctx.key, history,
                                                              sources, mode, symbol, web)
        return {"sources": sources, "answer": (body, links, mode)}
    progress("generate", "生成回答")
    return {"sources": sources, "mode": mode, "symbol": symbol, "web": web, "report": report}


def generate(state: State, runtime: Runtime[Context]):
    ctx, plan, history = runtime.context, state["plan"], state["history"]
    attempt = state.get("attempt", 0) + 1
    allow = can_supplement(plan, state["mode"], state["report"], attempt)
    overview = attempt == 1 and reading.can_read_overview(ctx.request, plan, state["sources"], state["report"].remaining)
    decision = state["report"].decision if attempt == 1 else None
    if attempt > 1 and state["action"].name == "request_evidence":
        decision = evidence.Decision("unassessed", "supplemented", missing=state["action"].missing)
    materials, instructions, messages = reading.synthesis_prompt(
        ctx.request, plan, state["mode"], state["sources"], state["web"], history, state["symbol"],
        decision=decision, allow_overview=overview, searches=state["report"].searches if allow else None)
    if state.get("feedback"):
        messages.append(reading.repair_message(plan, state["feedback"]))
    trace.event("generation_input", attempt=attempt, can_lookup=allow, turns=len(history), summary_chars=len(materials["会话摘要"]),
                sources=len(state["sources"]), web_hits=len(state["web"] or ()),
                anchors=evidence.anchors(state["sources"]), **materials.get("阅读范围", {}))
    try:
        raw = reading.request_explanation(messages, ctx.key, timeout=45, preview_fields=("段落",))
    except ModelError:
        trace.event("generation_failed", saved_draft=bool(state.get("verified")))
        if not state.get("verified"):
            raise
        raw = ""
    return {"attempt": attempt, "materials": materials, "instructions": instructions, "raw": raw}


def validate(state: State):
    action = evidence.GenerationAction("answer")
    submitted = "unparsed"
    empty = False
    draft = ([], [], [])
    try:
        result = read_model_object(state["raw"])
        submitted = actions.submitted_action(result)
        if state["plan"].document or submitted == "read_overview":
            action = evidence.generation_action(result)
        if action.name == "invalid":
            draft = ([], [], [actions.feedback(action.error)])
        elif action.name == "answer":
            draft = validate_paragraphs(result, state["sources"], state["web"], state["plan"], state["mode"],
                                        attempt=state["attempt"])
            empty = result.get("段落") == []
    except ModelError as error:
        code = "json_invalid" if submitted == "unparsed" else "paragraphs_invalid"
        action = evidence.GenerationAction("invalid", error=code)
        draft = ([], [], [str(error)])
    trace.event("generation_action", attempt=state["attempt"], action=action.name, status=action.status,
                submitted=submitted, error=action.error or None,
                query_field=action.query_field, request_compliant=action.request_compliant,
                router_review=state["plan"].review, subquestions=len(state["plan"].questions))
    return {"action": action, "draft": draft, "empty": empty}


def new_queries(queries, plan, report, *, fallback=None, queries_missing=False):
    """Bound execution after deduplication. Only proactive requests have fallback inputs."""
    def normalize(q):
        return " ".join(q.split()).casefold()

    tried = {normalize(q) for q in (*report.searches, plan.document_query, *plan.lookups)}
    pending = []
    valid = duplicates = truncated = 0
    source = "model" if fallback is not None else "review"
    for rank, query in enumerate(queries, 1):
        if query is None:
            continue
        valid += 1
        key = normalize(query)
        if key in tried:
            duplicates += 1
            # Bound per-query log volume, even when the model repeats a term many times.
            if duplicates <= MAX_SUPPLEMENT_SEARCHES:
                trace.event("supplement_query", query_source=source, rank=rank, executed=False, reason="duplicate")
            continue
        tried.add(key)
        if len(pending) < MAX_SUPPLEMENT_SEARCHES:
            pending.append(Lookup(rank, source, query))
        else:
            truncated += 1

    reason = None
    if not pending and fallback is not None:
        if not queries:
            reason = "missing" if queries_missing else "empty"
        else:
            reason = "no_valid" if not valid else "duplicate"
        question, missing = fallback
        alternatives = [("question", question), ("missing_information", missing)]
        if plan.follow_up or len(plan.questions) > 1:
            alternatives.reverse()
        for rank, (origin, value) in enumerate(alternatives, 1):
            text = actions.clean_query(value)
            if text is None or normalize(text) in tried:
                continue
            tried.add(normalize(text))
            pending.append(Lookup(rank, origin, text))
    trace.event("supplement_plan", proposed_count=len(queries), valid_count=valid,
                invalid_count=len(queries)-valid, duplicate_count=duplicates, truncated_count=truncated,
                fallback_reason=reason, selected_count=len(pending))
    return tuple(pending)


def dynamic_review_reason(state):
    action = state["action"]
    if action.status in ("partial", "conflict"):
        return action.status
    decision = state["report"].decision
    if decision.status == "partial" or decision.reason == "character_limit":
        return "planner_partial" if decision.reason == "model_stop" else decision.reason
    # Do not forget an unresolved risk merely because the rewrite claims sufficiency.
    return state.get("review_reason", "")


def review(state: State, runtime: Runtime[Context]):
    ctx, plan, attempt = runtime.context, state["plan"], state["attempt"]
    report, action = state["report"], state["action"]
    allow = can_supplement(plan, state["mode"], report, attempt)
    if action.name == "read_overview":
        if attempt == 1 and reading.can_read_overview(ctx.request, plan, state["sources"], report.remaining):
            return {"plan": reading.summary_plan(plan, ctx.request.selection is not None, recovered=True)}
        return {"verified": state.get("verified", []), "degradation": "not_allowed",
                "lookups": (), "feedback": "请仅依据现有材料回答。" if attempt == 1 else ""}
    if action.name == "clarify":
        return {"sources": [], "answer": (CLARIFICATION, [], "knowledge")}
    if action.name == "request_evidence":
        lookups = new_queries(action.queries, plan, report,
                              fallback=(ctx.request.question, action.missing),
                              queries_missing=action.query_field == "missing") if allow else ()
        reason = "no_new_query" if allow else "not_allowed"
        if not lookups:
            trace.event("supplement_skipped", reason=reason)
        return {"lookups": lookups, "verified": state.get("verified", []), "review_reason": "request_evidence",
                "degradation": reason,
                "feedback": "请核对补查取得的原文后回答。" if lookups else ""}

    reason = dynamic_review_reason(state)
    materials = state["materials"]
    if action.status != "unassessed":
        materials = dict(materials, 初稿证据判断=action.status)
    empty = state["empty"] and allow and bool(state["sources"])
    checked, issues, query = review_draft(
        state["draft"], state["sources"], state["web"], plan, materials,
        reading.request_explanation, ctx.key, final=attempt >= 2, allow_lookup=allow, empty=empty,
        dynamic_reason=reason if action.name == "answer" else "")
    trace.event("validation", attempt=attempt, accepted=len(checked), issues=len(issues))
    if checked and not issues:
        return {"answer": assemble_answer(checked, state["web"], plan, state["mode"])}
    lookups = new_queries((query,), plan, report) if query else ()
    if query and not lookups:
        trace.event("supplement_skipped", reason="duplicate")
    retry = bool(lookups) if empty else attempt < 2 and (issues or plan.knowledge)
    if action.name == "invalid":
        degradation = "action_invalid"
    elif state["empty"]:
        degradation = "empty_answer"
    elif not state["draft"][0]:
        degradation = "paragraph_invalid" if state["draft"][2] else "empty_answer"
    else:
        degradation = "review_rejected" if not checked else "partial_answer"
    return {"lookups": lookups if retry else (), "review_reason": reason,
            "degradation": degradation,
            "verified": checked or state.get("verified", []),
            "feedback": (" ".join(issues) or "未生成回答。") if retry else ""}


def read_candidate(ctx, plan, query, tools):
    if ctx.local_read:
        # The SQLite reader uses lookups for selections and document_query otherwise.
        lookups = (query,) if ctx.request.selection else ()
        rows, *_ = ctx.local_read(replace(plan, document_query=query, lookups=lookups, reading="检索"))
        return rows, len(rows), False

    start = len(tools.paragraphs)
    hits = tools.call("search_document", {"query": query, "limit": 3})["items"]
    ids = [r["anchor_id"] for r in hits[:2]]
    read_rejected = False
    if ids and tools.remaining > 4500:
        try:
            tools.call("read_passages", {"anchor_ids": ids, "count": len(ids), "focus": query, "max_chars": 1500})
        except ValueError:
            # The search may have used the last call. Authorization failures still propagate.
            read_rejected = True
    rows = [{"role": f"第 {p['reading_order']} 段", "anchor": p["anchor_id"],
             "text": p["normalized_text"], "section": p.get("section_title")} for p in tools.paragraphs[start:]]
    return rows, len(hits), read_rejected


def merge_candidate(state, question, rows):
    """Merge search snippets and expanded passages without changing old citation positions."""
    original = state["sources"]
    extra = []
    trimmed = False
    for row in rows:
        if any(row["anchor"] == s["anchor"] and row["text"] in s["text"] for s in original + extra):
            continue
        # Replace a shorter new excerpt only if the expanded excerpt also fits.
        proposed = [s for s in extra if s["anchor"] != row["anchor"] or s["text"] not in row["text"]]
        proposed.append(row)
        candidate = original + proposed
        if len(budget_sources(candidate, question, state["plan"], state["history"], state["web"])) == len(candidate):
            extra = proposed
        else:
            trimmed = True
    return extra, trimmed


def supplement(state: State, runtime: Runtime[Context]):
    """One correction, ordered alternatives, one immutable grant and one rewrite at most."""
    ctx, plan = runtime.context, state["plan"]
    progress("search_document", "补查回答所需的原文")
    tools = None if ctx.local_read else DocumentTools(ctx.request.context_id, ctx.token)
    candidates, extra = [], []
    stop = ""
    executed = 0
    for lookup in state["lookups"]:
        meta = {"rank": lookup.rank, "query_source": lookup.source}
        if not stop and tools and tools.remaining < 1500:
            stop = "character_limit"
        if stop:
            trace.event("supplement_query", **meta, executed=False, reason=stop)
            continue
        executed += 1
        try:
            rows, hits, read_rejected = read_candidate(ctx, plan, lookup.text, tools)
        except ValueError:
            # Java may have exhausted the shared grant. Do not spend another call.
            stop = "unavailable"
            trace.event("supplement_query", **meta, executed=True, reason=stop, added=0)
            continue
        except ModelError:
            trace.event("supplement_query", **meta, executed=True, reason="read_failed", added=0)
            raise
        candidates.extend(rows)
        extra, trimmed = merge_candidate(state, ctx.request.question, rows)
        reason = ("added" if extra else "no_hits" if not hits else
                  "context_limit" if trimmed else "duplicate_material")
        trace.event("supplement_query", **meta, executed=True, hits=hits, added=len(extra),
                    anchors=evidence.anchors(extra), reason=reason, read_rejected=read_rejected)
        if extra:
            stop = "not_needed"
        elif read_rejected:
            stop = "unavailable"
    trace.event("supplement", executed_count=executed, added_count=len(extra),
                added=len(extra), anchors=evidence.anchors(extra),
                candidates=evidence.anchors(candidates), unavailable=stop == "unavailable")
    return {"sources": state["sources"] + extra, "lookups": (),
            "degradation": stop if stop in ("unavailable", "character_limit") else "no_new_evidence"}


def partial(state: State, runtime: Runtime[Context]):
    ctx = runtime.context
    trace.event("degradation", attempt=state["attempt"], reason=state["degradation"],
                retained=len(state["verified"]))
    answer = reading.finish_partial(ctx.request, state["plan"], state["mode"], state["web"], state["history"],
                                    ctx.key, list(state["verified"]), state["materials"], state["instructions"])
    return {"answer": answer}


def finalize(state: State):
    body, links, mode = state["answer"]
    sources = state.get("sources", [])
    numbers = source_numbers(body, len(sources), allow_empty=mode in {"knowledge", "web", "memory"}
                             or body == INSUFFICIENT_EVIDENCE)
    evidence.citations(sources, numbers, mode)
    return {"result": {"body": body, "context_mode": mode, "sources": sources, "numbers": numbers,
                       "web_sources": links, "compacted_memory": state["compacted"],
                       "profile_update": state["plan"].profile_update}}


def after_review(state):
    if "answer" in state:
        target = "finalize"
    elif state["attempt"] == 1 and state["plan"].recovered:
        target = "retrieve"
    elif state["lookups"]:
        target = "supplement"
    else:
        target = "generate" if state["feedback"] else "partial"
    trace.event("review_route", attempt=state["attempt"], empty=state["empty"], action=target)
    return target


def after_supplement(state):
    # Evidence-only requests and empty drafts need new material before synthesis.
    if ((state["empty"] or state["action"].name == "request_evidence")
            and len(state["sources"]) == len(state["materials"]["当前文档"])):
        trace.event("supplement_skipped", reason="no_new_evidence")
        return "partial"
    return "generate"


def build_graph():
    graph = StateGraph(State, context_schema=Context)
    for node in (load, decide, recall, retrieve, generate, validate, review, supplement, partial, finalize):
        graph.add_node(node.__name__, trace.stage(node.__name__)(node))
    graph.add_edge(START, "load")
    graph.add_edge("load", "decide")
    graph.add_conditional_edges("decide", lambda s: "finalize" if "answer" in s else
                                "recall" if s["plan"].recall_only else "retrieve",
                                ["recall", "retrieve", "finalize"])
    graph.add_edge("recall", "finalize")
    graph.add_conditional_edges("retrieve", lambda s: "finalize" if "answer" in s else "generate",
                                ["generate", "finalize"])
    graph.add_edge("generate", "validate")
    graph.add_edge("validate", "review")
    graph.add_conditional_edges("review", after_review, ["finalize", "supplement", "generate", "partial", "retrieve"])
    graph.add_conditional_edges("supplement", after_supplement, ["partial", "generate"])
    graph.add_edge("partial", "finalize")
    graph.add_edge("finalize", END)
    return graph.compile()


GRAPH = build_graph()


def run(request, key, *, token=None, history=None, local_read=None):
    trace.event("engine", engine="langgraph")
    context = Context(request, key, token, local_read)
    inputs = {"history": history or []}
    config = {"recursion_limit": 16}
    sink = event_sink.get()
    with tracing_context(enabled=False):
        if not sink:
            return GRAPH.invoke(inputs, config, context=context)["result"]
        # Only public events enter the existing SSE protocol. State and drafts stay internal.
        def publish(kind, data):
            get_stream_writer()((kind, data))

        marker = event_sink.set(publish)
        try:
            for kind, update in GRAPH.stream(inputs, config, context=context, stream_mode=["custom", "updates"]):
                if kind == "custom":
                    sink(*update)
                elif "finalize" in update:
                    result = update["finalize"]["result"]
            return result
        finally:
            event_sink.reset(marker)
