"""Real-account checks for reading preference validation, isolation and concurrent devices."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
import subprocess
import sys
from uuid import uuid4

from integration import sample_password, Client


def run():
    owner, other = Client(), Client()
    password = sample_password()
    email = f"reader-settings-{uuid4()}@example.invalid"
    created = []
    root = "/me/reading-settings"
    try:
        owner.request("GET", root, status=401)
        for client, address in [(owner, email), (other, f"settings-other-{uuid4()}@example.invalid")]:
            client.register({"email": address, "password": password, "displayName": "阅读设置验证"})
            client.login(address, password); created.append(client)
        initial = owner.request("GET", root)
        assert initial["revision"] == 0 and initial["theme"] == "system" and initial["fontSize"] == 17 and initial["width"] == "standard"
        message = {"accountId": initial["accountId"], "revision": 0, "clientId": str(uuid4()), "sequence": 1}
        patch = {**message, "theme": "dark", "fontSize": 21, "width": "compact"}
        owner.request("PATCH", root, patch, status=403, protect=False)
        other.request("PATCH", root, patch, status=403)
        for invalid in [{}, {"theme": "custom"}, {"fontSize": 16}, {"fontSize": -1}, {"width": "unlimited"}, {"theme": "dark", "sequence": 0},
                        {"theme": "dark", "clientId": "invalid"}, {"theme": "dark", "revision": -1}, {"theme": "dark", "accountId": None}]:
            owner.request("PATCH", root, {**message, **invalid}, status=400)
        first = owner.request("PATCH", root, patch)
        assert first["revision"] == 1 and first["theme"] == "dark" and first["fontSize"] == 21 and first["width"] == "compact"
        assert abs((datetime.now(timezone.utc) - datetime.fromisoformat(first["updatedAt"].replace("Z", "+00:00"))).total_seconds()) < 5
        assert owner.request("PATCH", root, patch) == first, "重复请求不增加 revision 或更新时间"
        newer = owner.request("PATCH", root, {**message, "sequence": 2, "fontSize": 19})
        assert newer["revision"] == 2 and newer["theme"] == "dark" and newer["width"] == "compact"
        owner.request("PATCH", root, patch, status=409)
        owner.request("PATCH", root, {**message, "sequence": 3, "revision": 99, "theme": "light"}, status=409)
        device = Client(); device.login(email, password)
        assert device.request("GET", root) == newer
        remote = {**message, "clientId": str(uuid4()), "width": "wide"}
        device.request("PATCH", root, remote, status=409)
        latest = device.request("PATCH", root, {**remote, "revision": 2})
        assert latest["revision"] == 3 and latest["fontSize"] == 19 and latest["theme"] == "dark" and latest["width"] == "wide"
        owner.request("PATCH", root, {**message, "sequence": 3, "revision": 2, "theme": "light"}, status=409)
        merged = owner.request("PATCH", root, {**message, "sequence": 4, "revision": 3, "theme": "light"})
        assert merged["width"] == "wide" and merged["fontSize"] == 19 and merged["theme"] == "light"
        clients = [Client(), Client()]
        for c in clients: c.login(email, password)
        def compete(c):
            return c.request("PATCH", root, {**message, "clientId": str(uuid4()), "revision": merged["revision"], "theme": "system"}, status=(200, 409))
        with ThreadPoolExecutor(max_workers=2) as pool:
            outcomes = list(pool.map(compete, clients))
        assert sum("revision" in outcome for outcome in outcomes) == 1
        assert other.request("GET", root)["revision"] == 0 and other.request("GET", root)["theme"] == "system"
        if "--restart" in sys.argv:
            before = owner.request("GET", root)
            for operation in ("stop", "start"):
                subprocess.run([sys.executable, str(Path(__file__).resolve().parents[1] / "dev.py"), operation], check=True, stdout=subprocess.DEVNULL)
            assert device.request("GET", root) == before
            print("通过服务重启后的账号设置与已有登录会话恢复。")
        print("通过阅读设置默认值、合法选项、CSRF、账号绑定、幂等补存、过期请求拦截及部分字段合并。")
        print("通过独立设备共享、并发修改和跨账号隔离。")
    finally:
        for client in reversed(created): client.request("DELETE", "/me", {"password": password})


if __name__ == "__main__":
    run()
