"""Look up code symbols in the current document before searching public API docs."""

import json
import re
import sys
from urllib.parse import quote, urlsplit
from urllib.request import Request

from agent import trace
from explanation import ModelError, open_deepseek


SEARCH_ENDPOINT = "https://api.deepseek.com/v1/tools/search"
SYMBOL = r"[A-Za-z_][A-Za-z_0-9]*(?:\.[A-Za-z_][A-Za-z_0-9]*)*"
API_DOMAINS = {
    "numpy": "numpy.org", "pandas": "pandas.pydata.org", "torch": "docs.pytorch.org",
    "requests": "requests.readthedocs.io", "httpx": "www.python-httpx.org",
    "flask": "flask.palletsprojects.com", "django": "docs.djangoproject.com",
    "react": "react.dev", "vue": "vuejs.org", "lodash": "lodash.com",
    "playwright": "playwright.dev", "express": "expressjs.com",
}
JS_GLOBALS = frozenset(("Array", "Date", "JSON", "Map", "Math", "Object", "Promise", "Set", "String",
                        "URL", "window", "document", "console", "fetch"))
PYTHON_MODULES = getattr(sys, "stdlib_module_names", {"json", "pathlib", "re", "os", "math", "asyncio", "collections"})
NUMBERED_HEADING = re.compile(r"^\s*(?:\d+(?:\.\d+)*(?:[、.．)）]\s*|\s+)|第\s*\d+\s*[章节])")
DEFINITION_WORDS = re.compile(
    r"作用(?:就)?是|用途(?:就)?是|职责(?:就)?是|指的是|表示的是|负责|用于|用来|用以|可以理解为|"
    r"是一个|是一种|是一类|"
    r"\b(?:refers to|stands for|is (?:a|an|the|used to|responsible for)|means|represents)\b", re.I
)
PURPOSE_WORDS = re.compile(r"更偏|适合|专门|主要|目的|作用|推给|推送|上报|\b(?:handles|manages|returns|provides)\b", re.I)
EXPLANATORY_HEADING = re.compile(r"为什么|是什么|用法|作用|职责|说明|进度上报|\b(?:what|why|overview|purpose)\b", re.I)
CODE_START = re.compile(r"^(?:from\s+\w+\s+import\b|import\s|(?:async\s+)?(?:def|class|function)\s|"
                        r"[A-Za-z_][\w.]*\s*(?:\(|=)|(?:graph|flowchart|sequenceDiagram)\b|>>>|\$\s)")
DEFINITION_AFTER_SYMBOL = re.compile(
    r"^\s*(?:\([^()\n]{0,100}\)\s*)?(?:是(?!否)|指|用于|负责|表示|"
    r"(?:is|are|parses|converts|represents|provides|handles|means|returns)\b)", re.I
)


def selected_symbol(quote, target):
    """Resolve a model-selected target only inside the actual quoted identifier."""
    if target not in ("选中符号", "所属对象"):
        return None
    # A browser selection can include the dot after a receiver (monitor.).
    # Normalize only the lookup input. The saved quote and its offsets stay exact.
    selected = quote.strip().lstrip("`").lstrip().rstrip(" `.,!?;:，。！？；：")
    match = re.fullmatch(rf"({SYMBOL})(?:\([^\n]{{0,120}}\))?", selected)
    if not match:
        return None
    symbol = match[1]
    if len(symbol) > 80:
        return None
    return symbol.split(".", 1)[0] if target == "所属对象" else symbol


def document_definition(db, parse, symbol):
    rows = db.execute("""SELECT anchor_id, normalized_text FROM paragraphs
        WHERE parse_id=? ORDER BY reading_order""", (parse,))
    return find_definition(rows, symbol)


