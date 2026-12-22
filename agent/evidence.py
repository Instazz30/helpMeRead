"""Request-scoped document decisions. Trace identifiers and bounded enums only."""
from dataclasses import dataclass, field
from typing import Optional

from agent import trace


@dataclass(frozen=True)
class Decision:
    status: str
    reason: str
    source_ids: tuple = ()
    missing: str = field(default="", repr=False)


@dataclass
class ResearchReport:
    decision: Optional[Decision] = None
    searches: set = field(default_factory=set, repr=False)
    remaining: Optional[int] = None


@dataclass(frozen=True)
class GenerationAction:
    name: str
    status: str = "unassessed"
    queries: tuple[Optional[str], ...] = field(default=(), repr=False)
    missing: str = field(default="", repr=False)
    error: str = ""
    query_field: Optional[str] = None

    @property
    def request_compliant(self):
        """Measure adherence to the prompt independently of executable fallback plans."""
        if self.query_field is None:
            return None
        return self.name == "request_evidence" and 1 <= len(self.queries) <= 3 and all(self.queries)


def generation_action(result):
    # Keep native and non-AI readers importable without the optional graph dependencies.
    from agent.actions import parse_action
    return parse_action(result)


def anchors(sources):
    # Zero represents the selection, which can span several paragraphs.
    values = (0 if s.get("role") == "选中的文字" else s.get("anchor") for s in sources)
    return list(dict.fromkeys(i for i in values if type(i) is int))


def coverage(request, plan, mode, sources):
    ids = anchors(sources)
    total = getattr(getattr(request, "document", None), "paragraphs", None)
    scope = ("none" if not plan.document else "selection_only" if plan.selection_only else
             "full" if mode == "full" else "selection_context" if mode == "selection" else
             "overview" if mode == "overview" else "partial")
    return dict(coverage=scope, total_paragraphs=total if scope not in {"none", "selection_only"} else None,
                provided_paragraphs=sum(i > 0 for i in ids), selection_included=0 in ids,
                full_document_available=scope == "full")


def citations(sources, numbers, mode):
    cited = [sources[n-1] for n in numbers]
    trace.event("citations", mode=mode, numbers=list(numbers), anchors=anchors(cited))
