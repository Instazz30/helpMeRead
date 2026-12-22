"""B lifecycle. Only run on an isolated loopback platform and disposable hmrstage* MySQL."""
import hashlib
import hmac
import os
import time
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urlencode
from uuid import uuid4
from account_security import sql, configure
from integration import sample_password, Client
from test_mail import invite, messages, receive

def new_email():
    return str(uuid4())+"@example.invalid"

def elapse(email):
    # Advance this sample's cooldown only. Never change the system clock or production limits.
    key=bytes.fromhex(os.environ["READER_SECURITY_KEY"])
    bucket=hmac.new(key,("limit\ncooldown:"+email).encode(),hashlib.sha256).hexdigest()
    sql(f"UPDATE security_limits SET until_at=UTC_TIMESTAMP()-INTERVAL 1 SECOND WHERE bucket='{bucket}'")

def login(email,password):
    client=Client()
    client.login(email,password)
    return client

def failed_login(email,password,status=401):
    return Client().request("POST","/auth/login",urlencode(dict(email=email,password=password,agreement="v1")).encode(),
                            content_type="application/x-www-form-urlencoded",status=status)

def race(path,data,ok):
    def submit(_):
        result=Client().request("POST",path,data,status=(ok,400))
        return result.get("ok",False)
    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(submit,range(2)))==[False,True]

def until(test):
    for _ in range(80):
        if test(): return
        time.sleep(.2)
    raise AssertionError("background work did not finish")

def legacy_account():
    old, corrected = new_email(), new_email()
    password = sample_password()
    guest = Client()
    guest.register(dict(email=old,password=password,displayName="历史账户"))
    user = login(old,password)
    original = user.request("GET","/me")
    uid = original["id"]
    doc = user.upload("history.md",b"# History")["id"]
    sql(f"UPDATE users SET email_verified_at=NULL,security_version=security_version+1 WHERE id='{uid}'")
    user.request("GET","/me",status=401)
    elapse(old)
    assert guest.request("POST","/auth/forgot",dict(email=old)) == {"ok": True}
    assert sql(f"SELECT COUNT(*) FROM account_mail WHERE user_id='{uid}' AND kind='reset'") == "0"
    user = login(old,password)
    assert not user.request("GET","/me")["emailVerified"]
    user.upload("blocked.md", b"# Blocked",status=403)
    user.request("POST",f"/documents/{doc}/reader/ask",{},status=403)
    user.request("POST","/me/email/code",dict(email=corrected,password="wrong"),status=403)
    challenge = user.request("POST","/me/email/code",dict(email=corrected,password=password))
    code = receive(corrected,"verify")
    user.request("POST","/me/email/confirm",dict(**challenge,password=password,code=code))
    user.request("GET","/me",status=401)
    failed_login(old,password)
    owner = login(corrected,password)
    me = owner.request("GET","/me")
    assert me["emailVerified"] and me["id"]==uid and me["readerId"]==original["readerId"]
    assert owner.request("GET",f"/documents/{doc}/file",raw=True) == b"# History"
    elapse(corrected)
    guest.request("POST","/auth/forgot",dict(email=corrected))
    assert receive(corrected,"reset")
    print("B2 unverified mailbox cannot recover, correction retained identity and restored recovery")

