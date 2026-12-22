"""Two real Apache processes on loopback with disposable certificates and optional test JVM."""
from contextlib import contextmanager, ExitStack
from copy import deepcopy
from datetime import datetime, timezone
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import secrets
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import urlsplit

EDGE = Path(__file__).resolve().parents[1]/"edge"
sys.path.insert(0, str(EDGE))
import gateway
import tailnet

LOCAL = "127.0.0.1"
HTTPD = os.getenv("TEST_HTTPD", "/usr/sbin/httpd")
MODULES = os.getenv("TEST_HTTPD_MODULES", "/usr/libexec/apache2")
DEVICES = gateway.read_json(EDGE/"devices.example.json")


def loopback_server():
    # Only this test child substitutes loopback after the production checks, before exec.
    render = gateway.render

    def local(sites, role, root, certs, modules, enrolled):
        test = deepcopy(sites)
        test[role]["listen"] = LOCAL
        selected = min(enrolled, default=None)
        allow = {LOCAL if ip==selected else ip:s for ip,s in enrolled.items()}
        config = render(test,role,root,certs,modules,allow)
        assert [line.split()[1] for line in config.splitlines() if line.startswith("Listen ")] == [
            f"{LOCAL}:{urlsplit(sites[role]['origin']).port}"]
        return config

    gateway.render = local
    del sys.argv[1]
    gateway.main()


def certificates(root, sites):
    def openssl(*args):
        subprocess.run(["openssl",*args],cwd=root,check=True,stdout=subprocess.DEVNULL,
                       stderr=subprocess.PIPE,timeout=15)

    def issue(name, *options):
        openssl("req","-new","-newkey","rsa:2048","-nodes","-subj","/CN="+name.split("/")[-1],
                "-keyout",name+".key",*options)
        (root/(name+".key")).chmod(0o600)

    for role in gateway.TOKEN:
        (root/role).mkdir(mode=0o700)
        (root/(role+"-run")).mkdir(mode=0o700)
        host = urlsplit(sites[role]["origin"]).hostname
        issue(role+"/server","-x509","-days","1","-out",role+"/server.crt","-addext",
              f"subjectAltName=DNS:{host},DNS:wrong.example.invalid","-addext","basicConstraints=critical,CA:FALSE")
    issue("issuer","-x509","-days","1","-out","admin/device-ca.crt","-addext",
          "basicConstraints=critical,CA:TRUE,pathlen:0")
    issue("foreign","-x509","-days","1","-out","foreign.crt")
    (root/"extensions").write_text("basicConstraints=critical,CA:FALSE\nextendedKeyUsage=clientAuth\n")
    for name,serial in [("first",DEVICES[0]["serial"]),("second",DEVICES[1]["serial"]),("unknown","33")]:
        issue(name,"-out",name+".csr")
        openssl("x509","-req","-in",name+".csr","-CA","admin/device-ca.crt","-CAkey","issuer.key",
                "-set_serial","0x"+serial,"-days","1","-out",name+".crt","-extfile","extensions")
    # Use fixed dates rather than waiting for expiry or changing the system clock.
    (root/"index").touch()
    (root/"serial").write_text("44\n")
    (root/"ca.cnf").write_text("""[ca]
default_ca=test
[test]
database=index
serial=serial
new_certs_dir=.
certificate=admin/device-ca.crt
private_key=issuer.key
default_md=sha256
policy=names
[names]
commonName=supplied
""")
    issue("expired","-out","expired.csr")
    (root/"san").write_text("subjectAltName=DNS:"+urlsplit(sites["public"]["origin"]).hostname+"\n")
    openssl("ca","-batch","-notext","-config","ca.cnf","-in","expired.csr","-out","expired.crt",
            "-extfile","san","-startdate","200101000000Z","-enddate","200102000000Z")
    (root/"admin/devices.json").write_text(json.dumps(DEVICES))


