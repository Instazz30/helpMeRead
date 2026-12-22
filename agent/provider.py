"""LangChain transport for DeepSeek. Search uses the provider's separate API."""
from contextlib import contextmanager
import socket
import ssl

import httpx2
import openai
from langchain_deepseek import ChatDeepSeek
from langsmith import tracing_context

from agent import trace
from assistant_events import answer_preview, emit, event_sink
from explanation import ENDPOINT, MODEL, ModelError, provider_error


@contextmanager
def chat(key, timeout, limit):
    # Resolve current proxies on every request. The synthesis graph owns retries.
    try:
        with tracing_context(enabled=False), httpx2.Client(follow_redirects=False) as client:
            model = ChatDeepSeek(model=MODEL, api_key=key, base_url=ENDPOINT.removesuffix("/chat/completions"),
                                 http_client=client, max_retries=0, timeout=timeout, max_tokens=limit,
                                 extra_body={"thinking": {"type": "disabled"}}, stream_usage=True)
            if str(model.root_client.base_url).rstrip("/") != ENDPOINT.removesuffix("/chat/completions"):
                raise ModelError("请检查 DeepSeek 服务地址，不支持转发到其他模型网关。")
            yield model
    except openai.APIStatusError as exc:
        raise provider_error(exc.status_code) from exc
    except (openai.APITimeoutError, httpx2.TimeoutException) as exc:
        raise ModelError("等待 DeepSeek 回复超时，请稍后重试。") from exc
    except (openai.APIConnectionError, httpx2.TransportError, OSError) as exc:
        cause = exc
        while cause.__cause__ is not None and cause.__cause__ is not cause:
            cause = cause.__cause__
        if isinstance(cause, socket.gaierror):
            raise ModelError("无法解析 DeepSeek 或代理地址，请检查 DNS 和代理设置。") from exc
        if isinstance(cause, ssl.SSLCertVerificationError):
            raise ModelError("DeepSeek 证书验证失败，请检查系统时间、证书和代理配置。") from exc
        raise ModelError("无法连接 DeepSeek，请检查网络和系统代理后重试。") from exc
    except (openai.OpenAIError, httpx2.HTTPError, ValueError, KeyError, IndexError, TypeError) as exc:
        raise ModelError("DeepSeek 返回的数据格式异常，请重试。") from exc


def observe(message):
    usage = message.usage_metadata
    if usage:
        trace.record_usage({"usage": {"prompt_tokens": usage.get("input_tokens"),
                                      "completion_tokens": usage.get("output_tokens")}})
    reason = message.response_metadata.get("finish_reason")
    if reason and reason not in {"stop", "tool_calls"}:
        raise ModelError("DeepSeek 未完整生成回答，请缩小问题范围后重试。")
    return reason


def complete(messages, key, timeout, preview_fields):
    with chat(key, timeout, 3000 if "段落" in preview_fields else 1200) as model:
        # Use raw JSON mode so that only our strict parser accepts the final reply.
        bound = model.bind(response_format={"type": "json_object"})
        if preview_fields and event_sink.get():
            emit("preview", text="")
            content = previous = ""
            finished = False
            for chunk in bound.stream(messages):
                if observe(chunk) == "stop":
                    finished = True
                if chunk.content:
                    content += chunk.content
                    preview = answer_preview(content, preview_fields)
                    if preview != previous:
                        emit("preview", text=preview)
                        previous = preview
            if not finished:
                raise ModelError("回答连接提前结束，请重试。")
        else:
            message = bound.invoke(messages)
            observe(message)
            content = message.content
        if not isinstance(content, str) or not content.strip():
            raise ModelError("DeepSeek 返回了空回答，请重试。")
        return content


def choose_tools(messages, key, tools):
    with chat(key, 35, 900) as model:
        reply = model.bind_tools(tools, tool_choice="auto").invoke(messages)
        observe(reply)
        # The research graph can correct invalid calls within its existing two steps.
        return reply
