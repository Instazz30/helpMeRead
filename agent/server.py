"""Internal, stateless reading API. Java owns authentication and persistence."""

import os
from pathlib import Path
import re
import sys
import asyncio
import hashlib
import json
import subprocess
import tempfile
import logging
import queue
import threading
from typing import Annotated

from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from agent.service_security import ServiceAccess

access = ServiceAccess(os.environ)

from explanation import ModelError
from agent.reading_assistant import answer_reading_question
from agent.conversation import summarize_title
from assistant_events import event_sink
from agent import engine, trace


if engine.use_graph():
    # Fail startup on a broken install instead of failing the first reader's request.
    engine.workflow()
    from agent import provider, research_graph


app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, redirect_slashes=False)


@app.middleware("http")
async def internal_only(request: Request, call_next):
    # Authenticate before FastAPI reads or validates the document or question.
    server = request.scope.get("server")
    headers = request.headers
    blocked = {"origin", "referer", "cookie", "forwarded", "x-real-ip", "x-reader-proxy-token"}
    if (not request.client or request.client.host != "127.0.0.1" or not server or server[0] != "127.0.0.1"
            or headers.getlist("host") != [f"127.0.0.1:{server[1]}"] or request.scope["query_string"]
            or any(k in blocked or k.startswith(("x-forwarded-", "sec-fetch-")) for k in headers)):
        return JSONResponse({"detail": "Forbidden"}, status_code=403)
    supplied = [value for name,value in request.scope["headers"] if name.lower()==b"authorization"]
    local_probe = not access.production and request.method=="GET" and request.scope["path"]=="/health"
    if not (local_probe and not supplied) and (len(supplied)!=1 or not access.accepts(supplied[0])):
        return JSONResponse({"detail": "Unauthorized"}, status_code=401)
    return await call_next(request)


@app.exception_handler(RequestValidationError)
async def invalid_request(request, error):
    # The default validation response can include the rejected input.
    return JSONResponse({"detail": "请求格式无效。"}, status_code=422)


class Paragraph(BaseModel):
    anchor_id: int
    reading_order: int
    normalized_text: str


class Selection(BaseModel):
    quote: str = Field(min_length=1, max_length=4000)
    first: int
    last: int


class HistoryTurn(BaseModel):
    question: str = Field(max_length=1000)
    answer: str = Field(max_length=1200)
    quote: str = Field(default="", max_length=300)
    evidence_hint: str = Field(default="", max_length=160)


class DocumentMetadata(BaseModel):
    title: str = Field(default="", max_length=100)
    sections: list[Annotated[str, Field(max_length=60)]] = Field(default_factory=list, max_length=6)
    characters: int = Field(ge=0,le=8000000)
    paragraphs: int = Field(ge=0,le=200000)


class ReadingQuestion(BaseModel):
    model_config = ConfigDict(extra="forbid")
    context_id: str = Field(pattern=r"^[a-f0-9]{64}$")
    document: DocumentMetadata
    selection: Selection | None = None
    question: str | None = Field(default=None, max_length=1000)
    history: list[HistoryTurn] = Field(default_factory=list, max_length=7)
    learning: dict[str, str] = Field(default_factory=dict, max_length=3)
    preferred_name: str | None = Field(default=None, max_length=40)
    memory_summary: str = Field(default="", max_length=2800)
    older_history: list[HistoryTurn] = Field(default_factory=list, max_length=24)


@app.post("/title")
def title(history: list[HistoryTurn], x_trace_id: str = Header(default="")):
    if not 1 <= len(history) <= 4:
        raise HTTPException(400, "标题上下文无效。")
    with trace.request("agent", "title", x_trace_id):
        return {"title": summarize_title([turn.model_dump() for turn in history])}


@app.get("/health")
def health():
    return {"ok": True}


def traced_answer(question, trace_id, operation):
    with trace.request("agent", operation, trace_id):
        result = answer_reading_question(question, access.callback)
        trace.event("answer", mode=result["context_mode"], citations=len(result["numbers"]))
        return result


