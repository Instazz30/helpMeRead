"""Exercise the running platform against real MySQL, including ownership and restart."""

import argparse
import os
from concurrent.futures import ThreadPoolExecutor
from http.cookiejar import CookieJar
import json
from pathlib import Path
import secrets
import subprocess
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import build_opener, HTTPCookieProcessor, Request


PROJECT = Path(__file__).resolve().parents[1]
BASE = os.environ.get("READER_TEST_URL", "http://127.0.0.1:8080").rstrip("/") + "/api/v1"


def sample_password():
    return "R7" + secrets.token_hex(6)


class Client:
    def __init__(self, timeout=20):
        self.account_id = None
        self.timeout = timeout
        self.opener = build_opener(HTTPCookieProcessor(CookieJar()))
        self.csrf = self.request("GET", "/auth/csrf")

    def request(self, method, path, body=None, *, status=200, content_type="application/json", protect=True, raw=False):
        headers = {"X-Reader-Account": self.account_id} if self.account_id else {}
        if method != "GET" and protect:
            headers[self.csrf["headerName"]] = self.csrf["token"]
        if isinstance(body, dict):
            body = json.dumps(body).encode()
        if body is not None:
            headers["Content-Type"] = content_type
        try:
            response = self.opener.open(Request(BASE + path, data=body, method=method, headers=headers), timeout=self.timeout)
        except HTTPError as error:
            response = error
        data = response.read()
        expected = {status} if isinstance(status, int) else set(status)
        assert response.status in expected, (method, path, response.status, data[:250])
        return data if raw else json.loads(data)

    def register(self, data, status=201):
        from test_mail import registration
        return self.request("POST", "/auth/register", registration(self, data), status=status)

    def login(self, email, password):
        self.account_id = None
        self.request("POST", "/auth/login", urlencode({"email": email, "password": password, "agreement": "v1"}).encode(),
                     content_type="application/x-www-form-urlencoded")
        self.csrf = self.request("GET", "/auth/csrf")
        self.account_id = self.csrf.get("accountId")

    def upload(self, name, data, folder=None, status=201):
        boundary = secrets.token_hex(16)
        body = f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{name}"\r\nContent-Type: application/octet-stream\r\n\r\n'.encode() + data + b"\r\n"
        if folder:
            body += f'--{boundary}\r\nContent-Disposition: form-data; name="folderId"\r\n\r\n{folder}\r\n'.encode()
        body += f"--{boundary}--\r\n".encode()
        return self.request("POST", "/documents", body, status=status, content_type=f"multipart/form-data; boundary={boundary}")


