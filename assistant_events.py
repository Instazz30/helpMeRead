"""Public progress and provisional answer text for one assistant request."""
import json
import re
from contextvars import ContextVar


event_sink = ContextVar("assistant_event_sink", default=None)


def emit(event, **data):
    sink = event_sink.get()
    if sink is not None:
        sink(event, data)


def progress(stage, label, **details):
    emit("progress", stage=stage, label=label, **details)


def answer_preview(raw, fields):
    """Decode only the top-level display fields, including an unfinished JSON string."""
    start = raw.find("{")
    if start < 0 or raw[:start].strip() not in ("", "```", "```json"):
        return ""
    decoder = json.JSONDecoder()
    values = {}
    cursor = start + 1
    while cursor < len(raw):
        key_match = re.match(r'\s*("(?:[^"\\]|\\.)*")\s*:\s*', raw[cursor:])
        if not key_match:
            break
        key = json.loads(key_match[1])
        cursor += key_match.end()
        if key == "段落" and key in fields:
            return paragraph_preview(raw[cursor:], decoder)
        try:
            value, cursor = decoder.raw_decode(raw, cursor)
        except ValueError:
            if key in fields and raw[cursor:cursor + 1] == '"':
                part = re.match(r'"((?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*)', raw[cursor:])
                if part:
                    try:
                        values[key] = json.loads('"' + part[1] + '"').encode("utf-16", "surrogatepass").decode("utf-16", "ignore")
                    except ValueError:
                        pass
            break
        if key in fields and isinstance(value, str):
            values[key] = value.encode("utf-16", "surrogatepass").decode("utf-16", "ignore")
        delimiter = re.match(r"\s*,", raw[cursor:])
        if not delimiter:
            break
        cursor += delimiter.end()
    return "\n\n".join(values[key] for key in fields if values.get(key))


def paragraph_preview(raw, decoder):
    # Only expose the display field. Never stream quotes or internal checklists.
    if not raw.startswith("["):
        return ""
    parts = []
    cursor = 1
    while cursor < len(raw):
        cursor += re.match(r"\s*", raw[cursor:]).end()
        if raw[cursor:cursor+1] != "{":
            break
        try:
            item, cursor = decoder.raw_decode(raw, cursor)
        except ValueError:
            parts.append(answer_preview(raw[cursor:], ("正文",)))
            break
        if isinstance(item.get("正文"), str):
            parts.append(item["正文"].encode("utf-16", "surrogatepass").decode("utf-16", "ignore"))
        delimiter = re.match(r"\s*,", raw[cursor:])
        if not delimiter:
            break
        cursor += delimiter.end()
    return "\n\n".join(part for part in parts if part)