def find_definition(paragraphs, symbol):
    root = symbol.split(".", 1)[0]
    members = {root, symbol.split(".")[-1]}
    names = "|".join(re.escape(name) for name in sorted(members))
    definition = re.compile(rf"(?<![\w.])(?:(?:async\s+)?(?:def|class|function|const|let|var)\s+"
                            rf"(?:{names})\b|(?:{re.escape(root)}|{re.escape(symbol)})\s*=(?!=))")
    imports = re.compile(rf"\bfrom\s+({SYMBOL})\s+import\s+([^\n;]+)|"
                         rf"\bimport\s+({SYMBOL})(?:\s+as\s+({SYMBOL}))?")
    js_imports = re.compile(r"\bimport\s+([^;\n]+?)\s+from\s+['\"]([A-Za-z0-9_-]+)['\"]")
    definitions, bindings = [], []
    for row in paragraphs:
        text = row["normalized_text"]
        match = definition.search(text)
        if match:
            start = max(0, match.start() - 120)
            definitions.append({"anchor": row["anchor_id"], "role": "文档中的定义或初始化",
                                "text": text[start:start + 900]})
        for found in js_imports.finditer(text):
            for spec in found[1].strip("{} ").split(","):
                names = spec.split()
                if names and names[-1] == root:
                    member = names[0]
                    canonical = found[2] if "{" not in found[1] else f"{found[2]}.{member}"
                    bindings.append((canonical, row["anchor_id"], found[0]))
        for found in imports.finditer(text):
            module, imports_list, package, alias = found.groups()
            for spec in imports_list.split(",") if module else ():
                entry = re.match(rf"\s*({SYMBOL})(?:\s+as\s+({SYMBOL}))?", spec)
                if entry and (entry[2] or entry[1]) == root:
                    bindings.append((f"{module}.{entry[1]}", row["anchor_id"], found[0]))
            if package and (alias or package.split(".")[0]) == root:
                bindings.append((package if alias else root, row["anchor_id"], found[0]))
    library = bindings[0][0] + symbol[len(root):] if bindings else None
    if bindings:
        _, anchor, text = bindings[0]
        definitions.insert(0, {"anchor": anchor, "role": "文档中的导入", "text": text[:900]})
    return definitions[:3], library


def document_explanations(db, parse, symbol):
    rows = db.execute("""SELECT anchor_id, reading_order, normalized_text FROM paragraphs
        WHERE parse_id=? ORDER BY reading_order""", (parse,))
    return find_explanations(rows, symbol)


def find_explanations(paragraphs, symbol):
    """Find prose that defines the symbol, including prose under a named heading."""
    exact = re.compile(rf"(?<![A-Za-z_0-9.]){re.escape(symbol)}(?![A-Za-z_0-9])")
    leaf = re.compile(rf"(?<![A-Za-z_0-9]){re.escape(symbol.split('.')[-1])}(?![A-Za-z_0-9])")
    candidates = []
    heading = None
    for row in paragraphs:
        text = row["normalized_text"].strip()
        order = row["reading_order"]
        if "section_title" in row.keys() and row["section_title"]:
            section_start = row["section_start"] if "section_start" in row.keys() else order
            heading = (section_start or order, row["section_title"]) if leaf.search(row["section_title"]) else None
        if len(text) <= 100 and "\n" not in text and not re.search(r"[。；！]|[.!;]$", text) and (
                NUMBERED_HEADING.search(text) or exact.fullmatch(text) or
                (leaf.search(text) and EXPLANATORY_HEADING.search(text) and not DEFINITION_WORDS.search(text))):
            heading = (order, text) if leaf.search(text) else None
            continue
        mention = exact.search(text) or leaf.search(text)
        defines_symbol = mention and DEFINITION_AFTER_SYMBOL.match(text[mention.end():])
        if (CODE_START.search(text) and not defines_symbol) or text.count("\n") > 4:
            continue
        in_section = heading is not None and order - heading[0] <= 8
        if not mention and not in_section:
            continue
        meaning = defines_symbol or DEFINITION_WORDS.search(text)
        if not mention and not (meaning and re.match(
                r"^(?:它|其|这个|该|(?:主要)?负责|用于|用来|This\b|It\b)", text, re.I)):
            continue
        # A call example may show how a symbol is used. Prefer text that says what it is.
        if not meaning and not (mention and PURPOSE_WORDS.search(text)):
            continue
        direct = bool(meaning)
        score = (6 if direct else 2) + (3 if mention else 0)
        if in_section:
            score += 3 if EXPLANATORY_HEADING.search(heading[1]) else 1
        if mention and mention.end() < len(text) and text[mention.end():].startswith("."):
            # A filename can name the implementation and still be followed by a definition.
            score -= 1 if text[mention.end():].startswith((".py", ".js", ".ts")) else 2
        start = max(0, (mention.start() if mention else 0) - 120)
        source = {"anchor": row["anchor_id"], "role": "文档中的说明", "text": text[start:start + 900]}
        if in_section:
            source["section"] = heading[1]
        candidates.append((score, direct, source))

    candidates.sort(key=lambda candidate: -candidate[0])
    sources = [source for _, _, source in candidates[:3]]
    if candidates and candidates[0][1]:
        sources[0]["role"] = "文档中的主要释义"
    return sources


