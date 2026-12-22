"""Select anchored document passages for a question."""

from collections import Counter
import math
import re

from agent.focus import follow_up_query, is_follow_up


FULL_TEXT_LIMIT = 6000
PASSAGE_LIMIT = 1400
SOURCE_LIMIT = 9


def contextual_query(question, history=()):
    if history and is_follow_up(question):
        return follow_up_query(history[-1])
    if history and re.search(r"它|这(?:里|个|些|段|种)|上面|刚才|前面|继续|举个例子|再解释|再说|\b(?:it|that|those|continue)\b", question, re.I):
        previous = history[-1]
        return question + "\n" + previous["question"] + "\n" + previous.get("quote", "")
    return question


QUESTION_WORDS = re.compile(
    r"这份文档|这篇文章|文档中|文章中|根据本文|请问|告诉我|是什么|有什么|有多少|"
    r"什么时候|为什么|哪一天|哪一|哪些|什么|怎么|怎样|如何|是否|关于|对于|请|的|吗|呢"
)
ENGLISH_STOP = frozenset("a an and are can do does for how in is it of on or the this to what when where which who why with".split())
def query_terms(question):
    units = re.findall(r"[\u3400-\u9fff\uf900-\ufaff]+|[a-z0-9]+(?:[-_.][a-z0-9]+)*",
                       QUESTION_WORDS.sub(" ", question).casefold())
    terms = set()
    for unit in units:
        if unit.isascii():
            if unit not in ENGLISH_STOP:
                terms.add(unit)
        elif len(unit) == 1:
            terms.add(unit)
        else:
            terms.update(unit[i:i+size] for size in (2, 3) for i in range(len(unit) - size + 1))
    return sorted(terms, key=lambda term: (-len(term), term))[:120]


def retrieve_passages(paragraphs, question):
    terms = query_terms(question)
    matches = []
    frequency = Counter()
    for paragraph in paragraphs:
        text = paragraph["normalized_text"].casefold()
        found = [term for term in terms if term in text]
        matches.append(found)
        frequency.update(found)
    weighted = {term: (1 + math.log((len(paragraphs) + 1) / (count + 1))) *
                (0.35 if len(term) == 1 else 1.5 if len(term) >= 3 else 1)
                for term, count in frequency.items()}
    scores = [sum(weighted[term] for term in found) for found in matches]
    hits = sorted((i for i, score in enumerate(scores) if score), key=lambda i: (-scores[i], i))
    order = list(hits[:4])
    for i in hits[:2]:
        order.extend(n for n in (i - 1, i + 1) if 0 <= n < len(paragraphs))
    order.extend(hits[4:SOURCE_LIMIT])
    return order, matches


def question_context(db, parse, question):
    paragraphs = db.execute("""SELECT anchor_id, reading_order, normalized_text FROM paragraphs
        WHERE parse_id=? ORDER BY reading_order""", (parse,)).fetchall()
    return question_sources(paragraphs, question)


def question_sources(paragraphs, question, *, candidate_anchors=(), reading="检索"):
    if not paragraphs:
        raise ValueError("当前文档没有可用的正文，无法提问。")

    def source(i, text):
        paragraph = paragraphs[i]
        return {"anchor": paragraph["anchor_id"], "role": f"第 {paragraph['reading_order']} 段", "text": text}

    if sum(len(row["normalized_text"]) + 1 for row in paragraphs) <= FULL_TEXT_LIMIT:
        return "full", [source(i, row["normalized_text"]) for i, row in enumerate(paragraphs)]

    if reading in ("文末", "文末对照"):
        last = len(paragraphs) - 1
        positions = set(range(max(0, last-2), last+1))
        if reading == "文末对照":
            positions.add(0)
            positions.update(retrieve_passages(paragraphs, question)[0][:2])
        return "retrieval", [source(i, paragraphs[i]["normalized_text"][-PASSAGE_LIMIT:] if i == last
                                    else paragraphs[i]["normalized_text"][:PASSAGE_LIMIT]) for i in sorted(positions)]

    if reading == "概览":
        # For an explicitly whole-document overview, cover its reading order and label the sample.
        last = len(paragraphs) - 1
        if last == 0:
            text = paragraphs[0]["normalized_text"]
            excerpts = [text[round((len(text) - 900) * i / 4):][:900] for i in range(5)]
            return "overview", [source(0, excerpt) for excerpt in excerpts]
        step_count = min(last, 5)
        order = [round(last * i / step_count) for i in range(step_count + 1)]
        return "overview", [source(i, paragraphs[i]["normalized_text"][:900]) for i in order]

    order, matches = retrieve_passages(paragraphs, question)
    if candidate_anchors:
        positions = {paragraph["anchor_id"]: i for i, paragraph in enumerate(paragraphs)}
        indexed = [positions[anchor] for anchor in candidate_anchors if anchor in positions]
        nearby = [neighbor for i in indexed[:2] for neighbor in (i - 1, i + 1) if 0 <= neighbor < len(paragraphs)]
        order = list(dict.fromkeys(indexed[:4] + order[:4] + nearby + order[4:] + indexed[4:]))
    selected = {}
    remaining = FULL_TEXT_LIMIT
    for i in dict.fromkeys(order):
        if len(selected) == SOURCE_LIMIT or remaining < 300:
            break
        text = paragraphs[i]["normalized_text"]
        limit = min(PASSAGE_LIMIT, remaining)
        if len(text) > limit:
            lowered = text.casefold()
            first = lowered.find(matches[i][0]) if matches[i] else 0
            start = max(0, min(first - limit // 3, len(text) - limit))
            text = text[start:start + limit]
        selected[i] = source(i, text)
        remaining -= len(text)
    return "retrieval", [selected[i] for i in sorted(selected)]
