"""Only explicit, verifiable user statements may change the reader profile."""
import re
import unicodedata

from explanation import LEARNING


def valid_name(value):
    return (isinstance(value, str) and 0 < len(value) <= 40 and value == value.strip()
            and any(c.isalpha() for c in value)
            and all(unicodedata.category(c)[0] in "LMN" or c in " ·.'’_-" for c in value))


def profile_update(proposal, instructions):
    """The router proposes changes. Require verbatim evidence from this unquoted user message."""
    if not isinstance(proposal, dict):
        return {}
    evidence = proposal.get("依据")
    if not isinstance(evidence, str) or not evidence.strip() or evidence not in instructions:
        return {}
    # Limit writes to affirmative first-person evidence, never a quoted or temporary example.
    if re.search(r"例如|比如|假[设如]|假装|示例|扮演|翻译|复述|不要记|不存|别记|不要保存|别保存|这一次|这次|本轮|本次|当前对话|"
                 r"\b(?:example|if|pretend|suppose|translate|this time|do not save)\b", instructions, re.I):
        return {}
    updates = {}
    name = proposal.get("称呼")
    if name == "":
        # A question about forgetting must not erase the saved value.
        if re.search(r"(?:^|[，,。!！;；])\s*(?:请你?|帮我|麻烦你)?(?:忘记|忘掉|删除|清除|清空)"
                     r"(?:保存的|记住的)?(?:我的?)?(?:称呼|姓名|名字|昵称)(?:吧|了)?(?:$|[，,。!！;；])|"
                     r"^(?:please )?forget my name[.!]?$", instructions, re.I):
            updates["preferred_name"] = ""
    elif valid_name(name) and name in evidence:
        # This check guards a persistent write only. It never routes the question.
        claim = re.compile(r"(?:^|[\s，,。！!；;、])(?:请|以后|请你|你可以|你就|现在|其实|记住|记下|改成){0,3}"
                           r"(?:我的?(?:名字|姓名|昵称|称呼)?(?:是|叫做?|姓)|叫我|称呼我为?|喊我|"
                           r"(?:my name is|call me|i am|i'm)\s+)\s*" + re.escape(name) +
                           r"(?=$|[，,。！!；;、.]|\s)", re.I)
        if claim.search(instructions) and not re.search(r"什么|哪位|谁|啥|吗$|呢$|怎样|哪个", name):
            updates["preferred_name"] = name
    # Use the model's classification, but require evidence of an enduring preference.
    durable = re.search(r"以后|今后|默认|每次|一直|通常|始终|习惯|喜欢|偏好|希望你|\b(?:always|prefer|from now on)\b",
                        evidence, re.I)
    for key, options in LEARNING.items():
        value = proposal.get(key)
        level = key == "proficiency" and re.search(r"我是|我刚|我的基础|我有.{0,8}基础|\bi(?:'m| am)\b", evidence, re.I)
        if (durable or level) and isinstance(value, str) and (value == "auto" or value in options):
            updates[key] = value
    return updates


def reader_profile(request, updates):
    name = updates.get("preferred_name", getattr(request, "preferred_name", None))
    learning = {**(getattr(request, "learning", None) or {}), **{k: v for k, v in updates.items() if k in LEARNING}}
    profile = {key: value for key, value in learning.items() if value != "auto" and key in LEARNING}
    if name == "":
        profile["已清除称呼"] = True
    elif valid_name(name):
        profile["称呼"] = name
    return profile
