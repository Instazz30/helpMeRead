"""只读查看最近一条问答，或按 trace_id / 回答编号关联本地日志。"""
import argparse
from datetime import datetime
import json
import os
from pathlib import Path
import re


def events(folder, local):
    prefix = "local" if local else "(?:platform|agent)"
    for path in folder.glob("*.jsonl"):
        if path.is_symlink() or not re.fullmatch(prefix + r"-\d{8}(?:-\d{12,13})?\.jsonl", path.name):
            continue
        try:
            with path.open("rb") as source:
                for line in source:
                    try:
                        row = json.loads(line)
                        yield datetime.fromisoformat(row["ts"].replace("Z", "+00:00")), row
                    except (KeyError, ValueError, TypeError, AttributeError):
                        continue  # A writer may still be appending the last line.
        except FileNotFoundError:
            continue


def lookup(folder, local=False, trace_id=None, answer_id=None):
    if not trace_id:
        def matches(row):
            if answer_id is not None:
                return row.get("answer_id") == answer_id
            return row.get("event") == "start" and row.get("operation") in {"stream", "ask", "explain", "answer"}
        _, trace_id = max(((ts, r["trace_id"]) for ts, r in events(folder, local) if matches(r)), default=(None, None))
    if not trace_id:
        return []
    rows = [r for _, r in sorted(((ts, r) for ts, r in events(folder, local)
                                  if r.get("trace_id") == trace_id), key=lambda pair: pair[0])]
    history = next((r for r in rows if r["event"] == "history"), {})
    fallback = next((r["fallback_turns"] for r in rows if r["event"] == "window"), 0)
    ids = (history.get("older_ids", [])[-fallback:] if fallback else []) + history.get("ids", [])
    for row in rows:
        if row["event"] == "selection" and row["turns"] == len(ids):
            for key in ("kept", "dropped"):
                row[key + "_ids"] = [ids[i] for i in row[key] if isinstance(i, int) and 0 <= i < len(ids)]
    return rows


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    scope = parser.add_mutually_exclusive_group()
    scope.add_argument("--trace-id")
    scope.add_argument("--answer-id", type=int)
    parser.add_argument("--local", action="store_true", help="查看单机版")
    parser.add_argument("--dir", type=Path, help="覆盖日志目录")
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[1]
    folder = args.dir or Path(os.getenv("READER_AI_TRACE_DIR") or root / (".reader" if args.local else ".platform") / "ai-traces")
    rows = lookup(folder, args.local, args.trace_id, args.answer_id)
    if not rows:
        parser.exit(1, "未找到匹配的问答记录。\n")
    print("trace_id", rows[0]["trace_id"])
    for row in rows:
        fields = " ".join(f"{key}={value}" for key, value in row.items()
                          if key not in {"ts", "trace_id", "component", "event"} and value is not None)
        print(row["ts"], row["component"], row["event"], fields)
    calls = [r for r in rows if r["event"] == "model"]
    known = [r for r in calls if r.get("input_tokens") is not None and r.get("output_tokens") is not None]
    print(f"模型调用 {len(calls)} 次，其中 {len(known)} 次返回了用量。")
    if known:
        print("已知输入 Token", sum(r["input_tokens"] for r in known), "已知输出 Token", sum(r["output_tokens"] for r in known))


if __name__ == "__main__":
    main()
