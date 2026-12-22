"""Reproduce an upgrade from V24 on a private MySQL instance with synthetic documents."""
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
import os
import socket
import subprocess
from tempfile import TemporaryDirectory
from zipfile import ZipFile

PLATFORM = Path(__file__).resolve().parents[1]


def port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def run(root, dev, config):
    files, ledger = root/"files", root/"deletion-ledger"
    files.mkdir()
    url = f"http://127.0.0.1:{port()}"
    env = {k: os.environ[k] for k in ("PATH", "JAVA_HOME", "HOME", "TMPDIR", "LANG") if k in os.environ}
    env.update(READER_MODE="test", READER_TEST_URL=url, READER_TEST_JAR=str(dev.JAR),
               READER_PORT=url.split(":")[-1], READER_DB_PASSWORD=config["reader"],
               READER_DB_URL=f"jdbc:mysql://127.0.0.1:{dev.MYSQL_PORT}/reader_platform",
               READER_STORAGE=str(files), READER_DELETION_LEDGER=str(ledger),
               READER_SECURITY_KEY=config["security"], READER_ADMIN_KEY=config["admin"],
               READER_MAIL_DIR=str(root/"mail"), READER_AGENT_URL="http://127.0.0.1:1",
               READER_AGENT_TOKEN=config["agent"], READER_CALLBACK_TOKEN=config["callback"])
    os.environ.clear()
    os.environ.update(env)
    from integration import Client, sample_password
    from restore_drill import denied_start, offline, server
    password = sample_password()
    with ZipFile(dev.JAR) as jar:
        for entry in jar.namelist():
            if entry.startswith(("BOOT-INF/lib/", "BOOT-INF/classes/db/migration/")):
                jar.extract(entry, root)
    cp = os.pathsep.join(str(root / name) for name in ("BOOT-INF/classes", "BOOT-INF/lib/*"))
    subprocess.run(["java", "-cp", cp, str(PLATFORM/"tests/PreLedgerFixture.java")],
                   input=password, text=True, check=True, stdout=subprocess.DEVNULL)
    def fixture_sql(statement):
        subprocess.run(["mysql", f"--defaults-file={root}/mysql-admin.cnf", "reader_platform"],
                       input=statement, text=True, check=True)

    denied_start("Mount the original deletion ledger")
    assert not ledger.exists()
    obj, = files.iterdir()
    original = obj.read_bytes()
    obj.write_bytes(b"!" * len(original))
    offline("init-pre-v26", False)
    assert not ledger.exists() and not (files/".hmr-id").exists()
    obj.write_bytes(original)
    fixture_sql("INSERT INTO account_events(user_id,detail) SELECT id,'sample' FROM users")
    offline("init-pre-v26", False)
    assert not ledger.exists()
    fixture_sql("DELETE FROM account_events WHERE detail='sample'")
    fixture_sql("UPDATE flyway_schema_history SET installed_on=installed_on - INTERVAL 1 DAY WHERE version='26'")
    offline("init-pre-v26", False)
    assert not ledger.exists()
    fixture_sql("UPDATE flyway_schema_history SET installed_on=installed_on + INTERVAL 1 DAY WHERE version='26'")
    offline("init-pre-v26", False, READER_MODE="production")
    assert not ledger.exists()
    offline("init-pre-v26")
    offline("audit")
    offline("init-pre-v26", False)
    with server():
        user = Client()
        user.login("legacy@example.invalid", password)
        doc, = user.request("GET", "/documents")
        assert user.request("GET", f"/documents/{doc['id']}/file", raw=True) == original
    ledger.rename(root/"offline")
    offline("init-pre-v26", False)
    denied_start("Missing ledger or file identity")
    assert not ledger.exists()
    print("V24 upgrade, file verification, original login/download and missing ledger protection OK")


if __name__ == "__main__":
    spec = spec_from_file_location("test_dev", PLATFORM/"dev.py")
    dev = module_from_spec(spec)
    spec.loader.exec_module(dev)
    with TemporaryDirectory(prefix="hmr-pre26-", dir="/tmp") as tmp:
        dev.RUNTIME = Path(tmp)
        dev.MYSQL_PORT = port()
        try:
            run(dev.RUNTIME, dev, dev.start_database())
        finally:
            admin = dev.RUNTIME/"mysql-admin.cnf"
            if admin.exists() and (dev.RUNTIME/"mysql.sock").exists():
                subprocess.run(["mysqladmin", f"--defaults-file={admin}", "shutdown"], check=True)
            elif (dev.RUNTIME/"mysql.pid").exists():
                dev.stop(dev.RUNTIME/"mysql.pid", str(dev.RUNTIME/"mysql"))
