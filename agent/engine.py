"""Process-level migration switch. Never replay a failed request on another engine."""
import os


def use_graph():
    name = os.getenv("AGENT_ENGINE", "langgraph").strip().lower()
    if name not in {"legacy", "langgraph"}:
        raise ValueError("AGENT_ENGINE 仅支持 langgraph 或 legacy。")
    return name == "langgraph"


def workflow():
    # Local reading and annotations remain usable without the optional AI stack.
    try:
        from agent import workflow as graph
    except ModuleNotFoundError as error:
        from explanation import ModelError
        raise ModelError("请用安装了 agent/requirements.txt 的 Python 环境启动阅读助手。") from error
    return graph