def public_api(symbol, library, has_definition):
    root = symbol.split(".", 1)[0]
    if has_definition:
        return None
    if library is None and root in JS_GLOBALS:
        return symbol, "developer.mozilla.org"
    full = library or symbol
    package = full.split(".", 1)[0]
    if package in API_DOMAINS:
        return full, API_DOMAINS[package]
    if package in PYTHON_MODULES and (library or "." in symbol):
        return full, "docs.python.org"
    return None


@trace.stage("web")
def search_web(query, key, *, domain=None, symbol=None):
    query = query[:128]
    sites = [domain] if domain else re.findall(
        r"(?:^|\s)site:([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?=[/\s]|$)", query.lower())
    request = Request(SEARCH_ENDPOINT, data=json.dumps({"query": query, "count": 5}, ensure_ascii=False).encode(),
                      headers={"Content-Type": "application/json"})
    request.add_unredirected_header("Authorization", "Bearer " + key)
    try:
        with open_deepseek(request, timeout=12) as response:
            results = json.load(response)["results"]
        if not isinstance(results, list):
            raise ValueError("Invalid search response")
    except (ModelError, OSError, ValueError, TypeError, KeyError):
        trace.event("web", unavailable=True)
        return None
    sources = []
    used = set()
    member = symbol.split(".")[-1].casefold() if symbol else None
    for result in results[:5]:
        if not isinstance(result, dict):
            continue
        title, url = result.get("title"), result.get("url")
        excerpt = result.get("summary") or result.get("snippet")
        if not all(isinstance(value, str) and value.strip() for value in (title, url, excerpt)):
            continue
        try:
            parsed = urlsplit(url)
            host = parsed.hostname or ""
        except ValueError:
            continue
        if (parsed.scheme != "https" or not host or parsed.username is not None or parsed.password is not None
                or re.search(r"[\s\\]", url)):
            continue
        if sites and not any(host == site or host.endswith("." + site) for site in sites):
            continue
        searchable = " ".join((title, parsed.path, excerpt)).casefold()
        if member and not re.search(rf"(?<!\w){re.escape(member)}(?!\w)", searchable):
            continue
        # Some search hits append an extra fragment to an existing section link.
        # Keep the page's section anchor and encode characters outside URI syntax.
        url = quote(parsed._replace(fragment=parsed.fragment.partition("#")[0]).geturl(),
                    safe=":/?#[]@!$&'()*+,;=%")
        if len(url) > 2048 or url in used:
            continue
        source = {"title": title.strip()[:200], "url": url, "text": excerpt.strip()[:900]}
        if isinstance(result.get("date"), str):
            source["date"] = result["date"][:40]
        sources.append(source)
        used.add(url)
        if domain and len(sources) == 2:
            break
    trace.event("web", hits=len(sources))
    return sources


def search_reference(api, key):
    symbol, domain = api
    return search_web(f"{symbol} documentation site:{domain}", key, domain=domain, symbol=symbol) or []