def check_configuration(root, sites, env):
    def reject(function, *args):
        try:
            function(*args)
        except ValueError:
            return
        raise AssertionError("invalid configuration accepted")

    expired = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    expired.load_cert_chain(root/"expired.crt",root/"expired.key")
    try:
        gateway.check_identity(expired,root/"expired.crt",urlsplit(sites["public"]["origin"]).hostname)
    except ssl.SSLCertVerificationError as error:
        assert "expired" in error.verify_message.lower()
    else:
        raise AssertionError("expired server certificate accepted")
    gateway.policy(sites)
    public_only = gateway.policy(dict(sites,admin=None))
    reject(gateway.policy,dict(sites,java_port=True))
    reject(gateway.policy,dict(sites,public=dict(sites["public"],listen="0.0.0.0")))
    reject(gateway.policy,dict(sites,admin=dict(sites["admin"],origin="https://example.invalid")))
    bad_json = root/"ambiguous.json"
    bad_json.write_text('{"admin":null,"admin":{}}')
    reject(gateway.read_json,bad_json)
    for bad in ("0.0.0.0","::","127.0.0.1","8.8.8.8",sites["public"]["listen"]):
        reject(gateway.policy,dict(sites,admin=dict(sites["admin"],listen=bad)))
    for bad in ("http://admin.invalid","https://admin.invalid/path",sites["public"]["origin"],
                "https://admin.invalid:99999","https://admin.invalid\n"):
        reject(gateway.policy,dict(sites,admin=dict(sites["admin"],origin=bad)))
    for bad in ([],DEVICES*2,[dict(DEVICES[0],serial="00")],[dict(DEVICES[0],address="0.0.0.0")],
                [DEVICES[0],dict(DEVICES[1],serial="0"+DEVICES[0]["serial"])],
                [dict(DEVICES[0],address=sites["admin"]["listen"])], [dict(DEVICES[0],serial="*")]):
        reject(gateway.devices,bad,sites)
    (root/"sites.json").write_text(json.dumps(sites))
    for role in gateway.TOKEN:
        credentials = root/role
        runtime = root/(role+"-run")
        token = gateway.TOKEN[role]
        other = "public" if role=="admin" else "admin"
        settings = {k:env[k] for k in ("READER_MODE","READER_PORT",token,gateway.ORIGIN[role])}
        opts = [role,str(root/"sites.json"),str(credentials),str(runtime),"--httpd",HTTPD,"--modules",MODULES]
        registered = gateway.validate(sites,role,credentials,settings)
        config = gateway.render(sites,role,runtime,credentials,Path(MODULES),registered)
        listen = sites[role]["listen"]+":"+str(urlsplit(sites[role]["origin"]).port)
        assert [line for line in config.splitlines() if line.startswith("Listen ")]==["Listen "+listen+" https"]
        assert sites[other]["listen"] not in config and env[token] not in config
        assert ("SSLVerifyClient require" in config)==(role=="admin")
        if role=="public":
            assert config==gateway.render(public_only,role,runtime,credentials,Path(MODULES),{})
        command = [sys.executable,"-B",str(EDGE/"gateway.py"),"check",*opts]
        failed = subprocess.run(command,capture_output=True,env=settings|{"READER_ADMIN_KEY":env[token]},timeout=20)
        assert failed.returncode==2 and env[token].encode() not in failed.stdout+failed.stderr
        for bad in ({"READER_MODE":"test"},{token:""},{gateway.TOKEN[other]:env[gateway.TOKEN[other]]},
                    {gateway.ORIGIN[role]:sites[other]["origin"]},{"READER_PORT":"0"}):
            reject(gateway.validate,sites,role,credentials,settings|bad)
        try:
            wrong = dict(sites)
            wrong[role],wrong[other] = sites[other],sites[role]
            gateway.validate(wrong,role,credentials,settings|{gateway.ORIGIN[role]:sites[other]["origin"]})
        except ssl.SSLCertVerificationError:
            pass
        else:
            raise AssertionError("certificate for the other hostname accepted")
        key = credentials/"server.key"
        key.chmod(0o644)
        reject(gateway.validate,sites,role,credentials,settings)
        key.chmod(0o600)
        if role=="admin":
            reject(gateway.validate,dict(sites,admin=None),role,credentials,settings)
            ca = credentials/"device-ca.crt"
            original = ca.read_bytes()
            ca.write_bytes(original*2)
            reject(gateway.validate,sites,role,credentials,settings)
            ca.write_bytes(original)
        output = subprocess.run(command,capture_output=True,env=settings,timeout=20)
        assert output.returncode==0, output.stderr
        assert not list(runtime.glob("*.conf"))
    print("Configuration, TLS files, device registry, isolated credentials and httpd -t passed",flush=True)


