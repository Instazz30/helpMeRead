"""Run only against an isolated platform with the deterministic profile model double."""
import secrets

from integration import sample_password, Client
from reading_progress import snapshot


def run():
    owner, other = Client(), Client()
    accounts = []
    try:
        for client in (owner, other):
            password = sample_password()
            email = secrets.token_hex(8) + "@example.invalid"
            client.register(dict(email=email, password=password, displayName="测试"))
            client.login(email, password)
            accounts.append((client, password))
        def create(client, title):
            doc = client.upload(title + ".md", ("# 第三章\n\n数据 " + title).encode())["id"]
            return doc, f"/documents/{doc}/reader/", snapshot(client, doc)["parse_id"]

        def ask(client, target, question):
            _, root, parse = target
            return client.request("POST", root+"ask", dict(parse_id=parse, question=question, history=[]))

        first, second, foreign = create(owner, "A"), create(owner, "B"), create(other, "A")
        saved = ask(owner, first, "我叫小禾，以后请分步骤讲")
        assert saved["reader_profile"]["preferred_name"] == "小禾"
        data = snapshot(owner, second[0])
        assert data["learning"]["style"] == "steps" and data["preferred_name"] == "小禾"
        assert ask(owner, second, "不要联网，我叫什么")["explanation"] == "小禾"
        assert "小禾" not in ask(other, foreign, "我叫什么")["explanation"]
        assert snapshot(other, foreign[0])["learning"]["style"] == "auto"
        old = dict(data["learning"], revision=data["learning_revision"], preferred_name="旧称呼")
        other.request("PUT", second[1]+"learning", old, status=404)
        ask(owner, second, "以后叫我阿宁")
        owner.request("PUT", first[1]+"learning", old, status=409)
        assert ask(owner, first, "不用看原文，我叫什么")["explanation"] == "阿宁"
        ask(owner, first, "比如我叫小禾")
        assert snapshot(owner, second[0])["preferred_name"] == "阿宁"
        assert owner.request("PUT", second[1]+"learning", data["learning"]) == data["learning"]
        assert snapshot(owner, second[0])["preferred_name"] == "阿宁"
        ask(owner, first, "忘记我的名字")
        assert snapshot(owner, second[0])["preferred_name"] == ""
        assert "阿宁" not in ask(owner, second, "我叫什么")["explanation"]
        current = snapshot(owner, first[0])["learning_revision"]
        new = dict(old, revision=current, preferred_name="小叶")
        owner.request("PUT", first[1]+"learning", dict(new, preferred_name="a\nb"), status=400)
        owner.request("PUT", first[1]+"learning", new)
        assert ask(owner, second, "我叫什么")["explanation"] == "小叶"
        print("Profile creation, cross-document recall, correction, clearing, settings, stale writes and account isolation OK")
    finally:
        for client, password in accounts:
            client.request("DELETE", "/me", {"password": password})


if __name__ == "__main__":
    import sys
    if sys.argv[1:] != ["--local-model-double"]:
        raise SystemExit("Requires a temporary database and local model double.")
    run()
