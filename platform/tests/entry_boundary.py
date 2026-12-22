"""Start successive local JVMs on an unused port and an empty, disposable hmrstage* DB."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import http.client
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import tempfile
import time
from unittest.mock import patch
from urllib.parse import urlencode, urlsplit

from account_security import configure, sql
from integration import sample_password
from management import User, operate, otp
from data_safety import wait_for


@contextmanager
def server(jar, env, root):
    port = int(env["READER_PORT"])
    with socket.socket() as probe:
        assert probe.connect_ex(("127.0.0.1",port)) != 0, "Port already in use"
    proc = subprocess.Popen(["java","-jar",str(jar)], env=env, cwd=root,
                            stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT)
    try:
        for _ in range(200):
            assert proc.poll() is None, "Test JVM failed to start"
            try:
                with socket.create_connection(("127.0.0.1",port), timeout=1):
                    break
            except ConnectionRefusedError:
                time.sleep(.15)
        else:
            raise TimeoutError("Test JVM startup")
        yield
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=20)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()


class Browser:
    def __init__(self, env, private, user, *, denied=None, remember="false", connect=None):
        self.connect = connect
        self.port = int(env["READER_PORT"])
        self.origin = env["READER_ADMIN_URL" if private else "READER_PUBLIC_URL"]
        self.proxy = env["READER_ADMIN_PROXY_TOKEN" if private else "READER_PROXY_TOKEN"]
        self.private = private
        self.cookie = None
        self.csrf = self.request("/auth/csrf")
        initial = self.cookie
        body = urlencode(dict(email=user.email,password=user.password,remember=remember,agreement="v1"))
        if denied:
            self.failure = self.request("/auth/login",body,denied)
            self.csrf = self.request("/auth/csrf")
            assert "accountId" not in self.csrf
            return
        self.request("/auth/login",body)
        assert self.cookie != initial
        if private:
            assert "Max-Age=" not in self.last_cookie and "Expires=" not in self.last_cookie
        elif remember=="true":
            assert "Max-Age=1209600" in self.last_cookie
        self.csrf = self.request("/auth/csrf")
        assert self.csrf["accountId"] == user.uid

    def request(self, path, body=None, status=200, *, cookie=None, code=None):
        headers = {"Host":urlsplit(self.origin).netloc, "Origin":self.origin,
                   "X-Forwarded-Proto":"https","X-Forwarded-For":"192.0.2.55",
                   "X-Reader-Proxy-Token":self.proxy, "Sec-Fetch-Site":"same-origin"}
        if cookie or self.cookie:
            headers["Cookie"] = cookie or self.cookie
        if hasattr(self,"csrf") and self.csrf.get("accountId"):
            headers["X-Reader-Account"] = self.csrf["accountId"]
        if body is not None:
            headers[self.csrf["headerName"]] = self.csrf["token"]
            if isinstance(body,dict):
                headers["Content-Type"] = "application/json"
                body = json.dumps(body)
            else:
                headers["Content-Type"] = "application/x-www-form-urlencoded"
        if self.connect:
            for name in ("X-Forwarded-Proto","X-Forwarded-For","X-Reader-Proxy-Token"):
                del headers[name]
            conn = self.connect()
        else:
            conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=12)
        try:
            conn.request("GET" if body is None else "POST", "/api/v1"+path, body, headers)
            response = conn.getresponse()
            data = response.read()
            assert response.status == status, (path,status,response.status)
            assert "no-store" in response.getheader("Cache-Control")
            value = response.getheader("Set-Cookie")
            if value:
                assert not cookie and "Secure" in value and "HttpOnly" in value and "Domain=" not in value
                self.last_cookie = value
                if self.private:
                    assert value.startswith("__Host-HMR_ADMIN_SESSION=") and "SameSite=Strict" in value
                else:
                    assert value.startswith("HMR_SESSION=") and "SameSite=Lax" in value
                assert "Path=/" in value
                self.cookie = value.split(";")[0]
            result = json.loads(data) if data else None
            if code:
                assert result["code"] == code, (path,code)
            return result
        finally:
            conn.close()


ACTION = "/admin/action"
SEAT = "/admin/membership"


def command(browser, name, status=200, **fields):
    return browser.request(ACTION,dict(action=name,reason="risk",**fields),status)


def personnel(master, user, action):
    stamp = command(master,"lookup",query=user.number)["stamp"]
    options = dict(role="support",days="2") if action=="grant" else {}
    command(master,action,query=user.number,stamp=stamp,**options)


def bind(env, master, user):
    personnel(master,user,"grant")
    assert sql(f"SELECT COUNT(*) FROM account_events WHERE user_id='{user.uid}' AND detail LIKE '%私网管理入口%'")=="1"
    b = Browser(env,True,user)
    assert b.request(SEAT)["stage"]=="offer"
    command(b,"lookup",403,query=master.csrf["accountId"])
    sql(f"UPDATE admin_logins SET pending_until=UTC_TIMESTAMP(6)+INTERVAL 1 MINUTE WHERE user_id='{user.uid}'")
    setup = command(b,"setup",password=user.password)
    assert sql(f"SELECT l.pending_until=a.setup_until FROM admin_logins l JOIN admin_seats a "
               f"ON a.user_id=l.user_id WHERE a.user_id='{user.uid}'")=="1"
    user.secret = setup["secret"]
    user.backup = setup["backup"]
    command(b,"accept",password=user.password,backup=setup["backup"],code=otp(user.secret,-1))
    command(b,"enter",403,password=user.password,code="wrong")
    assert not b.request(SEAT)["inMode"]
    command(b,"enter",password=user.password,code=otp(user.secret))
    assert b.request(SEAT)["inMode"]
    return b


def queue_until_expired(browser, user, target):
    # Block the real policy lock after the HTTP gate, then move the login past its hard limit.
    with ThreadPoolExecutor(1) as pool, subprocess.Popen(configure()+["--unbuffered"],
            stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True,
            env=dict(os.environ,MYSQL_PWD=os.environ["READER_DB_PASSWORD"])) as lock:
        lock.stdin.write("START TRANSACTION; SELECT singleton FROM admin_policy FOR UPDATE;\n")
        lock.stdin.flush()
        assert lock.stdout.readline().strip()=="1"
        try:
            future = pool.submit(command,browser,"lookup",401,query=target.number)
            wait_for(lambda: sql("SELECT COUNT(*) FROM information_schema.processlist WHERE id<>CONNECTION_ID() "
                                 "AND db=DATABASE() AND info LIKE '%FROM admin_policy%FOR UPDATE%'")=="1",5)
            assert not future.done()
            sql(f"UPDATE admin_logins SET opened=UTC_TIMESTAMP(6)-INTERVAL 2 HOUR WHERE user_id='{user.uid}'")
        finally:
            lock.stdin.close()
            lock.wait(timeout=3)
        future.result()
    assert sql(f"SELECT COUNT(*) FROM admin_audit WHERE actor='{user.uid}' AND action_name='lookup' AND outcome='ok'")=="0"


def private_lifetime(env, master, people, reader):
    idle,hard,departing,pending = people
    personnel(master,pending,"grant")
    first = Browser(env,True,pending)
    sql(f"UPDATE admin_logins SET pending_until=UTC_TIMESTAMP(6) WHERE user_id='{pending.uid}'")
    first.request("/auth/session",status=401)
    first.request(SEAT,status=401)
    sql(f"UPDATE admin_seats SET invite_until=UTC_TIMESTAMP(6) WHERE user_id='{pending.uid}'")
    Browser(env,True,pending,denied=401)
    active = bind(env,master,idle)
    sql(f"UPDATE admin_modes SET touched=UTC_TIMESTAMP(6)-INTERVAL 14 MINUTE WHERE user_id='{idle.uid}'")
    old = sql(f"SELECT touched FROM admin_modes WHERE user_id='{idle.uid}'")
    active.request("/auth/session",status=204)
    active.request("/auth/csrf")
    active.request(SEAT)
    assert 0 < command(active,"status")["remainingSeconds"]<=60
    assert sql(f"SELECT touched FROM admin_modes WHERE user_id='{idle.uid}'")==old
    command(active,"lookup",query=reader.number)
    assert command(active,"status")["remainingSeconds"]>800
    sql(f"UPDATE admin_modes SET touched=UTC_TIMESTAMP(6)-INTERVAL 15 MINUTE WHERE user_id='{idle.uid}'")
    active.request("/auth/session",status=401)
    command(active,"enter",401,password=idle.password,code=otp(idle.secret,1))
    active = bind(env,master,hard)
    sql(f"UPDATE admin_logins SET opened=UTC_TIMESTAMP(6)-INTERVAL 119 MINUTE WHERE user_id='{hard.uid}'")
    assert 0 < command(active,"status")["remainingSeconds"]<=60
    # A recovery at the hard limit must not consume the backup or replace the old factor.
    assert command(active,"recover",403,password=hard.password,backup=hard.backup)["code"]=="ADMIN_REAUTH_REQUIRED"
    assert active.request(SEAT)["inMode"]
    queue_until_expired(active,hard,reader)
    active.request("/auth/session",status=401)
    renewed = Browser(env,True,hard)
    command(renewed,"recover",password=hard.password,backup=hard.backup)
    assert renewed.request(SEAT)["stage"]=="recover"
    active = bind(env,master,departing)
    public = Browser(env,False,departing)
    waiting = Browser(env,True,departing)
    def private_devices():
        return [d for d in public.request("/me/devices") if d["name"].startswith("管理入口")]
    assert len(private_devices())==2
    command(active,"leaveAll")
    assert not private_devices()
    waiting.request("/auth/session",status=401)
    active.request("/auth/session",status=401)
    public.request("/auth/session",status=204)
    old_login = Browser(env,True,departing)
    personnel(master,departing,"revoke")
    personnel(master,departing,"grant")
    old_login.request("/auth/session",status=401)
    old_login.request(SEAT,status=401)
    assert Browser(env,True,departing).request(SEAT)["stage"]=="offer"
    public.request("/auth/session",status=204)
    print("Private invitation, MFA, idle/absolute deadlines, queued command, all-device exit and seat replacement passed")


def check(env, staff, reader, legacy_cookie, people):
    public = Browser(env,False,staff,remember="true")
    private = Browser(env,True,staff,remember="true")
    rejected = Browser(env,True,reader,denied=401)
    wrong = urlencode(dict(email=reader.email,password=sample_password()))
    for _ in range(4):
        assert rejected.request("/auth/login",wrong,401)==rejected.failure
    rejected.request("/auth/login",wrong,429)
    assert sql(f"SELECT COUNT(*) FROM SPRING_SESSION WHERE PRINCIPAL_NAME='{staff.uid}' "
               "AND MAX_INACTIVE_INTERVAL=900")=="1"
    # A successful reader login cannot clear a private login limit.
    action, seat = "/admin/action", "/admin/membership"
    assert not Browser(env,False,reader).request("/me/security")["passwordRequiresCode"]
    rejected.request("/auth/login",wrong,429)
    assert public.request("/me",cookie=legacy_cookie)["id"]==staff.uid
    private.request(seat,status=403,cookie=legacy_cookie,code="ENTRY_SESSION")
    assert private.request(seat)["role"]=="super"
    original = private.csrf
    try:
        private.csrf = public.csrf
        private.request(action,dict(action="enter"),403,code="CSRF")
    finally:
        private.csrf = original
    private.request(action,dict(action="status"),403,code="ADMIN_SESSION_EXPIRED")
    private.request(action,dict(action="enter",password=staff.password,code=otp(staff.secret)))
    assert private.request(action,dict(action="status"))["requestScope"]
    assert private.request(seat)["inMode"]
    private_lifetime(env,private,people,reader)
    assert public.request("/me")["id"]==staff.uid
    history = public.request("/me/security")
    assert history["passwordRequiresCode"]
    assert history["management"]=={} and "events" in history and "usage" in history
    before = sql("SELECT COUNT(*) FROM admin_audit")
    public.request(seat,status=403,code="ENTRY_FORBIDDEN")
    public.request(action,dict(action="leaveAll"),403,code="ENTRY_FORBIDDEN")
    private.request("/me/security",status=403,code="ENTRY_FORBIDDEN")
    private.request("/documents",status=403,code="ENTRY_FORBIDDEN")
    for a,b in ((public,private),(private,public)):
        a.request("/auth/session",status=401,cookie=b.cookie)
        a.request("/auth/csrf",status=403,cookie=b.cookie,code="ENTRY_SESSION")
        a.request("/auth/logout",{},403,cookie=b.cookie,code="ENTRY_SESSION")
        renamed = a.cookie.split("=")[0]+"="+b.cookie.split("=",1)[1]
        a.request("/auth/session",status=401,cookie=renamed)
        a.request("/auth/csrf",status=403,cookie=renamed,code="ENTRY_SESSION")
        for extra in (a.cookie,b.cookie):
            a.request("/auth/csrf",status=403,cookie=a.cookie+"; "+extra,code="ENTRY_SESSION")
        a.request("/auth/session",status=204)
    private.request(action,dict(action="leaveAll"),403,cookie=public.cookie,code="ENTRY_SESSION")
    assert sql("SELECT COUNT(*) FROM admin_audit")==before
    assert private.request(seat)["inMode"]
    private.request(action,dict(action="leave"))
    private.request("/auth/session",status=401)
    separate = Browser(env,True,staff)
    separate.request("/auth/logout",{})
    separate.request("/auth/session",status=401)
    public.request("/auth/session",status=204)
    other = Browser(env,True,staff)
    change = dict(password=staff.password,next=sample_password())
    public.request("/me/password",change,403)
    other.request("/auth/session",status=204)
    public.request("/me/password",dict(change,code=otp(staff.secret,1)))
    other.request("/auth/session",status=401)
    public.request("/auth/session",status=204)
    private.request("/auth/csrf",status=403,cookie=public.cookie,code="ENTRY_SESSION")
    print("Entry separation, legacy session, login limits, CSRF, MFA, audit, independent logout and password change passed")
    return public


def main(root, browser=None, *, ports=None):
    configure()
    assert sql("SHOW TABLES")=="", "Use a fresh disposable database"
    jar = Path(os.getenv("READER_TEST_JAR",Path(__file__).resolve().parents[1]/"target/reader-platform-0.1.0.jar")).resolve()
    key = lambda: secrets.token_hex(32)
    env = {k:os.environ[k] for k in ("HOME","PATH","TMPDIR","JAVA_HOME","LANG","READER_DB_URL",
                                     "READER_DB_PASSWORD","READER_TEST_URL") if k in os.environ}
    for name in ("storage","deletion_ledger","admin_alert_dir"):
        (root/name).mkdir(mode=0o700)
        env["READER_"+name.upper()] = str(root/name)
    env.update(READER_PORT=str(urlsplit(env["READER_TEST_URL"]).port), READER_DB_USER="reader",
               READER_SECURITY_KEY=key(), READER_ADMIN_KEY=key(), READER_AGENT_TOKEN=key(), READER_CALLBACK_TOKEN=key(),
               READER_AGENT_URL="http://127.0.0.1:1", READER_AI_DAILY="0", READER_AI_TRACE="false",
               READER_ADMIN_ENABLED="true", READER_ADMIN_WRITES="true", READER_APPEAL_CONTACT="test@example.invalid")
    local = dict(env,READER_MODE="test",READER_PUBLIC_URL=env["READER_TEST_URL"],READER_MAIL_DIR=str(root/"mail"))
    previous = Path(os.getenv("READER_TEST_PREVIOUS_JAR",jar)).resolve()
    with patch.dict(os.environ,local,clear=True), server(previous,local,root):
        if previous!=jar:
            assert not sql("SHOW TABLES LIKE 'admin_logins'")
        staff,reader = User(),User()
        people = [] if browser else [User() for _ in range(4)]
        setup = staff.do("setup",password=staff.password,deployment=operate("bootstrap",staff.uid)[1])
        staff.secret = setup["secret"]
        staff.do("accept",password=staff.password,backup=setup["backup"],code=otp(staff.secret,-1))
        jar_cookies = next(h.cookiejar for h in staff.client.opener.handlers if hasattr(h,"cookiejar"))
        legacy_cookie = next(c.name+"="+c.value for c in jar_cookies if c.name=="HMR_SESSION")
        assert staff.client.request("GET","/me/security")["management"]["role"]=="super"
    env.update(READER_MODE="production", READER_PUBLIC_URL="https://example.invalid",
               READER_ADMIN_URL="https://admin.example.invalid:9443", READER_SECURE_COOKIE="true",
               READER_PROXY_TOKEN=key(), READER_ADMIN_PROXY_TOKEN=key(), READER_ADMIN_WRITES="true",
               READER_SMTP_HOST="127.0.0.1",READER_SMTP_PORT="1",READER_SMTP_USER="test",
               READER_SMTP_PASSWORD=key(),READER_SMTP_FROM="test@example.invalid")
    if ports:
        env.update(READER_PUBLIC_URL=f"https://example.invalid:{ports[0]}",
                   READER_ADMIN_URL=f"https://admin.example.invalid:{ports[1]}")
    with server(jar,env,root):
        assert sql("SHOW TABLES LIKE 'admin_logins'")=="admin_logins"
        if browser:
            browser(env,staff,reader,root)
            return
        public = check(env,staff,reader,legacy_cookie,people)
        # Changing the issuer's password also cancels outstanding invitations, not accepted seats.
        Browser(env,True,people[2],denied=401)
        previous_login = Browser(env,True,people[0])
        previous_login.request("/auth/session",status=204)
    with server(jar,dict(env,READER_ADMIN_ENABLED="false",READER_ADMIN_WRITES="false"),root):
        wait_for(lambda: sql("SELECT COUNT(*) FROM admin_logins")=="0")
        public.request("/auth/session",status=204)
    with server(jar,dict(env,READER_ADMIN_WRITES="false"),root):
        previous_login.request("/auth/session",status=401)
        public.request("/auth/session",status=204)
        print("Private login invalidation survived disable and re-enable, reader remained signed in")


if __name__=="__main__":
    with tempfile.TemporaryDirectory() as work:
        main(Path(work).resolve())