class Site:
    def __init__(self, root, env, role):
        self.root = root
        self.role = role
        self.env = {k:env[k] for k in ("READER_MODE","READER_PORT",gateway.TOKEN[role],gateway.ORIGIN[role])}
        self.site = urlsplit(self.env[gateway.ORIGIN[role]])
        self.runtime = root/(role+"-run")

    @contextmanager
    def run(self):
        args = [sys.executable,"-B",str(Path(__file__).resolve()),"--loopback-server","serve",
                self.role,str(self.root/"sites.json"),str(self.root/self.role),str(self.runtime),
                "--httpd",HTTPD,"--modules",MODULES]
        proc = subprocess.Popen(args,env=self.env)
        try:
            for _ in range(100):
                assert proc.poll() is None, "Apache stopped during startup"
                try:
                    with socket.create_connection((LOCAL,self.site.port),timeout=.5):
                        break
                except ConnectionRefusedError:
                    time.sleep(.05)
            else:
                raise TimeoutError(self.role)
            config = (self.runtime/"gateway.conf").read_text()
            assert self.env[gateway.TOKEN[self.role]] not in config
            yield
        finally:
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=10)
            log = (self.runtime/"error.log").read_text() if (self.runtime/"error.log").exists() else ""
            assert self.env[gateway.TOKEN[self.role]] not in log

    def connection(self, device=None, sni=None):
        ctx = ssl.create_default_context(cafile=str(self.root/self.role/"server.crt"))
        if device:
            ctx.load_cert_chain(self.root/(device+".crt"),self.root/(device+".key"))
        conn = http.client.HTTPSConnection(self.site.hostname,self.site.port,context=ctx,timeout=6)
        with socket.create_connection((LOCAL,self.site.port),timeout=6) as raw:
            conn.sock = ctx.wrap_socket(raw,server_hostname=sni or self.site.hostname)
        assert conn.sock.version() in ("TLSv1.2","TLSv1.3")
        return conn

    def request(self, path="/", status=200, *, method="GET", device=None, headers=None, sni=None):
        conn = self.connection(device,sni)
        try:
            conn.request(method,path,headers=headers or {})
            response = conn.getresponse()
            data = response.read()
            assert response.status==status,(self.role,method,path,response.status,status)
            assert not response.getheader("X-Reader-Proxy-Token")
            return data
        finally:
            conn.close()


class Origin(BaseHTTPRequestHandler):
    def do_GET(self):
        self.server.calls.append((self.path,self.headers))
        self.send_response(200)
        self.send_header("X-Reader-Proxy-Token","must-be-removed")
        self.end_headers()

    do_POST = do_GET
    do_HEAD = do_GET
    do_PATCH = do_GET

    def log_message(self,*args):
        pass


