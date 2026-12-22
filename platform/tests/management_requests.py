"""D2.3. Use an exclusive hmrstage database and loopback mail only."""
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from uuid import uuid4
from pathlib import Path
import os
import time

from management import User, configure, directory, operate, sql


def submit(user, key, body, expected=200):
    headers = user.client.opener.addheaders
    user.client.opener.addheaders = [("Idempotency-Key", key)]
    try:
        return user.client.request("POST", "/admin/action", body, status=expected)
    finally:
        user.client.opener.addheaders = headers


def race(user, key, body):
    # Independent HTTP openers with the same authenticated session and CSRF token.
    from copy import copy
    from http.cookiejar import CookieJar
    from urllib.request import build_opener, HTTPCookieProcessor
    cookies = next(h.cookiejar for h in user.client.opener.handlers if isinstance(h, HTTPCookieProcessor))
    gate = Barrier(2, timeout=8)
    def send(_):
        peer = copy(user)
        peer.client = copy(user.client)
        jar = CookieJar()
        for cookie in cookies:
            jar.set_cookie(copy(cookie))
        peer.client.opener = build_opener(HTTPCookieProcessor(jar))
        gate.wait()
        return submit(peer, key, body)
    with ThreadPoolExecutor(2) as pool:
        a, b = pool.map(send, range(2))
    assert a["receipt"] == b["receipt"]
    return a["receipt"]


def competing_confirmations(master, staff, reader):
    gate = Barrier(2, timeout=8)
    def open_case(actor):
        key = str(uuid4())
        body = dict(action="openCase", query=reader.number, reason="risk", stamp=actor.target(reader)["stamp"])
        gate.wait()
        response = submit(actor, key, body, (200, 409))
        result = actor.do("result", requestId=key)
        if result["outcome"] == "completed":
            assert response["receipt"] == result["receipt"]
        else:
            assert response["code"] == "ADMIN_TARGET_CHANGED"
        return result["outcome"]
    count = f"SELECT COUNT(*) FROM admin_cases WHERE user_id='{reader.uid}'"
    before = int(sql(count))
    with ThreadPoolExecutor(2) as pool:
        assert sorted(pool.map(open_case, [master, staff])) == ["completed", "stale"]
    assert int(sql(count)) == before + 1


