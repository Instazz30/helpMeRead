"""D1 regression tests. Only on an exclusive hmrstaged1* test instance and its temporary files."""
from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
import subprocess
import tempfile
import time
from uuid import uuid4

from account_security import configure, sql
from management import User
from test_mail import directory


def wait_for(condition, seconds=12):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if condition():
            return
        time.sleep(.15)
    raise AssertionError("Timed out waiting for " + condition.__name__)


def isolated():
    directory()
    assert configure()[-2].startswith("hmrstaged1")
    storage = Path(os.environ["READER_STORAGE"]).resolve()
    assert storage.is_relative_to(Path("/private/tmp")) or storage.is_relative_to(Path(tempfile.gettempdir()).resolve())
    assert (storage.parent / "d1-disposable").is_file()
    return storage


def revoke_during_write(storage, deleting=False):
    owner = User()
    name = "d1_" + uuid4().hex
    if deleting:
        doc = owner.client.upload(name+".md",b"# retained")["id"]
    before = set(storage.iterdir())
    event, row = ("DELETE", "OLD") if deleting else ("INSERT", "NEW")
    # Hold a write after the request passed the authentication filter. No sleeps for ordering.
    with subprocess.Popen(configure() + ["--unbuffered"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          text=True, env=dict(os.environ, MYSQL_PWD=os.environ["READER_DB_PASSWORD"])) as lock:
        lock.stdin.write(f"SELECT GET_LOCK('{name}',0);\n")
        lock.stdin.flush()
        assert lock.stdout.readline().strip() == "1"
        sql(f"""DELIMITER //
            CREATE TRIGGER {name} BEFORE {event} ON documents FOR EACH ROW
            BEGIN
              IF {row}.name='{name}.md' THEN
                IF GET_LOCK('{name}',15)<>1 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='test timeout'; END IF;
                DO RELEASE_LOCK('{name}');
              END IF;
            END//
            DELIMITER ;
        """)
        try:
            with ThreadPoolExecutor(1) as executor:
                if deleting:
                    response = executor.submit(owner.client.request,"DELETE",f"/documents/{doc}?revision=1",status=401)
                else:
                    response = executor.submit(owner.client.upload, name+".md", b"# temporary", status=401)
                try:
                    wait_for(lambda: sql("SELECT COUNT(*) FROM information_schema.processlist WHERE state='User lock'") == "1")
                    sql(f"DELETE FROM SPRING_SESSION WHERE PRINCIPAL_NAME='{owner.uid}'")
                    assert sql(f"SELECT COUNT(*) FROM SPRING_SESSION WHERE PRINCIPAL_NAME='{owner.uid}'") == "0"
                finally:
                    lock.stdin.close()
                    lock.wait(timeout=3)
                response.result()
        finally:
            sql("DROP TRIGGER " + name)
    assert sql(f"SELECT COUNT(*) FROM documents WHERE name='{name}.md'") == ("1" if deleting else "0")
    assert set(storage.iterdir()) == before
    if deleting:
        assert sql(f"SELECT COUNT(*) FROM deletion_records WHERE marker='{doc}.document'") == "0"
        assert not (Path(os.environ["READER_DELETION_LEDGER"])/(doc+".document")).exists()
    print(f"D1 revoked in-flight {event} rejected, database and file rolled back")


def delete_with_failure(storage):
    owner = User()
    doc = owner.client.upload("temporary.md", b"# temporary")
    key = sql(f"SELECT object_key FROM documents WHERE id='{doc['id']}'")
    path = f"/documents/{doc['id']}?revision=1"
    owner.client.request("PUT",f"/documents/{doc['id']}/favorite",{})
    owner.client.request("DELETE",f"/documents/{doc['id']}/favorite")
    owner.client.request("POST",f"/documents/{doc['id']}/reader/activity",
                         dict(endMs=int(time.time()*1000),elapsedMs=500,characters=6))
    owner.client.request("PATCH","/me/reader-card",dict(finish="silver",accountId=owner.uid))
    mode = storage.stat().st_mode
    try:
        storage.chmod(0o500)
        owner.client.request("DELETE", path)
        assert sql(f"SELECT COUNT(*) FROM documents WHERE id='{doc['id']}'") == "0"
        assert (storage / key).is_file()
        owner.client.request("DELETE", path, status=404)
        wait_for(lambda: sql(f"SELECT COUNT(*) FROM file_cleanup WHERE object_key='{key}' AND attempts>0") == "1")
    finally:
        storage.chmod(mode)
    wait_for(lambda: not (storage / key).exists() and sql(f"SELECT COUNT(*) FROM file_cleanup WHERE object_key='{key}'") == "0", 25)
    print("D1 read-only storage: queued durably, repeated request safe, retry removed file")


if __name__ == "__main__":
    files = isolated()
    revoke_during_write(files)
    revoke_during_write(files, deleting=True)
    delete_with_failure(files)
