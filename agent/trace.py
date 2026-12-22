"""Metadata-only diagnostics. Never put request text, credentials or exception messages here."""
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import datetime, timedelta, timezone
from functools import wraps
import json
import logging
import os
from pathlib import Path
import re
from threading import Lock
from time import perf_counter
from uuid import uuid4


_current = ContextVar("assistant_trace", default=None)
_stage = ContextVar("assistant_stage", default="request")
_usage = ContextVar("assistant_usage", default=None)
_lock = Lock()
_warned = False
_MAX_BYTES = 10 * 1024 * 1024
_MAX_FILES = 14
_ROOT = Path(__file__).resolve().parents[1]


def _append(folder, component, now, line):
    """One local writer per component, UTC day/size rollover, limited disk usage."""
    with _lock:
        folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        path = folder / f"{component}-{now:%Y%m%d}.jsonl"
        rotate = path.exists() and path.stat().st_size + len(line) > _MAX_BYTES
        if rotate:
            path.rename(folder / f"{path.stem}-{now:%H%M%S%f}.jsonl")
        if not path.exists():
            files = sorted((f for f in folder.glob(f"{component}-*.jsonl")
                            if re.fullmatch(component + r"-\d{8}(-\d{12})?\.jsonl", f.name)),
                           key=lambda p: p.stat().st_mtime, reverse=True)
            cutoff = (now - timedelta(days=13)).strftime("%Y%m%d")
            for i, old in enumerate(files):
                if i >= _MAX_FILES - 1 or old.name.split("-")[1][:8] < cutoff:
                    old.unlink()
        flags = os.O_WRONLY | os.O_APPEND | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0)
        with os.fdopen(os.open(path, flags, 0o600), "ab") as out:
            out.write(line)


def event(name, **fields):
    global _warned
    trace = _current.get()
    if trace is None:
        return
    try:
        now = datetime.now(timezone.utc)
        row = dict(ts=now.isoformat(timespec="milliseconds"), trace_id=trace["id"],
                   component=trace["component"], event=name, stage=_stage.get(),
                   elapsed_ms=round((perf_counter()-trace["start"])*1000, 2), **fields)
        _append(trace["folder"], trace["component"], now, (json.dumps(row, separators=(",", ":"))+"\n").encode())
    except Exception:
        if not _warned:
            _warned = True
            logging.getLogger(__name__).warning("Assistant trace unavailable. Check log directory and permissions.")


@contextmanager
def request(component, operation, trace_id=None, *, folder=None):
    if os.getenv("READER_AI_TRACE", "1").lower() in ("0", "false", "off"):
        yield None
        return
    if not isinstance(trace_id, str) or not re.fullmatch("[a-f0-9]{32}", trace_id):
        trace_id = uuid4().hex
    folder = Path(os.getenv("READER_AI_TRACE_DIR") or folder or _ROOT / ".platform/ai-traces")
    state = dict(id=trace_id, component=component, start=perf_counter(), folder=folder, status="ok")
    token = _current.set(state)
    event("start", operation=operation)
    try:
        yield trace_id
    except BaseException as exc:
        event("end", status="error", error=type(exc).__name__)
        raise
    else:
        event("end", status=state["status"])
    finally:
        _current.reset(token)


@contextmanager
def stage(name):
    if _current.get() is None:
        yield
        return
    token = _stage.set(name)
    start = perf_counter()
    info = {}
    try:
        yield
    except BaseException as exc:
        info["error"] = type(exc).__name__
        raise
    finally:
        event("stage", duration_ms=round((perf_counter()-start)*1000, 2), **info)
        _stage.reset(token)


def observe_model(fn):
    @wraps(fn)
    def call(messages, *args, **kwargs):
        if _current.get() is None:
            return fn(messages, *args, **kwargs)
        usage = {}
        token = _usage.set(usage)
        start = perf_counter()
        try:
            return fn(messages, *args, **kwargs)
        except BaseException as exc:
            usage["error"] = type(exc).__name__
            raise
        finally:
            _usage.reset(token)
            event("model", duration_ms=round((perf_counter()-start)*1000, 2),
                  input_tokens=usage.get("prompt_tokens"), output_tokens=usage.get("completion_tokens"),
                  error=usage.get("error"), http_status=usage.get("http_status"))
    return call


def record_usage(response):
    usage = _usage.get()
    data = response.get("usage") if usage is not None and isinstance(response, dict) else None
    if isinstance(data, dict):
        for key in ("prompt_tokens", "completion_tokens"):
            if type(data.get(key)) is int:
                usage[key] = data[key]


def http_error(status):
    if _usage.get() is not None and type(status) is int:
        _usage.get()["http_status"] = status


def background(fn):
    # Propagate only the trace. Copying all context would change SSE progress/preview handling.
    trace = _current.get()
    @wraps(fn)
    def run(*args, **kwargs):
        token = _current.set(trace)
        try:
            return fn(*args, **kwargs)
        finally:
            _current.reset(token)
    return run


def local_response(status, data):
    if _current.get() is not None:
        if status >= 400:
            _current.get()["status"] = "error"
        event("response", status_code=status, answer_id=data.get("answer_id"), mode=data.get("context_mode"))


def decision(*, candidates, result, scope, strict, offline, no_document):
    event("router", candidates=candidates, model_recall=result.get("会话回顾") is True,
          model_follow_up=result.get("承接上轮") is True, model_linked=result.get("关联历史") is True,
          linked=result.get("关联历史") is True, document_scope=scope, model_scope=result["原文"],
          web=bool(result["网页检索词"].strip()), strict=strict, offline=offline, no_document=no_document)


def selection(plan, total, summary_chars, kept, reason):
    """Indices refer to the effective window in chronological order, including compaction fallback."""
    event("selection", turns=total, kept=kept, dropped=[i for i in range(total) if i not in kept],
          reason=reason, recall=plan.recall, recall_only=plan.recall_only, follow_up=plan.follow_up,
          document=plan.document, reading=plan.reading, subquestions=len(plan.questions),
          web=bool(plan.web_query), blocked_web=plan.blocked_web, summary_chars=summary_chars if plan.recall
          else len(plan.focus.summary) if plan.focus else 0)
