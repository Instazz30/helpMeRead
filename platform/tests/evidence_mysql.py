"""Run the project's document search against a private, throwaway MySQL database."""
from contextlib import contextmanager
from importlib.util import module_from_spec, spec_from_file_location
import json
import os
from pathlib import Path
import socket
import subprocess
from tempfile import TemporaryDirectory
from zipfile import ZipFile


PLATFORM = Path(__file__).resolve().parents[1]


def compile_probe(jar, folder):
    if not jar.is_file():
        raise RuntimeError("请先按 platform/README.md 构建平台 JAR，或用 --backend literal 运行受控测试。")
    with ZipFile(jar) as archive:
        for name in archive.namelist():
            if name.startswith("BOOT-INF/lib/") or name.startswith("BOOT-INF/classes/com/helpmeread/"):
                archive.extract(name, folder)
    cp = os.pathsep.join(str(folder / f) for f in (".", "BOOT-INF/classes", "BOOT-INF/lib/*"))
    # Use the current search implementation even if the packaged service predates it.
    subprocess.run(["javac", "-proc:none", "-encoding", "UTF-8", "-cp", cp, "-d", str(folder),
                    str(PLATFORM / "src/main/java/com/helpmeread/platform/DocumentTextService.java"),
                    str(PLATFORM / "tests/EvidenceSearch.java")], check=True)
    return cp


@contextmanager
def mysql_search(rows):
    # Own a separate dev module and a short socket path. Never use the development data directory.
    spec = spec_from_file_location("eval_dev", PLATFORM / "dev.py")
    dev = module_from_spec(spec)
    spec.loader.exec_module(dev)
    with TemporaryDirectory(prefix="reader-eval-", dir="/tmp") as tmp:
        dev.RUNTIME = Path(tmp)
        cp = compile_probe(dev.JAR, dev.RUNTIME)
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            dev.MYSQL_PORT = sock.getsockname()[1]
        try:
            config = dev.start_database()
            env = {"PATH": os.environ["PATH"], "EVAL_DB_PASSWORD": config["reader"]}
            with subprocess.Popen(["java", "-cp", cp, "EvidenceSearch", str(dev.MYSQL_PORT)],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
                                  encoding="utf-8", env=env) as proc:
                def send(value):
                    print(json.dumps(value), file=proc.stdin, flush=True)
                    line = proc.stdout.readline()
                    if not line:
                        raise RuntimeError("Java 评测进程已退出。")
                    return line.strip()

                texts = [r["normalized_text"] for r in rows]
                if send(texts) != "ready":
                    raise RuntimeError("Java 检索样本初始化失败。")

                def search(args):
                    items = json.loads(send(args))
                    for item in items:
                        anchor = item["anchor_id"]
                        if not (1 <= anchor <= len(texts) and item["reading_order"] == anchor
                                and item["normalized_text"] == texts[anchor-1]):
                            raise RuntimeError("Java 返回的段落与合成文档不一致。")
                    return items

                if [r["anchor_id"] for r in search({"query": "清理", "limit": 3})] != [93]:
                    raise RuntimeError("全文检索预检失败。")
                yield search
        finally:
            admin = dev.RUNTIME / "mysql-admin.cnf"
            if admin.exists() and (dev.RUNTIME / "mysql.sock").exists():
                subprocess.run(["mysqladmin", f"--defaults-file={admin}", "shutdown"], check=True)
            elif (dev.RUNTIME / "mysql.pid").exists():
                dev.stop(dev.RUNTIME / "mysql.pid", str(dev.RUNTIME / "mysql"))
