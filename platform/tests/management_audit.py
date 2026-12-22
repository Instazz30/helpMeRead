"""D2.4. Exclusive hmrstage database, file mailbox and private alert directory only."""
import json
import os
from contextlib import redirect_stderr
from io import StringIO
from pathlib import Path
from uuid import uuid4

from management import User, configure, directory, operate, sql
from management_requests import race, submit


def alerts():
    root = Path(os.environ["READER_ADMIN_ALERT_DIR"])
    return [json.loads(p.read_text()) for p in root.glob("*.json")]


def event(action, kind, actor):
    matches = [row for row in alerts() if row["action"] == action and
               row["event"] == kind and row["actor"] == actor]
    assert len(matches) == 1, (action, kind, len(matches))
    return matches[0]


def run():
    configure()
    assert directory().resolve() == Path(os.environ["READER_MAIL_DIR"]).resolve()
    root = Path(os.environ["READER_ADMIN_ALERT_DIR"])
    assert root.is_absolute() and root.is_dir() and not root.is_symlink()
    assert root.stat().st_mode & 0o077 == 0 and not list(root.iterdir())
    master, staff, reader = User(), User(), User()
    first = sql("SELECT initialized FROM admin_policy") == "0"
    action = "bootstrap" if first else "successor"
    deployment, token = operate(action, master.uid, [] if first else [str(uuid4()), str(uuid4())])
    master.bind(token)
    target = master.target(staff)
    grant = dict(action="grant", reason="duty", query=staff.number,
                 stamp=target["stamp"], role="support", days="7")
    key = str(uuid4())
    receipt = race(master, key, grant)
    row = event("grant", "high_risk", master.uid)
    assert row["receipt"] == receipt and row["target"] == staff.uid and row["outcome"] == "committed"
    assert row["reason"] == "duty" and row["authority"] == "super"
    audit = master.do("audit", receipt=receipt)
    assert len(audit) == 1 and audit[0]["transition"] == "reader -> support pending 7d"
    assert event(action, "deployment", "operator")["receipt"] == deployment
    assert master.do("result", requestId=key)["receipt"] == receipt
    assert master.do("audit", action_name="result")[0]["transition"] == "receipt "+receipt
    assert submit(master, key, dict(grant, days="6"), 409)["code"] == "ADMIN_REQUEST_CONFLICT"
    assert event("grant", "request_conflict", master.uid)["outcome"] == "denied"
    assert not any(row["action"] in ("lookup", "status", "result", "audit") for row in alerts())
    staff.bind()
    refused = str(uuid4())
    forbidden = dict(action="freeze", reason="risk", query=staff.number, stamp=master.target(staff)["stamp"])
    for _ in range(6):
        submit(master, refused, forbidden, 403)
    assert master.do("result", requestId=refused)["outcome"] == "denied"
    assert sql(f"SELECT COUNT(*) FROM admin_audit WHERE actor='{master.uid}' AND action_name='freeze' "
               "AND outcome='denied'") == "1"
    assert not any(row["event"] == "repeated_denial" for row in alerts())
    print("D2.4 committed grant, deployment, duplicate suppression, result correlation and conflict passed")

    # No credential or arbitrary request content may reach the audit or independent sink.
    marker = "synthetic-untrusted-detail"
    for _ in range(4):
        staff.do("freeze", 403, query=reader.number, stamp=marker)
    assert not any(row["event"] == "repeated_denial" for row in alerts())
    for _ in range(2):
        staff.do("freeze", 403, query=reader.number, stamp=marker)
    assert event("freeze", "repeated_denial", staff.uid)["outcome"] == "denied"
    assert sql(f"SELECT COUNT(*) FROM admin_audit WHERE actor='{staff.uid}' AND action_name='freeze' "
               "AND outcome='denied' AND transition='ADMIN_FORBIDDEN'") == "6"
    staff.do("audit", 403)
    master.do(marker, 403, password=marker)
    for _ in range(5):
        master.client.request("GET", "/admin/users", status=403)
    assert event("resource", "repeated_denial", master.uid)["outcome"] == "denied"
    sql("CREATE TRIGGER d24_counter BEFORE INSERT ON security_limits FOR EACH ROW "
        "SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic-counter-fault'")
    try:
        staff.do("freeze", 403, query=reader.number, stamp=marker)
        assert event("freeze", "counter_unavailable", staff.uid)["outcome"] == "denied"
    finally:
        sql("DROP TRIGGER d24_counter")
    master.act("quota", reader, storage="2", daily="1", days="3")
    assert master.do("audit", action_name="quota")[0]["transition"] == "1024MB 10/day -> 2MB 1/day 3d"
    assert event("quota", "high_risk", master.uid)["target"] == reader.uid
    for _ in range(5):
        reader.do("enter", 403, password=marker, code=marker)
    assert event("enter", "repeated_denial", reader.uid)["outcome"] == "denied"
    print("D2.4 repeated denials, audit permissions and quota changes passed")

    grant.update(query=reader.number, stamp=master.target(reader)["stamp"])
    seat = master.target(staff)
    failed_key = str(uuid4())
    reviewers = [str(uuid4()), str(uuid4())]
    stderr = StringIO()
    # If only the successful audit is blocked, the fallback must describe the rollback.
    sql("""DELIMITER //
CREATE TRIGGER d24_partial BEFORE INSERT ON admin_audit FOR EACH ROW
BEGIN
    IF NEW.outcome='ok' THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic-audit-fault';
    END IF;
END//
DELIMITER ;""")
    try:
        master.do("freeze", 503, query=reader.number, stamp=grant["stamp"])
        partial = event("freeze", "audit_unavailable", master.uid)
        assert partial["outcome"] == "rolled_back"
        assert sql(f"SELECT transition FROM admin_audit WHERE receipt='{partial['receipt']}' AND outcome='denied'") == "AUDIT_ROLLBACK"
        assert sql(f"SELECT account_state FROM users WHERE id='{reader.uid}'") == "active"
    finally:
        sql("DROP TRIGGER d24_partial")
    sql("CREATE TRIGGER d24_fail BEFORE INSERT ON admin_audit FOR EACH ROW "
        "SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic-audit-fault'")
    try:
        submit(master, failed_key, grant, 503)
        assert not sql(f"SELECT 1 FROM admin_seats WHERE user_id='{reader.uid}'")
        assert not sql(f"SELECT 1 FROM admin_requests WHERE request_id='{failed_key}'")
        master.do("lookup", 503, query=reader.number)
        assert event("grant", "audit_unavailable", master.uid)["outcome"] == "rolled_back"
        assert event("grant", "high_risk", master.uid)["receipt"] == receipt
        staff.do("freeze", 403, query=reader.number, stamp=marker)
        assert event("freeze", "audit_unavailable", staff.uid)["outcome"] == "denied"
        master.client.request("GET", "/admin/users", status=403)
        assert event("resource", "audit_unavailable", master.uid)["outcome"] == "denied"
        try:
            with redirect_stderr(stderr):
                operate("successor", reader.uid, reviewers)
            raise AssertionError("offline promotion must require a durable audit")
        except RuntimeError:
            assert any(row["event"] == "deployment" and row["action"] == "successor"
                       and row["target"] == reader.uid and row["outcome"] == "unconfirmed" for row in alerts())
        assert not sql(f"SELECT 1 FROM admin_seats WHERE user_id='{reader.uid}'")
        try:
            with redirect_stderr(stderr):
                operate("revoke", staff.uid, reviewers)
            raise AssertionError("deployment controls must not silently skip the approval audit")
        except RuntimeError:
            assert event("revoke", "deployment", "operator")["outcome"] == "unconfirmed"
        assert sql(f"SELECT authority FROM admin_seats WHERE user_id='{staff.uid}'") == "support"
        revoke = dict(action="revoke", reason="duty", query=staff.number, stamp=seat["stamp"])
        revoked = race(master, str(uuid4()), revoke)
        assert not sql(f"SELECT 1 FROM admin_seats WHERE user_id='{staff.uid}'")
        emergency = event("revoke", "audit_unavailable", master.uid)
        assert emergency["receipt"] == revoked and emergency["outcome"] == "committed"
        assert emergency["target"] == staff.uid and emergency["transition"] == "support -> reader"
        master.do("leaveAll")
        assert not sql(f"SELECT 1 FROM admin_modes WHERE user_id='{master.uid}'")
        assert event("leaveAll", "audit_unavailable", master.uid)["outcome"] == "committed"
        master.do("leave")
        assert event("leave", "audit_unavailable", master.uid)["transition"] == "ended 0"
    finally:
        sql("DROP TRIGGER d24_fail")
    master.enter(1)
    assert master.do("result", requestId=failed_key)["outcome"] == "unconfirmed"
    assert master.target(reader)["role"] is None
    assert not master.do("audit", receipt=revoked)
    assert master.act("signout", reader)["receipt"] == event("signout", "high_risk", master.uid)["receipt"]
    # Both deployment and online recovery use the action name 'recover'.
    officer, other = User(), User()
    master.act("grant", officer, role="security", days="3")
    officer.bind()
    with redirect_stderr(stderr):
        operate("successor", other.uid, reviewers)
        recovered, _ = operate("recover", other.uid, reviewers)
    assert not officer.do("audit", receipt=recovered)
    assert master.do("audit", receipt=recovered)[0]["transition"] == ",".join(reviewers)
    assert not any(uid in json.dumps(alerts()) + stderr.getvalue() for uid in reviewers)
    # Only this test's new, private directory is used. Simulate loss of its write permission.
    before = set(root.iterdir())
    root.chmod(0o500)
    try:
        opened = master.act("openCase", reader)["receipt"]
        assert opened in {row["receipt"] for row in master.do("cases")}
        assert set(root.iterdir()) == before
        with redirect_stderr(stderr):
            operate("revoke", other.uid, reviewers)
        assert "ADMIN_ALERT_SINK_FAILED" in stderr.getvalue()
    finally:
        root.chmod(0o700)
    master.act("updateCase", reader, case=opened, status="resolved")
    assert event("updateCase", "high_risk", master.uid)["transition"] == opened+" open -> resolved"
    evidence = json.dumps(alerts()) + sql("SELECT * FROM admin_audit") + stderr.getvalue()
    if os.getenv("READER_TEST_APP_LOG"):
        lines = Path(os.environ["READER_TEST_APP_LOG"]).read_text().splitlines()
        assert any("ADMIN_ALERT_SINK_FAILED" in line and opened in line for line in lines)
        evidence += "".join(line for line in lines if "ADMIN_ALERT" in line)
    for secret in (master.email, staff.email, reader.email, master.password, master.secret, master.backup,
                   token, key, target["stamp"], marker, "synthetic-audit-fault"):
        assert secret not in evidence
    assert all(p.stat().st_mode & 0o077 == 0 for p in root.glob("*.json"))
    print("D2.4 audit outages, rollback, emergency revoke and exit, deployment isolation, sink failure and redaction passed")


if __name__ == "__main__":
    run()
