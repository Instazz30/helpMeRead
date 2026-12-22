"""Build a bounded working set from the caller's authorized conversation and document."""
from dataclasses import dataclass
import re

from agent import trace
from agent.focus import CITATION, conversation_turn
from retrieval import query_terms


RECENT_TURNS = 5
RESTART = re.compile(r"^\s*重新开始(?:[，,。.!！、\s]|$)")
NOISE = {"这个", "那个", "之前", "前面", "上次", "刚才", "文中", "这里", "使用", "可以", "如果", "一个",
         "解释", "说明", "还是", "一下", "举例", "里面", "其中", "现在", "内容", "我们", "情况", "问题", "用户", "服务", "更多", "越来", "越多", "关于", "那么", "就是", "之前的"}


def phrases(value, limit, length):
    if not isinstance(value, list):
        return ()
    items = (" ".join(CITATION.sub("", v).split())[:length] for v in value if isinstance(v, str))
    return tuple(dict.fromkeys(item for item in items if item))[:limit]


def score(terms, text):
    lowered = text.casefold()
    return sum(min(8, len(term)) for term in terms if term in lowered)


def relevant(question, history, summary):
    """Only retrieve older turns when a topic matches. Never guess a bare 'why' from a summary."""
    terms = [t for t in query_terms(question) if len(t) > 1 and t not in NOISE]
    ranked = []
    for i, turn in enumerate(history):
        text = " ".join(turn.get(k, "") for k in ("question", "answer", "quote", "evidence_hint"))
        weight = score(terms, text)
        if weight:
            ranked.append((weight, i))
    matches = {i for _, i in sorted(ranked, reverse=True)[:3]}
    lines = re.split(r"[\r\n]+|(?<=[。！？；])", CITATION.sub("", summary))
    snippets = [line.strip() for line in lines if line.strip() and score(terms, line)]
    return matches, "\n".join(snippets)[-1200:]


@dataclass(frozen=True)
class ConversationFocus:
    turns: tuple = ()
    summary: str = ""
    indices: tuple = ()

    def for_router(self):
        return [{"问题": row["question"][:400], "回答": row["answer"][:240], "选区": row["quote"]}
                for row in self.turns]

    def older(self):
        return ConversationFocus(self.turns[:-RECENT_TURNS], self.summary, self.indices[:-RECENT_TURNS])


def recent_indices(history):
    return tuple(range(max(0, len(history) - RECENT_TURNS), len(history)))


def candidates(question, history, memory):
    matched, summary = relevant(question, history[:-RECENT_TURNS], memory)
    indices = tuple(sorted(matched)) + recent_indices(history)
    return ConversationFocus(tuple(conversation_turn(history[i]) for i in indices), summary, indices)


def select_history(plan, history, memory, *, restart):
    """Use the same positions for generation and tracing, even for repeated text."""
    if restart:
        indices, reason = (), "restart"
    elif plan.recall:
        indices, reason = range(len(history)), "recall"
    else:
        older = plan.focus.indices if plan.focus else ()
        indices = older + recent_indices(history)
        reason = "related_older" if older else "recent"
    trace.selection(plan, len(history), len(memory), list(indices), reason)
    return [conversation_turn(history[i]) for i in indices]


def budget_sources(sources, question, plan, history, web_sources):
    """Character budget, not a tokenizer. Retain original anchors and keep the selection first."""
    used = len(question) + sum(len(s["text"]) for s in web_sources or ())
    used += sum(sum(len(v) for v in turn.values()) for turn in history)
    if plan.focus:
        used += len(plan.focus.summary)
    remaining = max(8000, 27500 - used)
    if len(sources) <= 80 and sum(len(s["text"]) for s in sources) <= remaining:
        return sources
    terms = query_terms(" ".join((question, plan.document_query, *plan.lookups)))

    def priority(i):
        item = sources[i]
        pinned = item["role"] in ("选中的文字", "文档中的主要释义", "文档中的定义或初始化")
        return (i == 0 and item["role"] == "选中的文字", pinned, score(terms, item["text"]))

    keep = {}
    for i in sorted(range(len(sources)), key=priority, reverse=True):
        item = sources[i]
        if len(item["text"]) <= remaining:
            keep[i] = item
            remaining -= len(item["text"])
        if len(keep) == 80 or remaining <= 0:
            break
    return [keep[i] for i in sorted(keep)]


def document_digest(sources):
    """Extract a navigation summary solely from this version's retrieved passages."""
    groups = {}
    for item in sources:
        heading = item.get("section") or item["role"]
        if heading in groups or not item["text"].strip():
            continue
        groups[heading] = re.split(r"(?<=[。！？])|\n", item["text"].strip(), maxsplit=1)[0][:96]
    if len(groups) < 3:
        return []
    rows = list(groups.items())
    count = min(len(rows), 8)
    return [{"章节或位置": rows[i][0][:80], "摘句": rows[i][1]}
            for i in (round(j * (len(rows) - 1) / (count - 1)) for j in range(count))]
