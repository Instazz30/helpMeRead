"""Bounded, read-only document subgraph. No credentials in messages or graph state."""
from dataclasses import dataclass, field
import json

from langchain.messages import AIMessage, HumanMessage
from langchain.tools import ToolRuntime, tool
from langgraph.graph import END, START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode
from langgraph.runtime import Runtime
from langsmith import tracing_context

from agent import document_tools as documents, trace
from agent.evidence import Decision
from explanation import ModelError, read_model_object


@dataclass
class Access:
    document: documents.DocumentTools
    key: str = field(repr=False)
    visible: set
    used: set = field(default_factory=set)


class Research(MessagesState):
    steps: int
    decision: Decision


def document_tool(spec):
    name = spec["name"]
    schema = spec["parameters"]

    @tool(name, description=spec["description"], args_schema=schema)
    def execute(runtime: ToolRuntime, **arguments) -> dict:
        access = runtime.context
        signature = (name, json.dumps(arguments, sort_keys=True))
        if (arguments.keys() - schema["properties"].keys() or signature in access.used
                or access.document.remaining < 1500):
            trace.event("research_skipped", reason="duplicate" if signature in access.used else
                        "character_limit" if access.document.remaining < 1500 else "invalid_arguments")
            return {"error": "查询重复、参数无效或预算不足。请依据已有材料判断。"}
        access.used.add(signature)
        try:
            result = access.document.call(name, arguments)
            access.visible.update(row["anchor_id"] for row in result["items"]
                                  if row.get("normalized_text") and type(row.get("anchor_id")) is int)
            return result
        except ValueError:
            trace.event("research_skipped", reason="tool_rejected")
            return {"error": "范围或检索词无效，请换一个工具参数；不得编造缺失内容。"}

    return execute


TOOLS = [document_tool(item["function"]) for item in documents.TOOLS]


def parse_decision(content, visible):
    """Accept only evidence the planner has actually seen. Unknown output is never success."""
    invalid = Decision("need_more", "invalid_decision")
    if not isinstance(content, str):
        return invalid, ""
    try:
        data = read_model_object(content)
    except ModelError:
        return invalid, ""
    status = data.get("status")
    if status is None and type(data.get("ready")) is bool:
        if data["ready"] and visible:
            return Decision("unassessed", "legacy_ready"), ""
        status = "need_more"
    if status == "need_more":
        query = data.get("query")
        if isinstance(query, str) and 0 < len(query.strip()) <= 100:
            return Decision(status, "search"), query.strip()
        return Decision(status, "missing_action"), ""
    if status == "clarify":
        return Decision(status, "ambiguous"), ""
    if status not in ("partial", "sufficient"):
        return invalid, ""
    ids = data.get("source_ids", [])
    if (not isinstance(ids, list) or len(ids) > 80 or (status == "sufficient" and not ids)
            or any(type(i) is not int or i not in visible for i in ids)):
        return Decision("need_more", "invalid_sources"), ""
    missing = data.get("missing_information", "")
    if not isinstance(missing, str) or (status == "sufficient" and missing.strip()):
        return invalid, ""
    return Decision(status, "model_stop", tuple(dict.fromkeys(ids)), missing.strip()[:200]), ""


def decide(state: Research, runtime: Runtime[Access]):
    access = runtime.context
    step = state["steps"] + 1
    try:
        message = documents.plan(state["messages"], access.key)
    except ModelError:
        if not access.document.paragraphs:
            raise
        return {"decision": Decision("partial", "planner_unavailable"), "steps": step}
    if isinstance(message, dict):
        message = AIMessage(content=message.get("content") or "", additional_kwargs=message)
    valid = []
    for call in message.tool_calls:
        if (call.get("id") and call["name"] in {t.name for t in TOOLS}
                and isinstance(call.get("args"), dict) and not any(c["id"] == call["id"] for c in valid)):
            valid.append(call)
        if len(valid) == 3:
            break
    if valid:
        decision = Decision("need_more", "tool_calls")
    elif message.tool_calls or message.invalid_tool_calls:
        decision = Decision("need_more", "invalid_tool")
    else:
        decision, query = parse_decision(message.content, access.visible)
        if query:
            valid.append({"id": f"search-{step}", "name": "search_document", "args": {"query": query}})
    trace.event("research_step", step=step, calls=len(valid), status=decision.status, reason=decision.reason)
    # Preserve complete tool-call pairs. Don't replay arbitrary malformed provider text.
    if decision.status == "need_more" and not valid:
        reply = HumanMessage(content="上次没有得到有效决策。请调用原文工具，或按要求返回状态和有效的原文编号。")
    else:
        reply = AIMessage(content="", tool_calls=valid)
    return {"messages": [reply], "steps": step, "decision": decision}


def next_step(state: Research, runtime: Runtime[Access]):
    if state["steps"] >= 2 or runtime.context.document.remaining < 1500:
        return END
    return "decide"


def after_decision(state: Research, runtime: Runtime[Access]):
    if state["decision"].status != "need_more":
        return END
    if getattr(state["messages"][-1], "tool_calls", None):
        return "tools"
    return next_step(state, runtime)


def build_graph():
    graph = StateGraph(Research, context_schema=Access)
    graph.add_node("decide", decide)
    # One shared document grant has a cumulative budget, so order its reads.
    graph.add_node("tools", ToolNode(TOOLS, handle_tool_errors=False))
    graph.add_edge(START, "decide")
    graph.add_conditional_edges("decide", after_decision, ["tools", "decide", END])
    graph.add_conditional_edges("tools", next_step, ["decide", END])
    return graph.compile()


GRAPH = build_graph()


def run(messages, document, key, initial_anchors):
    # Initial planner input is capped independently of the final synthesis budget.
    visible = set(initial_anchors)
    with tracing_context(enabled=False):
        result = GRAPH.invoke({"messages": messages, "steps": 0}, {"max_concurrency": 1, "recursion_limit": 6},
                              context=Access(document, key, visible))
    decision = result["decision"]
    if decision.status == "need_more":
        reason = "character_limit" if document.remaining < 1500 else "step_limit"
        return Decision("partial", reason)
    return decision
