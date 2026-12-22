"""Real MySQL checks for progress ownership, coordinate validation and concurrent devices."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import secrets
import subprocess
import sys
import time
from uuid import uuid4

from integration import sample_password, Client


def snapshot(client, document):
    for _ in range(120):
        result = client.request("GET", f"/documents/{document}/reader/snapshot", status=(200, 202))
        if result.get("state") == "ready":
            return result
        time.sleep(0.1)
    raise AssertionError("解析未完成")


def save_markdown(client, document, version, text):
    boundary = secrets.token_hex(16)
    data = (f'--{boundary}\r\nContent-Disposition: form-data; name="baseVersion"\r\n\r\n{version}\r\n'
            f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="progress.md"\r\nContent-Type: text/markdown\r\n\r\n').encode() + text.encode() + f'\r\n--{boundary}--\r\n'.encode()
    client.request("POST", f"/documents/{document}/reader/save", data, content_type=f"multipart/form-data; boundary={boundary}")
    return snapshot(client, document)


def run():
    owner, other = Client(), Client()
    password = sample_password()
    email, other_email = f"progress-{uuid4()}@example.invalid", f"progress-other-{uuid4()}@example.invalid"
    created = []
    try:
        for client, address in [(owner, email), (other, other_email)]:
            client.register({"email": address, "password": password, "displayName": "阅读进度验证"})
            client.login(address, password)
            created.append(client)
        text = "# 进度同步\n\n😀monitor 会把工具调用和任务结果推给前端。\n\n用户能在不同设备接着阅读。\n"
        document = owner.upload("进度同步.md", text.encode())["id"]
        original = snapshot(owner, document)
        page, item = next((p + 1, i) for p, values in enumerate(original["pages"]) for i, value in enumerate(values) if "😀monitor" in value)
        root = f"/documents/{document}/reader/progress"
        initial = owner.request("GET", root + f"?parse={original['parse_id']}")
        assert initial["revision"] == 0 and initial["position"] is None and initial["accountId"]
        point = {"parse_id": original["parse_id"], "page_no": page, "item_no": item, "offset16": 2, "page_fraction": 0.1, "viewport_ratio": 0.05}
        writer = str(uuid4())
        first = {"position": point, "revision": 0, "clientId": writer, "sequence": 1}
        other.request("GET", root, status=404)
        other.request("POST", root, first, status=404)
        owner.request("POST", root, first, status=403, protect=False)
        for invalid in [{"offset16": 1}, {"offset16": -1}, {"page_no": 9999}, {"item_no": 9999}, {"viewport_ratio": 2}, {"page_fraction": -0.1}, {"item_no": None}]:
            owner.request("POST", root, {**first, "position": {**point, **invalid}}, status=400)
        owner.request("POST", root, {**first, "sequence": 0}, status=400)
        owner.request("POST", root, {**first, "clientId": "invalid"}, status=400)
        saved = owner.request("POST", root, first)
        assert saved["revision"] == 1 and saved["position"] == point
        assert owner.request("POST", root, first)["revision"] == 1, "相同请求须幂等"
        point2 = {**point, "offset16": 3}
        newer = owner.request("POST", root, {**first, "position": point2, "sequence": 2})
        assert newer["revision"] == 2, "同页新序号可补存离开页面前的位置"
        owner.request("POST", root, first, status=409)
        device = Client(); device.login(email, password)
        assert device.request("GET", root)["position"] == point2
        device_id = str(uuid4())
        device.request("POST", root, {**first, "clientId": device_id}, status=409)
        accepted = device.request("POST", root, {**first, "clientId": device_id, "revision": 2})
        assert accepted["revision"] == 3
        owner.request("POST", root, {**first, "revision": 2, "sequence": 99}, status=409)
        contenders = [Client(), Client()]
        for client in contenders: client.login(email, password)
        def compete(client):
            return client.request("POST", root, {**first, "revision": 3, "clientId": str(uuid4())}, status=(200, 409))
        with ThreadPoolExecutor(2) as pool: results = list(pool.map(compete, contenders))
        assert sum("revision" in result for result in results) == 1
        revision = owner.request("GET", root)["revision"]
        assert revision == 4
        foreign = other.upload("同内容.md", text.encode())["id"]
        foreign_parse = snapshot(other, foreign)["parse_id"]
        other.request("POST", f"/documents/{foreign}/reader/progress", first, status=404)
        owner.request("GET", root + f"?parse={foreign_parse}", status=404)
        current = save_markdown(owner, document, original["version_id"], "新增说明。\n\n" + text)
        mapped = owner.request("GET", root + f"?parse={current['parse_id']}")
        assert mapped["exact"] and mapped["position"]["parse_id"] == current["parse_id"]
        assert mapped["currentVersion"]
        assert not owner.request("GET", root + f"?parse={original['parse_id']}")["currentVersion"]
        p = mapped["position"]
        assert "😀monitor" in current["pages"][p["page_no"] - 1][p["item_no"]]
        owner.request("POST", root, {**first, "revision": revision, "clientId": str(uuid4())}, status=409)
        owner.request("POST", root, {**first, "position": mapped["position"], "revision": revision, "clientId": str(uuid4())})
        changed = save_markdown(owner, document, current["version_id"], "# 已改写\n\n这一段已有新的内容。\n")
        approximate = owner.request("GET", root + f"?parse={changed['parse_id']}")
        assert not approximate["exact"] and approximate["position"]["parse_id"] == changed["parse_id"]
        empty = save_markdown(owner, document, changed["version_id"], "")
        assert owner.request("GET", root + f"?parse={empty['parse_id']}")["position"] is None
        pdf = owner.upload("页内位置.pdf", (Path(__file__).resolve().parents[2] / "tests/fixtures/field-notes.pdf").read_bytes())["id"]
        pdf_parse = snapshot(owner, pdf)["parse_id"]
        page_point = {**point, "parse_id": pdf_parse, "page_no": 2, "item_no": None, "offset16": None, "page_fraction": 0.4}
        pdf_root = f"/documents/{pdf}/reader/progress"
        assert owner.request("POST", pdf_root, {**first, "position": page_point})["position"] == page_point
        if "--restart" in sys.argv:
            durable = owner.request("GET", pdf_root)
            for operation in ("stop", "start"):
                subprocess.run([sys.executable, str(Path(__file__).resolve().parents[1] / "dev.py"), operation], check=True, stdout=subprocess.DEVNULL)
            restored = owner.request("GET", pdf_root)
            assert restored["position"] == durable["position"] and restored["revision"] == durable["revision"]
            print("通过 Spring Boot、MySQL 与 Agent 重启后的账号会话与阅读进度恢复。")
        print("通过账号隔离、CSRF、UTF-16 边界、幂等补存、并发设备冲突及旧页面防覆盖。")
        print("通过同账号恢复、Markdown 版本映射与改写降级、空文档及 PDF 页内位置。")
    finally:
        for client in reversed(created):
            client.request("DELETE", "/me", {"password": password})


if __name__ == "__main__":
    run()
