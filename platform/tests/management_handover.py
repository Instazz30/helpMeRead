"""D2.5. Run only on a fresh isolated hmrstage database with synthetic reviewers."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Barrier
from unittest.mock import patch
from uuid import uuid4

from management import User, configure, directory, operate, otp, sql
from deployment import sign
from integration import Client
import admin

REVIEWERS = [str(uuid4()), str(uuid4())]


def reject(call, *args):
    try:
        call(*args)
    except ValueError:
        return
    raise AssertionError("Expected refusal")


def signatures(data):
    return [sign(data, name) for name in REVIEWERS]


def decision(action, user):
    data = admin.prepare(action, user.uid)
    approvals = signatures(data)
    return lambda: admin.apply(data, approvals)


def race(left, right):
    gate = Barrier(2, timeout=10)
    def try_once(call):
        gate.wait()
        try:
            return call()
        except ValueError:
            return None
    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(try_once, (left, right)))
    assert sum(item is not None for item in results) == 1
    return results


def cli(*args):
    return subprocess.run([sys.executable, "-B", admin.__file__, *args], capture_output=True)


def review_checks(user):
    data = cli("prepare", "successor", user.uid).stdout
    plan = json.loads(data)
    assert plan["role"] == "reader" and plan["otherReadySupers"] == 1
    a, b = signatures(data)
    reject(admin.apply, data, [a])
    reject(admin.apply, data, [a, a])
    reject(admin.apply, data, [a, (b[0], a[1])])
    reject(admin.apply, data, [a, (str(uuid4()), b[1])])
    reject(admin.apply, data, [a, sign(data, user.uid)])
    reject(admin.apply, data.replace(b'"successor"', b'"recover"'), [a, b])
    assert cli("successor", user.uid, *REVIEWERS).returncode != 0
    roster = Path(os.environ.pop("READER_ADMIN_REVIEWERS"))
    try:
        reject(admin.apply, data, [a, b])
    finally:
        os.environ["READER_ADMIN_REVIEWERS"] = str(roster)
    original = roster.read_bytes()
    try:
        keys = json.loads(original)
        keys[b[0]] = keys[a[0]]+" another-comment"
        roster.write_text(json.dumps(keys))
        reject(admin.apply, data, [a, b])
    finally:
        roster.write_bytes(original)
    for change in ("expired", "instance"):
        copy = dict(plan, receipt=str(uuid4()))
        if change == "expired":
            copy["issued"] -= 901
            copy["expiresUTC"] = datetime.fromtimestamp(copy["issued"]+900, timezone.utc).isoformat()
        else:
            copy["deployment"] = str(uuid4())
        altered = (json.dumps(copy, indent=2, sort_keys=True)+"\n").encode()
        reject(admin.apply, altered, signatures(altered))
        assert admin.status(copy["receipt"]).endswith("denied")
    assert not sql(f"SELECT 1 FROM admin_seats WHERE user_id='{user.uid}'")
    with TemporaryDirectory() as tmp:
        request = Path(tmp)/"request"
        request.write_bytes(data)
        args = ["apply", request]
        for uid, signature in [a, b]:
            path = Path(tmp)/uid
            path.write_bytes(signature)
            args.extend([uid, path])
        result = cli(*args)
        assert result.returncode == 0
        token = result.stdout.decode().split()[-1]
        assert len(token) == 32 and token.encode() not in result.stderr
        assert cli(*args).returncode != 0
        state = cli("status", plan["receipt"])
        assert state.stdout.strip().endswith(b" ok") and token.encode() not in state.stdout
    assert sql(f"SELECT transition FROM admin_audit WHERE receipt='{plan['receipt']}'") == ",".join(REVIEWERS)
    with TemporaryDirectory() as output, patch.dict(os.environ, READER_ADMIN_ALERT_DIR=output):
        final = Path(output)/(plan["receipt"]+".json")
        final.write_text("previously confirmed")
        with patch.object(admin, "query", side_effect=OSError):
            try:
                admin.apply(data, [a,b])
                raise AssertionError("missing database must not report success")
            except RuntimeError:
                assert final.read_text() == "previously confirmed"
                uncertain = final.with_suffix(".unconfirmed.json")
                assert json.loads(uncertain.read_text())["outcome"] == "unconfirmed"
    print("D2.5 two signers, roster, target, tampering, expiry, instance, replay and CLI status passed")
    return token


def no_successor(owner):
    reject(decision("revoke", owner))
    assert owner.do("status")["role"] == "super"


def complete(user, setup):
    user.secret, user.backup = setup["secret"], setup["backup"]
    user.do("accept", password=user.password, backup=user.backup, code=otp(user.secret, -1))


def changed_successor(owner, candidate):
    approved = decision("revoke", owner)
    alternate = User()
    appoint = decision("successor", alternate)
    first, second = race(appoint, appoint)
    alternate.bind((first or second)[1])
    _, token = decision("recover", candidate)()
    now = json.loads(admin.prepare("revoke", owner.uid))
    assert now["otherReadySupers"] == 1 and now["standby"] == alternate.uid
    reject(approved)
    assert owner.do("status")["role"] == "super"
    candidate.bind(token)
    decision("revoke", alternate)()
    print("D2.5 concurrent identical approvals and replacement with unchanged ready count passed")


def recovery(owner, candidate, invitee):
    candidate.act("grant", invitee, role="support", days="2")
    old = candidate.backup
    remote = Client()
    remote.login(candidate.email, candidate.password)
    remote.request("POST", "/admin/action", dict(action="enter", password=candidate.password, code=otp(candidate.secret, 1)))
    assert sql(f"SELECT COUNT(*) FROM admin_modes WHERE user_id='{candidate.uid}'") == "2"
    stale = decision("revoke", candidate)
    left, right = race(decision("recover", candidate), decision("recover", candidate))
    _, token = left or right
    reject(stale)
    for client in (candidate.client, remote):
        client.request("POST", "/admin/action", dict(action="status"), status=403)
        assert client.request("GET", "/me")["id"] == candidate.uid
    assert not invitee.client.request("GET", "/me/security")["management"]
    candidate.do("recover", 403, password=candidate.password, backup=old)
    candidate.do("enter", 403, password=candidate.password, code=otp(candidate.secret))
    no_successor(owner)
    sql(f"UPDATE admin_seats SET invite_until=UTC_TIMESTAMP()-INTERVAL 1 SECOND WHERE user_id='{candidate.uid}'")
    candidate.do("setup", 403, password=candidate.password, deployment=token)
    _, replacement = decision("recover", candidate)()
    candidate.do("setup", 403, password=candidate.password, deployment=token)
    candidate.bind(replacement)
    assert candidate.do("status")["role"] == "super"
    print("D2.5 recovery invalidated sessions, pending invitations, stale approvals and prior factors passed")


def run():
    configure()
    directory()
    assert sql("SELECT initialized FROM admin_policy") == "0"
    first, second, invitee = User(), User(), User()
    left, right = race(lambda: admin.bootstrap(first.uid), lambda: admin.bootstrap(second.uid))
    owner, candidate = (first, second) if left else (second, first)
    owner.bind((left or right)[1])
    reject(admin.bootstrap, candidate.uid)
    token = review_checks(candidate)
    no_successor(owner)
    setup = candidate.do("setup", password=candidate.password, deployment=token)
    repeated = candidate.do("setup", 403, password=candidate.password, deployment=token)
    assert repeated["code"] == "ADMIN_BINDING_STARTED" and "原页面" in repeated["error"]
    no_successor(owner)
    complete(candidate, setup)
    no_successor(owner)
    candidate.enter()
    retiring = admin.prepare("revoke", owner.uid)
    assert json.loads(retiring)["standby"] == candidate.uid
    reject(admin.apply, retiring, [sign(retiring, candidate.uid), sign(retiring, REVIEWERS[0])])
    # A new binding must invalidate the old review even if the same person returns.
    candidate.bind(recovery=candidate.backup)
    reject(admin.apply, retiring, signatures(retiring))
    old_revoke = decision("revoke", owner)
    sql(f"UPDATE admin_seats SET valid_until=UTC_TIMESTAMP()-INTERVAL 1 SECOND WHERE user_id='{candidate.uid}'")
    reject(old_revoke)
    no_successor(owner)
    sql(f"UPDATE admin_seats SET valid_until=NULL WHERE user_id='{candidate.uid}'")
    assert candidate.do("status")["role"] == "super"
    print("D2.5 concurrent bootstrap, pending, binding, bound-only and expired successor protection passed")
    changed_successor(owner, candidate)
    recovery(owner, candidate, invitee)
    left, right = race(decision("revoke", owner), decision("recover", candidate))
    if right:
        assert not left
        no_successor(owner)
        candidate.bind(right[1])
    else:
        owner.do("status", 403)
        owner.bind(decision("successor", owner)()[1])
    left, right = race(decision("revoke", owner), decision("revoke", candidate))
    live, removed = (candidate, owner) if left else (owner, candidate)
    assert sql("SELECT COUNT(*) FROM admin_seats WHERE authority='super'") == "1"
    removed.do("status", 403)
    no_successor(live)
    assert removed.client.request("GET", "/me")["id"] == removed.uid
    # A separately approved emergency can replace the sole holder's lost factors, not remove the seat.
    live.bind(decision("recover", live)()[1])
    no_successor(live)
    print("D2.5 competing revoke/recover, simultaneous revokes and sole administrator recovery passed")


if __name__ == "__main__":
    run()
