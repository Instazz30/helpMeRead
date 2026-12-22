"""D1 offline restore drill. Two empty, disposable hmrstaged1* schemas and a dedicated port."""
from contextlib import contextmanager
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import tempfile
import time
from urllib.parse import urlparse
from uuid import uuid4

from account_security import configure, sql
from data_safety import wait_for
from integration import Client
from management import User, operate
from reading_progress import snapshot, save_markdown
from test_mail import invite

JAR = Path(os.environ["READER_TEST_JAR"]).resolve()
URL = os.environ["READER_TEST_URL"]
JAVA = ["java", "-jar", str(JAR)]


def offline(action, expected=True, **env):
    result = subprocess.run(JAVA + ["recovery", action], env=dict(os.environ, **env),
                            text=True, capture_output=True, timeout=25)
    assert (result.returncode == 0) == expected, (action, result.stdout[-200:], result.stderr[:350])
    return result.stdout


@contextmanager
def server():
    with tempfile.TemporaryFile() as log:
        app = subprocess.Popen(JAVA, stdout=log, stderr=log)
        try:
            for _ in range(100):
                if app.poll() is not None:
                    log.seek(0)
                    raise AssertionError([s[:180] for s in log.read().decode().splitlines() if "Caused by" in s][-2:])
                try:
                    with socket.create_connection(("127.0.0.1",urlparse(URL).port),timeout=.5):
                        break
                except OSError:
                    time.sleep(.2)
            else:
                raise AssertionError("server did not start")
            Client()
            yield
        finally:
            if app.poll() is None:
                app.terminate()
            app.wait(timeout=15)


def denied_start(message):
    result = subprocess.run(JAVA, text=True, capture_output=True, timeout=20)
    assert result.returncode != 0 and message in result.stdout+result.stderr
    assert "Tomcat started on port" not in result.stdout


def schemas():
    source = configure()[-2]
    destination = os.environ["READER_TEST_RESTORE_SCHEMA"]
    assert source.startswith("hmrstaged1") and re.fullmatch(r"hmrstaged1\w+", destination) and source != destination
    for schema in (source,destination):
        assert sql(f"SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='{schema}'") == "0"
    return source,destination


