"""D2.2. Run alone against a disposable loopback MySQL instance with a file mailbox."""
from concurrent.futures import ThreadPoolExecutor
import os
import subprocess
from uuid import uuid4

from account_security import configure, sql
from data_safety import wait_for
from management import User, operate, otp
from integration import Client
from test_mail import directory


def second_device(staff):
    client = Client()
    client.login(staff.email, staff.password)
    def action(name, expected=200, **fields):
        return client.request("POST", "/admin/action", dict(action=name, reason="risk", **fields), status=expected)
    assert action("status", 403)["code"] == "ADMIN_SESSION_EXPIRED"
    action("enter", password=staff.password, code=otp(staff.secret, 1))
    assert action("status")["role"] == "security"
    return client, action


def officer(master):
    staff = User()
    master.act("grant", staff, role="security", days="2")
    staff.bind()
    return staff


def exits(master, reader):
    staff = officer(master)
    remote, action = second_device(staff)
    mode = staff.do("status")
    assert 0 < mode["remainingSeconds"] <= 900
    assert staff.do("status")["modeId"] == mode["modeId"]
    assert mode["modeId"] != action("status")["modeId"]
    staff.do("leave")
    assert staff.do("status", 403)["code"] == "ADMIN_SESSION_EXPIRED"
    assert action("lookup", query=reader.number)["reader"] == reader.number
    assert staff.do("leaveAll", 403)["code"] == "ADMIN_SESSION_EXPIRED"
    assert action("status")["role"] == "security"
    # Move a test clock in the database. A status probe must not extend idle time.
    sql(f"UPDATE admin_modes SET started=UTC_TIMESTAMP()-INTERVAL 10 MINUTE, "
        f"touched=UTC_TIMESTAMP()-INTERVAL 8 MINUTE WHERE user_id='{staff.uid}'")
    assert action("status")["remainingSeconds"] <= 420
    assert action("status")["remainingSeconds"] <= 420
    assert action("freeze", 403)["code"] == "ADMIN_REAUTH_REQUIRED"
    action("leaveAll")
    assert action("status", 403)["code"] == "ADMIN_SESSION_EXPIRED"
    assert remote.request("GET", "/me")["id"] == staff.uid
    assert staff.client.request("GET", "/me/security")["management"]["role"] == "security"
    master.act("revoke", staff)
    print("D2.2 current device exit, idle deadline, recent verification and all-device exit passed")

    staff = officer(master)
    remote, action = second_device(staff)
    staff.do("leaveAll", 403, query=master.number)
    assert action("status")["role"] == "security"
    staff.do("leaveAll")
    assert sql(f"SELECT COUNT(*) FROM admin_modes WHERE user_id='{staff.uid}'") == "0"
    assert action("status", 403)["code"] == "ADMIN_SESSION_EXPIRED"
    assert staff.do("status", 403)["code"] == "ADMIN_SESSION_EXPIRED"
    assert master.do("status")["role"] == "super"
    assert remote.request("GET", "/me")["id"] == staff.uid
    assert sql(f"SELECT COUNT(*) FROM admin_audit WHERE actor='{staff.uid}' AND action_name='leaveAll' AND outcome='ok'") == "1"
    master.act("revoke", staff)
    print("D2.2 two-device exit limited to the current administrator, audit and reading login passed")


def departing_issuer(master):
    refs = [str(uuid4()), str(uuid4())]
    former, candidate = User(), User()
    _, code = operate("successor", former.uid, refs)
    former.bind(code)
    former.act("grant", candidate, role="support", days="2")
    setup = candidate.do("setup", password=candidate.password)
    operate("revoke", former.uid, refs)
    assert former.do("status", 403)["code"] == "ADMIN_ROLE_REVOKED"
    error = candidate.do("accept", 403, password=candidate.password,
                         backup=setup["backup"], code=otp(setup["secret"]))
    assert error["code"] == "ADMIN_ROLE_REVOKED"
    assert not candidate.client.request("GET", "/me/security")["management"]
    assert former.client.request("GET", "/me")["id"] == former.uid
    assert master.do("audit", actor=former.uid, action_name="grant", outcome="ok")
    print("D2.2 pending binding cancelled on issuer departure, audit and reading login retained")


def concurrent_revoke(master, revoke_first):
    staff, reader = officer(master), User()
    remote, action = second_device(staff)
    stamp = staff.target(reader)["stamp"]
    seat = master.target(staff)["stamp"]
    def freeze():
        return staff.do("freeze", 403 if revoke_first else 200, query=reader.number, stamp=stamp)
    def revoke():
        return master.do("revoke", query=staff.number, stamp=seat)
    first, second, held = (revoke, freeze, staff) if revoke_first else (freeze, revoke, reader)
    # Hold only the first command's target. The second must actually be queued on
    # admin_policy before releasing it. No timing assumptions or production hooks.
    def waiting(fragment):
        return sql("SELECT COUNT(*) FROM information_schema.processlist WHERE id<>CONNECTION_ID() "
                   f"AND db=DATABASE() AND info LIKE '%{fragment}%' AND info LIKE '%FOR UPDATE%'") == "1"
    with ThreadPoolExecutor(2) as pool, subprocess.Popen(configure()+["--unbuffered"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
            env=dict(os.environ, MYSQL_PWD=os.environ["READER_DB_PASSWORD"])) as lock:
        lock.stdin.write(f"START TRANSACTION; SELECT id FROM users WHERE id='{held.uid}' FOR UPDATE;\n")
        lock.stdin.flush()
        assert lock.stdout.readline().strip() == held.uid
        try:
            a = pool.submit(first)
            wait_for(lambda: waiting("FROM users WHERE"))
            b = pool.submit(second)
            wait_for(lambda: waiting("FROM admin_policy"))
            assert not a.done() and not b.done()
        finally:
            lock.stdin.close()
            lock.wait(timeout=3)
        result, later = a.result(), b.result()
    if revoke_first:
        assert later["code"] == "ADMIN_ROLE_REVOKED"
    else:
        assert result["receipt"]
    assert sql(f"SELECT account_state FROM users WHERE id='{reader.uid}'") == ("active" if revoke_first else "frozen")
    assert sql(f"SELECT COUNT(*) FROM admin_cases WHERE user_id='{reader.uid}'") == ("0" if revoke_first else "1")
    assert sql(f"SELECT outcome FROM admin_audit WHERE actor='{staff.uid}' AND action_name='freeze'") == ("denied" if revoke_first else "ok")
    assert sql(f"SELECT COUNT(*) FROM admin_modes WHERE user_id='{staff.uid}'") == "0"
    assert staff.do("status",403)["code"] == action("status",403)["code"] == "ADMIN_ROLE_REVOKED"
    for client in (staff.client, remote):
        assert client.request("GET", "/me")["id"] == staff.uid
        assert not client.request("GET", "/me/security")["management"]
    print("D2.2 two active devices, in-flight order passed:", "revoke first" if revoke_first else "freeze first")


if __name__ == "__main__":
    configure()
    directory()
    master = User()
    first = sql("SELECT initialized FROM admin_policy") == "0"
    _, token = operate("bootstrap" if first else "successor", master.uid, [] if first else [str(uuid4()), str(uuid4())])
    master.bind(token)
    exits(master, User())
    concurrent_revoke(master, True)
    concurrent_revoke(master, False)
    departing_issuer(master)