def run():
    configure()
    c=Client()
    email=new_email()
    password=sample_password()
    old=invite(email)
    invite(email,"revoke")
    c.request("POST","/auth/code",dict(token=old),status=400)
    old=invite(email)
    sql(f"UPDATE account_mail SET expires_at=UTC_TIMESTAMP()-INTERVAL 1 SECOND WHERE id='{old[:36]}'")
    c.request("POST","/auth/code",dict(token=old),status=400)
    token=invite(email)
    assert "***" in c.request("POST","/auth/invite",dict(token=token))["email"]
    before=c.request("POST","/auth/code",dict(token=token))
    otp=receive(email,"join")
    c.request("POST","/auth/code",dict(token=token),status=429)
    for _ in range(5):
        c.request("POST","/auth/prove",dict(token=token,**before,code=str((int(otp)+1)%1000000).zfill(6)),status=400)
    c.request("POST","/auth/prove",dict(token=token,**before,code=otp),status=400)
    def prove():
        elapse(email)
        previous={n for n,_ in messages(email,"join")}
        challenge=c.request("POST","/auth/code",dict(token=token))
        otp=receive(email,"join",previous)
        return c.request("POST","/auth/prove",dict(token=token,**challenge,code=otp))
    first=prove()
    proof=prove()
    data=dict(displayName="测试",token=token,password=password)
    c.request("POST","/auth/register",dict(**data,**first),status=400)
    data.update(proof)
    for weak in ("short","123456789012345","password123456789"):
        c.request("POST","/auth/register",{**data,"password":weak},status=400)
    race("/auth/register",data,201)
    c.request("POST","/auth/register",data,status=400)
    assert sql(f"SELECT COUNT(*) FROM users u JOIN libraries l ON u.id=l.owner_id WHERE u.email='{email}'")=="1"
    elapse(email)
    c.register(dict(displayName="重复申请",email=email.upper(),password=password),status=409)
    print("B1 revoked, expired, retry limit, resend invalidation, password policy and concurrent register passed")
    a,b=login(email,password),login(email,password)
    me=a.request("GET","/me")
    assert me["emailVerified"]
    uid=me["id"]
    assert len(a.request("GET","/me/devices"))==2
    assert a.request("GET","/me/security")["events"]
    def forgot():
        elapse(email)
        prev={n for n,_ in messages(email,"reset")}
        assert c.request("POST","/auth/forgot",dict(email=email))=={"ok":True}
        return receive(email,"reset",prev)
    assert c.request("POST","/auth/forgot",dict(email=new_email()))=={"ok":True}
    token=forgot()
    new=sample_password()
    a.request("POST","/me/password",dict(password="wrong",next=new),status=403)
    a.request("POST","/me/password",dict(password=password,next=new))
    assert a.request("GET","/me")["id"]==uid
    assert a.request("POST","/folders",dict(name="stale"),status=403)["code"]=="CSRF"
    a.csrf=a.request("GET","/auth/csrf")
    b.request("GET","/me",status=401)
    failed_login(email,password)
    c.request("POST","/auth/reset",dict(token=token,password=password),status=400)
    print("B3 password change retained current login and revoked other sessions and reset links")
    # Use a separate account for reset tests to respect the hourly email quota.
    email=new_email()
    c.register(dict(email=email,password=password,displayName="重置测试"))
    b=login(email,password)
    token=forgot()
    sql(f"UPDATE account_mail SET expires_at=UTC_TIMESTAMP()-INTERVAL 1 SECOND WHERE id='{token[:36]}'")
    c.request("POST","/auth/reset",dict(token=token,password=new),status=400)
    token=forgot()
    for invalid in ("short", sample_password()+"x", "Letters3!", "abcde123你好"):
        c.request("POST","/auth/reset",dict(token=token,password=invalid),status=400)
    c.request("POST","/auth/invite",dict(token=token),status=400)
    race("/auth/reset",dict(token=token,password=new),200)
    b.request("GET","/me",status=401)
    failed_login(email,password)
    b=login(email,new)
    token=forgot()
    uid=b.request("GET","/me")["id"]
    sql(f"UPDATE users SET account_state='frozen' WHERE id='{uid}'")
    c.request("POST","/auth/reset",dict(token=token,password=password),status=400)
    failed_login(email,new)
    sql(f"UPDATE users SET account_state='active' WHERE id='{uid}'")
    c.request("POST","/auth/reset",dict(token=token,password=password),status=400)
    print("B3 expiry, concurrent reset, purpose boundaries and frozen account passed")
    b=login(email,new)
    doc=b.upload("delete.md",b"# Cleanup")
    other=a.upload("keep.md",b"# Cleanup")
    receipt=b.request("DELETE","/me",dict(password=new))
    assert receipt["dueAt"]
    assert failed_login(email,new,409)["code"]=="DELETING"
    b.request("GET","/me",status=401)
    sql(f"UPDATE users SET account_state='frozen' WHERE id='{uid}'")
    sql(f"UPDATE users SET account_state='active' WHERE id='{uid}'")
    assert failed_login(email,new,409)["code"]=="DELETING"
    c.request("POST","/auth/cancel-deletion",dict(email=email,password=new))
    assert sql(f"SELECT COUNT(*) FROM account_deletions WHERE user_id='{uid}'")=="0"
    b=login(email,new)
    assert b.request("GET","/documents/"+doc["id"]+"/file",raw=True)==b"# Cleanup"
    assert b.request("DELETE","/me",dict(password=new))["receipt"]!=receipt["receipt"]
    sql(f"UPDATE account_deletions SET due_at=UTC_TIMESTAMP()-INTERVAL 1 SECOND WHERE user_id='{uid}'")
    until(lambda: sql(f"SELECT COUNT(*) FROM users WHERE id='{uid}'")=="0")
    assert a.request("GET","/documents/"+other["id"]+"/file",raw=True)==b"# Cleanup"
    elapse(email)
    c.register(dict(email=email,password=new,displayName="新读者"))
    fresh=login(email,new)
    assert fresh.request("GET","/me")["id"]!=uid and not fresh.request("GET","/documents")
    print("B4 pause, explicit cancellation, cleanup, neighbor isolation and address reuse passed")
    invalid=new_email()
    for _ in range(5): failed_login(invalid,password)
    failed_login(invalid,password,429)
    print("Persistent login throttling passed")
    legacy_account()

if __name__=="__main__":
    run()