def check_tailnet(root, sites, admin, public, cookie, calls):
    # Switch the private process only. Keep both Java and the public process alive.
    managed = deepcopy(sites)
    managed["admin"]["network"] = "tailscale"
    (root/"sites.json").write_text(json.dumps(managed))
    certs = root/"admin"
    approvals = gateway.read_json(EDGE/"tailnet.example.json")
    approvals["server"] = f"{managed['admin']['listen']}:{admin.site.port}"
    cutoff = int(time.time()) + 5
    for i, row in enumerate(approvals["devices"]):
        row["until"] = datetime.fromtimestamp(cutoff+i*300, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    roster = certs/"tailnet.json"
    policy_file = certs/"tailnet-policy.json"
    roster.write_text(json.dumps(approvals))
    policy, _ = tailnet.generate(managed,gateway.devices(DEVICES,managed),approvals)

    def refuses(config):
        try:
            gateway.validate(config,"admin",certs,admin.env)
        except gateway.Invalid:
            return
        raise AssertionError("missing or inconsistent approval check")

    refuses(managed)
    policy_file.write_text(json.dumps(dict(policy,acls=[{"action":"accept","src":["*"],"dst":["*:*"]}])))
    refuses(managed)
    policy_file.write_text(json.dumps(policy))
    refuses(sites)
    with admin.run():
        admin.request("/api/v1/admin/membership",device="first",headers=cookie)
        before = len(calls) if calls is not None else None
        time.sleep(max(0, cutoff + .2 - time.time()))
        admin.request("/api/v1/admin/membership",403,device="first",headers=cookie)
        if calls is not None:
            assert len(calls)==before
        public.request()
    refuses(managed)
    policy_file.unlink()
    roster.unlink()
    (root/"sites.json").write_text(json.dumps(sites))
    print("Tailscale profile, stale policy, request-time approval expiry and restart guard passed",flush=True)


def exercise(env, staff, reader, root, calls=None):
    sites = gateway.read_json(EDGE/"sites.example.json")
    sites["java_port"] = int(env["READER_PORT"])
    for role in gateway.ORIGIN:
        sites[role]["origin"] = env[gateway.ORIGIN[role]]
    certificates(root,sites)
    check_configuration(root,sites,env)
    public,admin = Site(root,env,"public"),Site(root,env,"admin")
    with public.run():
        forged = {"Forwarded":"for=192.0.2.2","X-Forwarded-For":DEVICES[1]["address"],
                  "X-Real-IP":"192.0.2.3","X-Forwarded-Proto":"http","X-Forwarded-Host":"other.invalid",
                  "X-Reader-Entry":"admin","X-Reader-Proxy-Token":"untrusted"}
        assert b"/console/" not in public.request(headers=forged)
        assert b"/admin/action" not in public.request("/assets/home.js?build=1")
        cookie = {}
        with admin.run():
            page = admin.request(device="first",headers=forged)
            before = len(calls) if calls is not None else None
            for site,device,other in ((public,None,admin),(admin,"first",public)):
                site.request(status=403,device=device,headers={"Host":other.site.netloc})
                site.request(status=403,device=device,sni="wrong.example.invalid")
                site.request("/api/internal/reader-tools",403,method="POST",device=device)
                plain = http.client.HTTPConnection(LOCAL,site.site.port,timeout=5)
                try:
                    plain.request("GET","/",headers={"Host":site.site.netloc})
                    result = plain.getresponse()
                    assert result.status==400 and not result.getheader("Location")
                except (http.client.RemoteDisconnected,ConnectionResetError):
                    pass  # Some TLS stacks drop plaintext without an HTTP reply.
                finally:
                    plain.close()
            for device in (None,"foreign","expired"):
                try:
                    admin.request(device=device)
                except ssl.SSLCertVerificationError:
                    raise
                except (ssl.SSLError,http.client.RemoteDisconnected,ConnectionResetError):
                    continue
                raise AssertionError("missing or untrusted certificate accepted")
            for device in ("unknown","second"):
                admin.request(status=403,device=device,headers=forged)
            for path,method in (("/console/console.js","GET"),("/console/console.css","GET"),
                                ("/api/v1/admin/membership","GET"),("/api/v1/admin/action","POST"),
                                ("/private-ui/index.html","GET"),("/unknown","GET")):
                public.request(path,403,method=method)
            for path,method in (("/assets/home.js","GET"),("/api/v1/me","GET"),("/api/v1/auth/register","POST"),
                                ("/console/console.js.map","GET"),("/console/console.js","HEAD"),
                                ("/?x=1","GET"),("/api/v1/admin/action","GET"),("/api/v1/admin/other","POST")):
                admin.request(path,403,method=method,device="first")
            if calls is not None:
                assert before==len(calls)==3, "denied request reached Java"
                for (_,headers),site in zip(calls,[public,public,admin]):
                    assert headers.get_all("Host")==[site.site.netloc]
                    assert headers.get_all("X-Reader-Proxy-Token")==[env[gateway.TOKEN[site.role]]]
                    assert headers.get_all("X-Forwarded-For")==[LOCAL]
                    assert headers.get_all("X-Forwarded-Proto")==["https"]
                    for name in ("Forwarded","X-Real-IP","X-Forwarded-Host","X-Reader-Entry"):
                        assert name not in headers
                for path,method in (("/console/console.js","GET"),("/console/console.css","GET"),
                                    ("/api/v1/admin/membership","GET"),("/api/v1/admin/action","POST"),
                                    ("/api/v1/auth/csrf","GET"),("/api/v1/auth/session","GET"),
                                    ("/api/v1/auth/login","POST"),("/api/v1/auth/logout","POST")):
                    admin.request(path,method=method,device="first")
                for path,method in (("/library.html","GET"),("/read/x","GET"),("/reader.css","HEAD"),
                                    ("/api/v1/documents/id?version=2","PATCH"),("/api/v1/auth/reset","POST")):
                    public.request(path,method=method)
            else:
                from entry_boundary import Browser, command, SEAT, otp
                assert b"/console/console.js" in page
                assert b"/admin/action" in admin.request("/console/console.js",device="first")
                assert b".desk-tabs" in admin.request("/console/console.css",device="first")
                admin.request("/api/v1/auth/csrf",403,device="first",headers={"Origin":public.site.geturl()})
                admin.request("/api/v1/auth/csrf",403,device="first",headers={"X-Forwarded-Other":"x"})
                connection = lambda: admin.connection("first")
                reader_session = Browser(env,False,reader,connect=public.connection)
                Browser(env,True,reader,denied=401,connect=connection)
                operator = Browser(env,True,staff,connect=connection)
                assert not operator.request(SEAT)["inMode"]
                command(operator,"enter",password=staff.password,code=otp(staff.secret))
                assert operator.request(SEAT)["inMode"]
                operator.request(SEAT,status=403,cookie=reader_session.cookie,code="ENTRY_SESSION")
                cookie["Cookie"] = operator.cookie
                print("Real JVM reader and admin login, MFA, origin, header and session checks passed",flush=True)
        public.request()
        with socket.socket() as probe:
            assert probe.connect_ex((LOCAL,admin.site.port))!=0
        check_tailnet(root,sites,admin,public,cookie,calls)
        (root/"admin/devices.json").write_text(json.dumps([dict(DEVICES[0],serial=DEVICES[1]["serial"])]))
        with admin.run():
            before = len(calls) if calls is not None else None
            admin.request("/api/v1/admin/membership",403,device="first",headers=cookie)
            if calls is not None:
                assert len(calls)==before
            admin.request(device="second")
            if staff:
                reader_session.request("/auth/session",status=204)
            public.request()
    print("TLS, host and route boundaries, device pairing, withdrawal and public continuity passed")


def main():
    if not __debug__:
        raise RuntimeError("tests require assertions")
    with tempfile.TemporaryDirectory() as work:
        root = Path(work).resolve()
        with ExitStack() as stack:
            ports = []
            for _ in range(2):
                sock = stack.enter_context(socket.socket())
                sock.bind((LOCAL,0))
                ports.append(sock.getsockname()[1])
        if sys.argv[1:]==["--platform"]:
            import entry_boundary
            entry_boundary.main(root,exercise,ports=ports)
            return
        assert len(sys.argv)==1
        with ThreadingHTTPServer((LOCAL,0),Origin) as server:
            server.calls = []
            env = dict(READER_MODE="production",READER_PORT=str(server.server_port),
                       READER_PUBLIC_URL=f"https://example.invalid:{ports[0]}",
                       READER_ADMIN_URL=f"https://admin.example.invalid:{ports[1]}",
                       READER_PROXY_TOKEN=secrets.token_hex(32),READER_ADMIN_PROXY_TOKEN=secrets.token_hex(32))
            thread = threading.Thread(target=server.serve_forever)
            thread.start()
            try:
                exercise(env,None,None,root,server.calls)
            finally:
                server.shutdown()
                thread.join()


if __name__=="__main__":
    if sys.argv[1:2]==["--loopback-server"]:
        loopback_server()
    else:
        main()