def run():
    configure()
    assert directory().resolve() == Path(os.environ["READER_MAIL_DIR"]).resolve()
    master, reader, staff = User(), User(), User()
    first = sql("SELECT initialized FROM admin_policy") == "0"
    _, token = operate("bootstrap" if first else "successor", master.uid,
                       [] if first else [str(uuid4()), str(uuid4())])
    master.bind(token)
    key = str(uuid4())
    target = master.target(reader)
    body = dict(action="freeze", query=reader.number, stamp=target["stamp"], reason="risk")
    receipt = race(master, key, body)
    assert sql(f"SELECT COUNT(*) FROM admin_cases WHERE user_id='{reader.uid}'") == "1"
    assert sql(f"SELECT COUNT(*) FROM account_events WHERE user_id='{reader.uid}' AND detail LIKE '%{receipt}%'") == "1"
    assert sql(f"SELECT COUNT(*) FROM account_mail WHERE user_id='{reader.uid}' AND kind='notice' AND detail LIKE '%{receipt}%'") == "1"
    assert sql(f"SELECT COUNT(*) FROM account_mail WHERE user_id='{reader.uid}' AND kind='notice' AND detail LIKE '账户已冻结%'") == "1"
    assert sql(f"SELECT COUNT(*) FROM admin_audit WHERE target='{reader.uid}' AND action_name='freeze' AND outcome='ok'") == "1"
    sql(f"UPDATE admin_modes SET touched=UTC_TIMESTAMP()-INTERVAL 2 MINUTE WHERE user_id='{master.uid}'")
    touched = f"SELECT touched FROM admin_modes WHERE user_id='{master.uid}'"
    previous = sql(touched)
    result = master.do("result", requestId=key)
    assert result["receipt"] == receipt and result["outcome"] == "completed" and result["action"] == "freeze"
    assert set(result) == {"receipt","action","outcome","recordedAt","requestId"}
    assert abs(result["recordedAt"] - time.time()*1000) < 60000
    assert submit(master, key, dict(reversed(list(body.items()))))["receipt"] == receipt
    assert sql(touched) == previous
    for changes in (dict(reason="abuse"),dict(action="unfreeze"),dict(query=staff.number),dict(stamp="changed")):
        assert submit(master,key,dict(body,**changes),409)["code"] == "ADMIN_REQUEST_CONFLICT"
    submit(master, "bad-id", body, 400)
    master.do("result",400,requestId="bad-id")
    assert master.do("result",requestId=str(uuid4()))["outcome"] == "unconfirmed"
    master.act("unfreeze",reader)
    assert submit(master,key,body)["receipt"] == receipt
    assert master.target(reader)["state"] == "active"
    stale = str(uuid4())
    previous = sql(touched)
    assert submit(master,stale,body,409)["code"] == "ADMIN_TARGET_CHANGED"
    assert master.do("result",requestId=stale)["outcome"] == "stale"
    submit(master,stale,body,409)
    assert sql(touched) == previous
    print("D2.3 concurrent freeze, both notices once, stable receipt, idle time, conflicts and stale confirmation passed")

    master.act("grant",staff,role="security",days="2")
    staff.bind()
    assert staff.do("result",requestId=key) == dict(outcome="unconfirmed", requestId=key)
    submit(staff,key,body,409)
    denied = str(uuid4())
    previous = sql(touched)
    submit(master,denied,dict(body,query=staff.number),403)
    assert master.do("result",requestId=denied)["outcome"] == "denied"
    assert previous == sql(touched)
    competing_confirmations(master, staff, reader)
    case_key = str(uuid4())
    case_body = dict(body,action="openCase",stamp=staff.target(reader)["stamp"])
    case_id = race(staff,case_key,case_body)
    staff.do("leave")
    staff.do("result",403,requestId=case_key)
    staff.enter(1)
    assert staff.do("result",requestId=case_key)["receipt"] == case_id
    master.act("revoke",staff)
    staff.do("result",403,requestId=case_key)
    master.act("grant",staff,role="security",days="2")
    staff.bind()
    assert staff.do("result",requestId=case_key)["outcome"] == "unconfirmed"
    submit(staff,case_key,case_body,409)
    print("D2.3 result isolation across operators, re-auth, revocation and reappointment passed")

    toggle = dict(action="policy",feature="registration",reason="duty",stamp=master.do("overview")["stamp"])
    switch_key = str(uuid4())
    before = int(sql("SELECT revision FROM admin_policy"))
    try:
        race(master,switch_key,toggle)
        assert not master.do("overview")["registration"]
        assert int(sql("SELECT revision FROM admin_policy")) == before+1
    finally:
        if not master.do("overview")["registration"]:
            master.do("policy",feature="registration",stamp=master.do("overview")["stamp"])
    quota = dict(action="quota",reason="capacity",query=reader.number,storage="2",daily="1",
                 days="1",stamp=master.target(reader)["stamp"])
    quota_key = str(uuid4())
    sql("CREATE TRIGGER d23_fail BEFORE INSERT ON admin_audit FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='test'")
    try:
        submit(master,quota_key,quota,503)
        assert not sql(f"SELECT 1 FROM account_quota WHERE user_id='{reader.uid}'")
    finally:
        sql("DROP TRIGGER d23_fail")
    assert master.do("result",requestId=quota_key)["outcome"] == "unconfirmed"
    submit(master,quota_key,quota)
    assert master.target(reader)["usage"]["storage"] == 2
    current = master.target(reader)
    sql(f"UPDATE account_quota SET until_at=UTC_TIMESTAMP()-INTERVAL 1 SECOND WHERE user_id='{reader.uid}'")
    submit(master,str(uuid4()),dict(quota,stamp=current["stamp"]),409)
    assert master.target(reader)["usage"]["untilAt"] is None
    addr = uuid4().hex+"@example.invalid"
    invitation = dict(action="invite", reason="support", address=addr,
                      stamp=master.do("invitation",address=addr)["stamp"])
    invite_key = str(uuid4())
    sql("CREATE TRIGGER d23_no_result BEFORE INSERT ON admin_requests FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='test'")
    try:
        submit(master,invite_key,invitation,503)
        assert not sql(f"SELECT 1 FROM account_mail WHERE email='{addr}'")
    finally:
        sql("DROP TRIGGER d23_no_result")
    assert master.do("result",requestId=invite_key)["outcome"] == "unconfirmed"
    race(master,invite_key,invitation)
    assert sql(f"SELECT COUNT(*) FROM account_mail WHERE email='{addr}' AND kind='invite'") == "1"
    print("D2.3 concurrent policy change and atomic rollback on audit failure passed")

    seat = master.target(staff)
    assert seat["adminModes"] == 1
    revoke = dict(action="revoke", reason="duty", query=staff.number, stamp=seat["stamp"])
    staff.do("leave")
    submit(master,str(uuid4()),revoke,409)
    assert master.target(staff)["adminModes"] == 0
    revoke["stamp"] = master.target(staff)["stamp"]
    revoke_key = str(uuid4())
    sql("CREATE TRIGGER d23_no_audit BEFORE INSERT ON admin_audit FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='test'")
    try:
        receipt = race(master,revoke_key,revoke)
    finally:
        sql("DROP TRIGGER d23_no_audit")
    assert master.do("result",requestId=revoke_key)["receipt"] == receipt
    assert master.target(staff)["role"] is None
    print("D2.3 competing operators, quota expiry, mail rollback, one invitation and emergency revocation passed")


if __name__ == "__main__":
    run()