def run(restart):
    first, second = Client(), Client()
    suffix = secrets.token_hex(6)
    email = f"reader-{suffix}@example.invalid"
    other = f"other-{suffix}@example.invalid"
    password = sample_password()
    registration = {"email": email, "password": password, "displayName": "阅读测试"}
    first.request("GET", "/documents", status=401)
    first.request("POST", "/auth/register", registration, status=403, protect=False)
    first.request("POST", "/auth/register", {**registration, "password": "short"}, status=400)
    first.request("POST", "/auth/register", registration, status=400)
    first.register(registration)
    # Duplicate verified submissions are exercised concurrently in account_recovery.py.
    second.register({**registration, "email": other})
    for extra in ({}, {"agreement": "false"}, {"agreement": "obsolete"}):
        first.request("POST", "/auth/login", urlencode(dict(email=email, password=password, **extra)).encode(),
                      content_type="application/x-www-form-urlencoded", status=400)
        first.request("GET", "/me", status=401)
    first.request("POST", "/auth/login", urlencode({"email": email, "password": "incorrect", "agreement": "v1"}).encode(),
                  content_type="application/x-www-form-urlencoded", status=401)
    first.login(email.upper(), password)
    second.login(other, password)
    assert first.request("GET", "/me")["email"] == email
    first.request("GET", "/documents?offset=-1", status=400)
    first.request("POST", "/folders", {"name": " "}, status=400)
    first.request("GET", "/missing", status=404)
    assert first.request("GET", "/libraries")[0]["id"] != second.request("GET", "/libraries")[0]["id"]
    folder = first.request("POST", "/folders", {"name": "技术资料"}, status=201)
    first.request("POST", "/folders", {"name": "技术资料"}, status=409)
    data = "# 阅读测试\n\nmonitor 会上报工具调用。😀\n".encode()
    doc = first.upload("资料.md", data, folder["id"])
    todo = first.request("POST", f"/documents/{doc['id']}/todos", {"text": "核对 monitor 的定义"}, status=201)
    first.request("POST", f"/documents/{doc['id']}/todos", {"text": " "}, status=400)
    second.request("GET", f"/documents/{doc['id']}/todos", status=404)
    second.request("POST", f"/documents/{doc['id']}/todos", {"text": "越权待办"}, status=404)
    second.request("PATCH", f"/documents/{doc['id']}/todos/{todo['id']}", {"completed": True, "revision": 1}, status=404)
    second.request("DELETE", f"/documents/{doc['id']}/todos/{todo['id']}?revision=1", status=404)
    changed_todo = first.request("PATCH", f"/documents/{doc['id']}/todos/{todo['id']}", {"completed": True, "revision": 1})
    assert changed_todo["completed"] and changed_todo["revision"] == 2
    first.request("PATCH", f"/documents/{doc['id']}/todos/{todo['id']}", {"completed": False, "revision": 1}, status=409)
    first.request("PATCH", f"/documents/{doc['id']}/todos/{todo['id']}", {"revision": 2}, status=400)
    first.request("DELETE", f"/documents/{doc['id']}/todos/{todo['id']}?revision=1", status=409)
    first.upload("invalid.pdf", b"invalid PDF", status=400)
    first.upload("invalid.docx", b"invalid ZIP", status=400)
    first.upload("invalid.md", b"\xff\x00", status=400)
    first.upload("script.html", b"<script></script>", status=400)
    first.upload("empty.md", b"")
    first.request("DELETE", f"/folders/{folder['id']}", status=409)
    assert first.request("GET", f"/documents/{doc['id']}/file", raw=True) == data
    assert second.request("GET", "/documents") == []
    second.request("GET", f"/documents/{doc['id']}", status=404)
    second.request("GET", f"/documents/{doc['id']}/file", status=404, raw=True)
    second.request("PATCH", f"/documents/{doc['id']}", {"name": "偷改.md", "revision": 1}, status=404)
    second.request("DELETE", f"/documents/{doc['id']}?revision=1", status=404)
    second.upload("foreign.md", data, folder["id"], status=404)
    device = Client()
    device.login(email, password)
    assert device.request("GET", f"/documents/{doc['id']}/todos")[0]["completed"]
    assert len(device.request("GET", "/documents")) == 2
    assert len(first.request("GET", "/me/devices")) == 2
    changes = [
        {"name": "电脑.md", "folderId": folder["id"], "revision": 1},
        {"name": "手机.md", "folderId": folder["id"], "revision": 1},
    ]

    def rename(pair):
        client, payload = pair
        try:
            client.request("PATCH", f"/documents/{doc['id']}", payload)
            return "saved"
        except AssertionError as error:
            assert error.args[0][2] == 409, error
            return "conflict"

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(rename, [(first, changes[0]), (device, changes[1])])) == ["conflict", "saved"]
    print("通过注册、登录、CSRF、独立资料库、上传校验、跨账号隔离和并发修改。")
    if restart:
        subprocess.run(["python3", str(PROJECT / "dev.py"), "stop"], check=True)
        subprocess.run(["python3", str(PROJECT / "dev.py"), "start"], check=True)
        assert first.request("GET", "/me")["email"] == email
        assert device.request("GET", f"/documents/{doc['id']}/file", raw=True) == data
        print("通过 MySQL 与 Spring Boot 重启后的会话、资料库和原文件持久化。")
    remote = next(session for session in first.request("GET", "/me/devices") if not session["current"])
    second.request("DELETE", f"/me/devices/{remote['id']}", {"password": password}, status=404)
    first.request("DELETE", f"/me/devices/{remote['id']}", {"password": "incorrect"}, status=403)
    device.request("GET", "/me")
    for _ in range(2):
        first.request("DELETE", f"/me/devices/{remote['id']}", {"password": password})
    device.request("GET", "/me", status=401)
    first.request("DELETE", "/me", {"password": "incorrect"}, status=403)
    first.request("DELETE", "/me", {"password": password})
    first.request("GET", "/me", status=401)
    second.request("POST", "/auth/logout")
    second.request("GET", "/me", status=401)
    second.csrf = second.request("GET", "/auth/csrf")
    second.login(other, password)
    second.request("DELETE", "/me", {"password": password})
    print("通过设备会话撤销、退出登录和注销申请后旧会话失效。")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--restart", action="store_true", help="Restart the isolated local development services")
    run(parser.parse_args().restart)
