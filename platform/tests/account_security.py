"""Stage A. Only run against an isolated MySQL schema and a loopback Agent double."""
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import re
import subprocess
import threading
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from uuid import uuid4

from integration import sample_password, BASE, Client
from reading_progress import save_markdown, snapshot


def configure():
    assert re.fullmatch(r"http://127\.0\.0\.1:\d+", os.environ["READER_TEST_URL"])
    db = re.fullmatch(r"jdbc:mysql://127\.0\.0\.1:(\d+)/(hmrstage\w*)(?:\?.*)?", os.environ["READER_DB_URL"])
    assert db, "Use an isolated hmrstage* database"
    return ["mysql", "--no-defaults", "-h127.0.0.1", "-P" + db[1], "-ureader", db[2], "-BN"]


def sql(statement):
    return subprocess.check_output(configure(), input=statement, text=True,
        env=dict(os.environ, MYSQL_PWD=os.environ["READER_DB_PASSWORD"])).strip()


class Agent(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        if self.headers.get("Authorization") != "Bearer " + os.environ["READER_AGENT_TOKEN"]:
            return self.send_error(401)
        payload = self.rfile.read(int(self.headers["Content-Length"]))
        if self.path == "/parse":
            if getattr(self.server, "pause_parse", False):
                self.server.pause_parse = False
                self.server.started.set()
                if not self.server.release.wait(15):
                    return self.send_error(503)
            headers = {h: self.headers[h] for h in ("Authorization", "Content-Type", "X-Document-Format", "X-Content-Sha256")}
            with urlopen(Request(os.environ["READER_TEST_PARSER"] + "/parse", payload, headers), timeout=20) as reply:
                self.send_response(reply.status)
                self.end_headers()
                self.wfile.write(reply.read())
            return
        message = json.loads(payload)
        stream = self.path == "/answer/stream"
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream" if stream else "application/json")
        self.end_headers()
        if message["question"] != "control":
            self.server.grant = message["context_id"]
            self.server.started.set()
            if not self.server.release.wait(12):
                return
        result = dict(body="model-result", context_mode="knowledge", sources=[])
        if message["question"] != "control":
            result["profile_update"] = {"preferred_name": "sample"}
        data = json.dumps(result)
        if stream:
            data = 'event: preview\ndata: {"text":"late-output"}\n\nevent: result\ndata: ' + data + '\n\n'
        try:
            self.wfile.write(data.encode())
        except (BrokenPipeError, ConnectionResetError):
            pass


def tool(grant, token=None):
    body = json.dumps(dict(context_id=grant, tool="list_sections", arguments={})).encode()
    req = Request(BASE.removesuffix("/v1") + "/internal/reader-tools", body,
                  {"Content-Type": "application/json", "Authorization": "Bearer " +
                   (token or os.getenv("READER_CALLBACK_TOKEN", os.environ["READER_AGENT_TOKEN"]))})
    try:
        with urlopen(req, timeout=5) as response:
            return response.status
    except HTTPError as error:
        return error.code


def run(agent):
    password = sample_password()
    email = str(uuid4()) + "@example.invalid"
    def login(address=email, register=False):
        client = Client()
        if register:
            client.register(dict(email=address, password=password, displayName="测试"))
        client.login(address, password)
        return client

    first = login(register=True)
    user = first.request("GET", "/me")
    uid = str(user["id"])
    assert re.fullmatch("[a-f0-9-]{36}", uid)
    activity = f"SELECT LAST_ACCESS_TIME FROM SPRING_SESSION WHERE PRINCIPAL_NAME='{uid}'"
    before = sql(activity)
    time.sleep(0.05)
    first.request("GET", "/auth/session", status=204, raw=True)
    assert before and sql(activity) == before, "heartbeat extended idle session"
    fresh = str(uuid4()) + "@example.invalid"
    other = login(fresh, True)
    content = b"# Test\n\nIsolated sample"
    doc = first.upload("test.md", content)["id"]
    other.upload("test.md", content)
    snap = snapshot(first, doc)
    root = f"/documents/{doc}/reader"
    ask = dict(question="sample", parse_id=snap["parse_id"])
    other.request("GET", root+"/snapshot", status=404)
    other.request("POST", root+"/ask", ask, status=404)
    other.request("GET", root+"/file", status=404, raw=True)
    other.request("GET", root+f"/file?version={snap['version_id']}", status=404, raw=True)
    assert first.request("GET", "/admin/users", status=403)["code"] == "FORBIDDEN"
    assert first.request("POST", "/folders", {"name": "a"}, protect=False, status=403)["code"] == "CSRF"
    for wrong in [None, uid]:
        other.account_id = wrong
        other.upload("wrong.md", content, status=409)
    other.account_id = other.csrf["accountId"]
    assert len(other.request("GET", "/documents")) == 1
    print("A1 account binding, cross-account data, CSRF and management denial passed")

    second, third = login(), login()
    assert len(first.request("GET", "/me/devices")) == 3
    remote = next(s["id"] for s in second.request("GET", "/me/devices") if s["current"])

    def request_answer(client, stream):
        if not stream:
            return client.request("POST", root+"/ask", ask, status=401)
        req = Request(BASE+root+"/ask", json.dumps(ask).encode(), {
            client.csrf["headerName"]: client.csrf["token"], "X-Reader-Account": uid,
            "Accept": "text/event-stream", "Content-Type": "application/json"})
        with client.opener.open(req, timeout=15) as response:
            text = response.read().decode()
            assert "event:progress" in text and "event:error" in text, text
            assert "late-output" not in text and "model-result" not in text and "event:result" not in text

    with ThreadPoolExecutor() as pool:
        for client, stream in [(second, True), (third, False)]:
            agent.started, agent.release = threading.Event(), threading.Event()
            pending = pool.submit(request_answer, client, stream)
            try:
                assert agent.started.wait(6), "Agent double not reached"
                if os.getenv("READER_CALLBACK_TOKEN"):
                    assert tool(agent.grant, os.environ["READER_AGENT_TOKEN"]) == 401
                assert tool(agent.grant) == 200
                if stream:
                    first.request("DELETE", "/me/devices/" + remote, {"password": password})
                    for alive in (first, third):
                        assert alive.request("GET", "/me")["id"] == uid
                else:
                    sql(f"UPDATE users SET account_state='frozen' WHERE id='{uid}'")
                assert tool(agent.grant) in (401, 404)
                if not stream:
                    # The upstream is silent. Revocation must not wait for another token.
                    pending.result(timeout=5)
            finally:
                agent.release.set()
            pending.result(timeout=12)
            client.request("GET", "/me", status=401)
    sql(f"UPDATE users SET account_state='active' WHERE id='{uid}'")
    first.request("GET", "/me", status=401)
    for state in ("disabled", "deleting"):
        sql(f"UPDATE users SET account_state='{state}' WHERE id='{uid}'")
        Client().request("POST", "/auth/login", f"email={email}&password={password}&agreement=v1".encode(),
                         content_type="application/x-www-form-urlencoded", status=401)
    sql(f"UPDATE users SET account_state='active' WHERE id='{uid}'")
    first = login()
    after = snapshot(first, doc)
    assert not after["citations"] and not after.get("preferred_name")
    assert first.request("POST", root+"/ask", dict(ask, question="control"))["explanation"] == "model-result"
    second, third = login(), login()
    for expected in (2, 0):
        assert first.request("DELETE", "/me/devices", {"password": password})["revoked"] == expected
    for old in (second, third):
        old.request("GET", "/me", status=401)
    assert len(first.request("GET", "/me/devices")) == 1
    print("A3 single/bulk revocation, freeze, tool calls, streaming and synchronous answer isolation passed")

    # Use a single worker. A later job for the other account is a barrier for publication.
    agent.started, agent.release = threading.Event(), threading.Event()
    agent.pause_parse = True
    try:
        pending = first.upload("pending.md", b"# Deferred")
        version = int(first.request("GET", "/documents/" + pending["id"])["currentVersionId"])
        assert agent.started.wait(6), "expected a single isolated parser worker"
        sql(f"UPDATE users SET account_state='frozen' WHERE id='{uid}'")
    finally:
        agent.release.set()
    snapshot(other, other.upload("barrier.md", b"# Barrier")["id"])
    assert sql(f"SELECT COUNT(*) FROM reader_parses WHERE version_id={version}") == "0"
    sql(f"UPDATE parse_jobs SET lease_until=NOW()-INTERVAL 1 SECOND WHERE version_id={version}")
    snapshot(other, other.upload("next.md", b"# Second barrier")["id"])
    assert sql(f"SELECT attempts FROM parse_jobs WHERE version_id={version}") == "1"
    sql(f"UPDATE users SET account_state='active' WHERE id='{uid}'")
    first = login()
    assert snapshot(first, pending["id"])["version_id"] == version
    after_logout = first.upload("continue.md", b"# Parse after logout")
    first.request("POST", "/auth/logout")
    first = login()
    assert snapshot(first, after_logout["id"])["version_id"] == first.request(
        "GET", "/documents/" + after_logout["id"])["currentVersionId"]
    print("A3 parsing suspended while frozen, resumed after reactivation and retained on logout")

    part = dict(page_no=1, item_no=0, start16=0, end16=3)
    first.request("POST", root+"/highlights", dict(parse_id=snap["parse_id"], revision=0, marks=[],
                  notes=[dict(id="sample", text="historical note", parts=[part])]))
    latest = save_markdown(first, doc, snap["version_id"], "# Another version")
    renamed = str(uuid4()) + "@example.invalid"
    sql(f"UPDATE users SET email='{renamed}' WHERE id='{uid}'")
    first.request("GET", "/me", status=401)
    from account_recovery import elapse
    elapse(email)
    owner, reused = login(renamed), login(email, True)
    me = owner.request("GET", "/me")
    assert not me["emailVerified"]
    assert me["id"] == uid and me["readerId"] == user["readerId"]
    old_version = "?version=" + str(snap["version_id"])
    assert owner.request("GET", root+"/file"+old_version, raw=True) == content
    assert owner.request("GET", root+"/snapshot"+old_version)["citations"]
    assert snapshot(owner, doc)["version_id"] == latest["version_id"]
    notes = f"/learning/notes?documentId={doc}"
    assert owner.request("GET", notes)[0]["versionId"] == snap["version_id"]
    assert not reused.request("GET", notes)
    reused.request("GET", root+"/file"+old_version, raw=True, status=404)
    assert not reused.request("GET", "/documents")
    reused.request("GET", root+"/snapshot", status=404)
    for client in (owner, reused, other):
        client.request("DELETE", "/me", {"password": password})
    print("A4 immutable UUID, original reading history and reused email isolation passed")


if __name__ == "__main__":
    configure()
    assert re.fullmatch(r"http://127\.0\.0\.1:\d+", os.environ["READER_TEST_PARSER"])
    match = re.fullmatch(r"http://127\.0\.0\.1:(\d+)", os.environ["READER_AGENT_URL"])
    assert match and os.environ["READER_TEST_PARSER"] != os.environ["READER_AGENT_URL"]
    with ThreadingHTTPServer(("127.0.0.1", int(match[1])), Agent) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            run(server)
        finally:
            server.shutdown()
