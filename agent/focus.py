"""Choose the small slice of conversation needed for the current reading task."""
import re

# Full utterances only. "为什么要这样" depends on a parent; "为什么要这样写 join"
# has its own subject and must go through the normal router.
FOLLOW_UP = re.compile(
    r"(?:那|所以|但是|可是|我|能不能|可以|请|麻烦|能|能否|请你|我还是|还是|仍然|依然|还|有点|再){0,4}"
    r"(?:没(?:有)?(?:太|完全)?(?:看懂|听懂|理解|明白|懂)|不(?:太)?(?:理解|明白|懂)|看不懂|听不懂|"
    r"为什么(?:要|是|会|得|需要)?(?:这样|这么|那样)?(?:做|写|设计|处理|说|用)?|为啥(?:要)?这样|"
    r"(?:这|那|它|这个)?(?:是)?什么意思|怎么理解|然后呢|继续(?:讲|说|解释)?|"
    r"(?:再)?举(?:一)?个(?:具体的?|简单的?|生活中的?)?例子|打个比方|"
    r"换(?:一)?种(?:说法|方式)(?:再)?(?:说|解释|讲)?(?:一下|一遍)?|"
    r"(?:再)?(?:讲|说|解释)(?:得|的)?(?:直白|详细|简单|具体|通俗)(?:一)?点|"
    r"(?:再)?(?:讲|说|解释)(?:一下|一遍|一遍吧)|展开(?:说说|讲讲|一下)?)"
    r"(?:呢|吗|吧|啊|呀|了)?|"
    r"(?:i\s+)?(?:still\s+)?(?:don['’]?t\s+(?:understand|get\s+it)|why(?:\s+is\s+that)?|"
    r"explain\s+(?:again|that|more\s+simply)|give\s+(?:me\s+)?an\s+example|continue)",
    re.I,
)
CITATION = re.compile(r"\[[SW]\d+\]")
FOLLOW_UP_INSTRUCTION = (
    "读者在追问紧邻的上次答复。先点明正在解释的具体对象，沿用它，不要跳回其他话题。"
    "若读者仍没理解，换一个具体例子或对比做与不做的后果，不要复述上轮。"
    "若上轮存在几个同样可能的指代，简短询问读者指哪一个。"
)


def is_follow_up(question):
    text = (question or "").strip().rstrip("。！？，、…?!.,~～ ").strip()
    return bool(len(text) <= 60 and FOLLOW_UP.fullmatch(text))


def conversation_turn(turn):
    """Reference numbers expire and evidence hints are only for document retrieval."""
    return {"question": turn["question"], "quote": turn.get("quote", ""),
            "answer": CITATION.sub("", turn["answer"]).strip()}


def follow_up_query(turn):
    """Local lookup only. Never turn a private selection into a web query."""
    answer = CITATION.sub("", turn["answer"])
    # The document index can fall back to exact substring search. Use one
    # contiguous excerpt, never a concatenation of unrelated question/answer text.
    excerpt = turn.get("evidence_hint", "").strip() or turn.get("quote", "").strip()
    symbols = re.findall(r"`([a-zA-Z_][\w.]{1,60})`", answer)
    if excerpt:
        for symbol in symbols:
            if symbol in excerpt:
                return symbol
        return excerpt[:80]
    if symbols:
        return symbols[0]
    topic = "" if is_follow_up(turn["question"]) else turn["question"]
    return (topic or answer).strip()[:80]