@app.post("/answer")
def answer(request: ReadingQuestion, x_trace_id: str = Header(default="")):
    try:
        return traced_answer(request, x_trace_id, "answer")
    except ValueError as error:
        raise HTTPException(400, str(error)) from error
    except ModelError as error:
        raise HTTPException(502, str(error)) from error


class StreamClosed(Exception):
    pass


@app.post("/answer/stream")
async def answer_stream(question: ReadingQuestion, x_trace_id: str = Header(default="")):
    events = queue.Queue(maxsize=32)
    cancelled = threading.Event()

    def publish(event, data):
        while not cancelled.is_set():
            try:
                events.put((event, data), timeout=0.2)
                return
            except queue.Full:
                continue
        raise StreamClosed()

    def run():
        sink = event_sink.set(publish)
        try:
            try:
                result = traced_answer(question, x_trace_id, "stream")
            except (ValueError, ModelError) as error:
                publish("error", {"message": str(error)})
            except StreamClosed:
                return
            except Exception:
                logging.getLogger(__name__).exception("Assistant stream failed")
                publish("error", {"message": "阅读助手暂时无法回答，请重试。"})
            else:
                publish("result", result)
        except StreamClosed:
            pass
        finally:
            event_sink.reset(sink)

    async def stream():
        worker = asyncio.create_task(asyncio.to_thread(run))
        loop = asyncio.get_running_loop()
        heartbeat = loop.time() + 8
        try:
            while True:
                try:
                    event, body = events.get_nowait()
                except queue.Empty:
                    if loop.time() >= heartbeat:
                        yield ": heartbeat\n\n"
                        heartbeat = loop.time() + 8
                    await asyncio.sleep(0.05)
                    continue
                yield f"event: {event}\ndata: {json.dumps(body, ensure_ascii=False)}\n\n"
                if event in ("result", "error"):
                    break
        finally:
            cancelled.set()
            if worker.done():
                worker.result()

    return StreamingResponse(stream(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})


def parse_file(path, kind):
    root = Path(__file__).resolve().parents[1]
    environment = {name: os.environ[name] for name in ("PATH", "LANG", "LC_ALL", "TMPDIR") if name in os.environ}
    environment["NODE_PATH"] = str(root / "parser/node_modules")
    environment["READER_PDF_ASSETS"] = os.environ.get("READER_PDF_ASSETS", "")
    try:
        result = subprocess.run(["node", "--max-old-space-size=512", str(root / "parser/parse.mjs"), str(path), kind],
                                env=environment, capture_output=True, timeout=90)
    except subprocess.TimeoutExpired as error:
        raise HTTPException(422, "文档解析超时，请拆分文件后重试。") from error
    if result.returncode:
        message = "文档解析失败，请检查文件是否完整或需要密码。"
        try:
            detail = json.loads(result.stderr.decode(errors="replace").strip().splitlines()[-1]).get("error", "")
            if re.search(r"[\u4e00-\u9fff]", detail) and len(detail) < 200 and not any(mark in detail for mark in ["/", "\\", "node_modules"]):
                message = detail
        except (ValueError, IndexError):
            pass
        raise HTTPException(422, message)
    if len(result.stdout) > 60 * 1024 * 1024:
        raise HTTPException(422, "文档解析结果过大，请拆分文件后重试。")
    return json.loads(result.stdout)


@app.post("/parse")
async def parse_document(request: Request, x_document_format: str = Header(), x_content_sha256: str = Header()):
    if x_document_format not in {"pdf", "md", "docx"}:
        raise HTTPException(400, "不支持这个文件格式。")
    digest = hashlib.sha256()
    length = 0
    with tempfile.TemporaryDirectory(prefix="reader-parse-") as temporary:
        path = Path(temporary) / "document"
        with path.open("wb") as output:
            async for block in request.stream():
                length += len(block)
                if length > 50 * 1024 * 1024:
                    raise HTTPException(413, "文件超过 50 MB。")
                digest.update(block)
                output.write(block)
        if digest.hexdigest() != x_content_sha256:
            raise HTTPException(400, "文件完整性校验失败。")
        return await asyncio.to_thread(parse_file, path, x_document_format)
