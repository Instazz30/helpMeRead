"""Exercise the running platform with a disposable owner and a local model double only."""
from integration import sample_password, Client
from reading_progress import snapshot
import secrets


def verify_threads(owner, document, parse, first, pivot, later):
    base = f"/documents/{document}/reader/"
    def create(parent=None, answer=None, status=200):
        return owner.request("POST", base+"threads", {"parse_id": parse, "parent_id": parent,
                                                   "fork_answer_id": answer}, status=status)
    def ask(thread, previous, status=200):
        return owner.request("POST", base+"ask", {"parse_id": parse, "question": "还是没理解",
                             "thread_id": thread, "history_through": previous}, status=status)

    empty = create()
    assert not empty["inherited"]
    assert "划选" in ask(empty["id"], None)["explanation"]
    def topic(client, thread, status=200):
        return client.request("POST", base+f"threads/{thread}/title?parse={parse}", {}, status=status)
    assert not topic(owner, empty["id"])["title"]
    ask(empty["id"], pivot, 404)
    create(empty["id"], pivot, 404)
    branch = create(0, pivot)
    assert sorted(branch["inherited"]) == [first, pivot]
    ask(branch["id"], later, 404)
    assert "session_dir" in topic(owner, branch["id"])["title"]
    assert str(branch["id"]) in snapshot(owner,document)["thread_topics"]
    new = ask(branch["id"], pivot)
    assert "session_dir" in new["explanation"] and new["thread_id"] == branch["id"]
    assert str(branch["id"]) not in snapshot(owner,document)["thread_topics"]
    generated = topic(owner, branch["id"])["title"]
    assert "session_dir" in generated and "还是没理解" not in generated
    assert snapshot(owner,document)["thread_topics"][str(branch["id"])] == generated
    ask(0, new["answer_id"], 404)
    nested = create(branch["id"], new["answer_id"])
    assert sorted(nested["inherited"]) == [first, pivot, new["answer_id"]]
    prev = new
    for _ in range(7):
        prev = ask(nested["id"], prev["answer_id"])
    assert "session_dir" in prev["explanation"]
    loaded = snapshot(owner, document)
    assert len(loaded["threads"]) == 3
    assert all(a["thread_id"] == 0 for a in loaded["citations"] if a["answer_id"] in (first,pivot,later))
    prefs = {"proficiency": "beginner", "style": "analogy", "detail": "brief"}
    assert owner.request("PUT", base+"learning", prefs) == prefs
    owner.request("PUT", base+"learning", dict(prefs, style="invalid"), status=400)
    owner.request("POST", base+"ask", {"parse_id":parse, "thread_id":empty["id"], "question":"偏好测试 session_dir"})
    other_doc = owner.upload("另一份.md", b"# session_dir")["id"]
    other_snap = snapshot(owner, other_doc)
    assert other_snap["learning"] == prefs and not other_snap["threads"]
    owner.request("POST", f"/documents/{other_doc}/reader/ask",
                  {"parse_id": other_snap["parse_id"], "thread_id": branch["id"], "question":"还是没理解"}, status=404)
    stranger = Client()
    email = "thread-"+secrets.token_hex(6)+"@example.invalid"
    password = sample_password()
    stranger.register({"email":email,"password":password,"displayName":"隔离测试"})
    stranger.login(email,password)
    stranger.request("POST", base+"threads", {"parse_id":parse}, status=404)
    topic(stranger, branch["id"], 404)
    stranger.request("PUT", base+"learning", prefs, status=404)
    own = stranger.upload("独立.md", b"# session_dir")["id"]
    assert snapshot(stranger, own)["learning"]["style"] == "auto"
    owner.request("DELETE", base+f"records/{first}")
    assert not snapshot(owner,document)["thread_topics"]
    assert all(first not in t["inherited"] for t in snapshot(owner, document)["threads"])
    print("Passed empty, fork, nested, compaction, deletion, cross-document preferences, ownership", flush=True)

    rename = {"parse_id":parse, "title":"  会话路径  "}
    branch_url = base + "threads/" + str(branch["id"])
    assert owner.request("PUT", base+"threads/0", rename)["title"] == "会话路径"
    owner.request("PUT", branch_url, dict(rename,title="同名文件"))
    assert topic(owner, branch["id"])["title"] == "同名文件"
    owner.request("PUT", branch_url, dict(rename,title=" "),status=400)
    owner.request("PUT", branch_url, dict(rename,title="x"*81),status=400)
    assert snapshot(owner,document)["thread_titles"] == {"0":"会话路径",str(branch["id"]):"同名文件"}
    assert not snapshot(owner,other_doc)["thread_titles"]
    owner.request("PUT", branch_url, dict(rename,parse_id=other_snap["parse_id"]),status=404)
    stranger.request("PUT", branch_url, rename, status=404)
    suffix = f"?parse={parse}&lastAnswer="
    stranger.request("DELETE", branch_url+suffix+str(new["answer_id"]), status=404)
    owner.request("DELETE", branch_url+suffix+"0", status=409)
    owner.request("DELETE", branch_url+suffix+str(new["answer_id"]))
    ask(branch["id"], new["answer_id"], 404)
    remaining = snapshot(owner,document)
    child = next(t for t in remaining["threads"] if t["id"]==nested["id"])
    assert child.get("parent_id") is None and new["answer_id"] in child["inherited"]
    assert str(branch["id"]) not in remaining["thread_titles"]
    latest = max(a["answer_id"] for a in remaining["citations"] if a["thread_id"]==0)
    owner.request("DELETE",base+"threads/0"+suffix+str(latest))
    assert "划选" in ask(0,None)["explanation"]
    assert "session_dir" in ask(nested["id"],new["answer_id"])["explanation"]
    last=max(a["answer_id"] for a in snapshot(owner,document)["citations"] if a["thread_id"] == nested["id"])
    owner.request("DELETE",base+"threads/"+str(nested["id"])+suffix+str(last))
    final = snapshot(owner,document)
    assert not final["thread_titles"] and [t["id"] for t in final["threads"]] == [empty["id"]]
    assert not any(a["thread_id"] == -1 for a in final["citations"])
    print("Passed conversation rename, concurrent deletion protection, shared history and document isolation", flush=True)