def run(root):
    source,destination = schemas()
    port = urlparse(URL).port
    assert JAR.is_file() and port and not os.environ.get("READER_SMTP_HOST")
    with socket.socket() as sock:
        sock.bind(("127.0.0.1",port))
    ledger,files,copy = root/"ledger",root/"files",root/"snapshot"
    os.environ.update(READER_PORT=str(port), READER_BIND_ADDRESS="127.0.0.1", READER_PUBLIC_URL=URL,
                      READER_MAIL_DIR=str(root/"mail"),READER_STORAGE=str(files),READER_DELETION_LEDGER=str(ledger),
                      READER_AGENT_URL=os.environ["READER_TEST_PARSER"],READER_AI_DAILY="0")
    assert re.fullmatch(r"http://127\.0\.0\.1:\d+",os.environ["READER_AGENT_URL"])
    with server():
        owner, retired, cancelled = User(), User(), User()
        owner.bind(operate("bootstrap",owner.uid)[1])
        client = owner.client
        saved = client.upload("keep.md", b"# keep")["id"]
        retained = sql(f"SELECT object_key FROM documents WHERE id='{saved}'")
        doc = client.upload("two.md", b"# first")["id"]
        ver = snapshot(client,doc)["version_id"]
        save_markdown(client,doc,ver,"# second")
        keys = sql(f"SELECT object_key FROM document_versions WHERE document_id='{doc}'").splitlines()
        assert len(keys)==2
        gone = retired.client.upload("gone.md", b"# gone")["id"]
        gone_key = sql(f"SELECT object_key FROM documents WHERE id='{gone}'")
        cancelled.client.request("DELETE","/me",dict(password=cancelled.password))
        invite(uuid4().hex+"@example.invalid")
        assert int(sql("SELECT COUNT(*) FROM admin_modes")) > 0
        assert int(sql("SELECT COUNT(*) FROM account_mail WHERE state='open'")) > 0
    mysql = configure()
    auth = dict(os.environ,MYSQL_PWD=os.environ["READER_DB_PASSWORD"])
    backup = subprocess.check_output(["mysqldump",*mysql[1:-2],"--no-tablespaces","--set-gtid-purged=OFF",
                                      "--single-transaction","--skip-add-drop-table",source],env=auth)
    shutil.copytree(files,copy)
    old = offline("checkpoint").split("checkpoint=")[-1].strip()
    print("D1 fresh install, two versions, consistent pre-deletion snapshot")
    with server():
        client.request("DELETE",f"/documents/{doc}?revision=1",status=409)
        assert not (ledger/(doc+".document")).exists()
        Client().request("POST","/auth/cancel-deletion",dict(email=cancelled.email,password=cancelled.password))
        retired.client.request("DELETE","/me",dict(password=retired.password))
        sql(f"UPDATE account_deletions SET due_at=UTC_TIMESTAMP(6) WHERE user_id='{retired.uid}'")
        wait_for(lambda: sql(f"SELECT COUNT(*) FROM users WHERE id='{retired.uid}'")=="0")
        files.chmod(0o500)
        try:
            client.request("DELETE",f"/documents/{doc}?revision=2")
            wait_for(lambda: sql("SELECT COUNT(*) FROM file_cleanup WHERE attempts>0")=="2")
            assert all((files/key).exists() for key in keys)
        finally:
            files.chmod(0o700)
    with server():
        wait_for(lambda: sql("SELECT COUNT(*) FROM file_cleanup")=="0", 30)
        assert all(not (files/key).exists() for key in keys+[gone_key])
    latest = offline("checkpoint").split("checkpoint=")[-1].strip()
    assert old != latest and re.fullmatch("[a-f0-9]{64}",latest)
    print("D1 conflict safe, account cleanup and multi-version retry across restart passed")
    subprocess.run(mysql[:-2]+[destination,"-BN"],input=backup,env=auth,check=True)
    os.environ.update(READER_DB_URL=os.environ["READER_DB_URL"].replace("/"+source+"?","/"+destination+"?"),
                      READER_STORAGE=str(copy), READER_RECOVERY_CHECKPOINT=latest)
    assert configure()[-2] == destination
    denied_start("Database is behind deletion ledger")
    offline("prepare",False,READER_DELETION_LEDGER=str(root/"missing"))
    assert not (root/"missing").exists()
    assert sql("SELECT phase FROM recovery_state") == "hold"
    denied_start("Restore on hold")
    offline("prepare",False,READER_RECOVERY_CHECKPOINT=old)
    mark = ledger/(doc+".document")
    original = mark.read_bytes()
    mark.write_text(str(uuid4()))
    offline("prepare",False)
    mark.write_bytes(original)
    assert int(sql("SELECT COUNT(*) FROM admin_modes")) > 0
    offline("prepare")
    for table in ("SPRING_SESSION","admin_modes","admin_seats","account_mail WHERE state='open'"):
        assert sql("SELECT COUNT(*) FROM "+table) == "0", table
    assert sql(f"SELECT COUNT(*) FROM documents WHERE id='{doc}'")=="0"
    assert sql(f"SELECT account_state FROM users WHERE id='{retired.uid}'") == "deleting"
    assert sql(f"SELECT account_state FROM users WHERE id='{cancelled.uid}'") == "frozen"
    assert sql("SELECT phase FROM recovery_state")=="review"
    assert (copy/gone_key).exists()
    assert sql(f"SELECT COUNT(*) FROM deletion_files WHERE object_key='{gone_key}'")=="1"
    denied_start("Restore on hold")
    offline("approve",False,READER_RECOVERY_REVIEWED="no")
    print("D1 missing, stale and tampered ledger blocked, credentials invalidated, cancellation quarantined")
    stray = copy/str(uuid4())
    stray.write_bytes(b"unknown")
    assert "residual=1" in offline("audit",False)
    assert stray.read_bytes()==b"unknown"
    stray.unlink()
    (copy/retained).write_bytes(b"# fake")
    assert "damaged=1" in offline("approve",False,READER_RECOVERY_REVIEWED="yes")
    (copy/retained).write_bytes(b"# keep")
    offline("approve",READER_RECOVERY_REVIEWED="yes")
    with server():
        client.request("GET","/me",status=401)
        owner.login()
        assert owner.client.account_id==owner.uid
        assert owner.client.request("GET",f"/documents/{saved}/file",raw=True)==b"# keep"
        owner.client.request("GET",f"/documents/{doc}",status=404)
        wait_for(lambda: sql(f"SELECT COUNT(*) FROM users WHERE id='{retired.uid}'")=="0")
        wait_for(lambda: all(not (copy/key).exists() for key in keys+[gone_key]))
        assert sql(f"SELECT account_state FROM users WHERE id='{cancelled.uid}'")=="frozen"
        assert sql("SELECT registration+parsing FROM admin_policy") == "0"
    assert "residual=0 damaged=0" in offline("audit")
    print("D1 audit detected orphan and corruption, approved restore preserved neighbor and erased retired files")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="hmr-restore-") as tmp:
        run(Path(tmp))
