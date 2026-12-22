"""Linux only. Supervise the private listener and renew its Tailscale server certificate."""
from datetime import datetime, timedelta, timezone
import fcntl
import grp
import json
import os
from pathlib import Path
import shutil
import ssl
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit

from cryptography import x509

import gateway
from gateway import require, Invalid

SAFE_ENV = {"PATH":"/usr/sbin:/usr/bin:/sbin:/bin","LANG":"C"}
TLS = Path("/etc/hmr/tls")
SITES = Path("/etc/hmr/sites.json")
RUN = Path("/run")


def command(*args, timeout=4):
    # Neither Tailscale nor ip/systemctl needs a Java or gateway credential.
    return subprocess.run(args,check=True,capture_output=True,env=SAFE_ENV,timeout=timeout).stdout


def managed(sites):
    config = gateway.policy(sites)["admin"]
    require(config and config.get("revocation")=="crl","managed Tailscale site required")
    host = urlsplit(config["origin"]).hostname
    require(host.endswith(".ts.net"),"use the assigned MagicDNS name")
    require((urlsplit(config["origin"]).port or 443)>=1024,"use a non-privileged management port")
    return host, config["listen"]


def network(sites):
    host, ip = managed(sites)
    state = json.loads(command("tailscale","status","--json"))
    node = state.get("Self") or {}
    require(state.get("BackendState")=="Running" and node.get("Online") is True
            and node.get("DNSName","").removesuffix(".").lower()==host
            and isinstance(node.get("TailscaleIPs"),list) and ip in node["TailscaleIPs"],
            "private node offline or mismatched")
    links = json.loads(command("ip","-j","-4","address","show","dev","tailscale0"))
    require(len(links)==1 and links[0].get("ifname")=="tailscale0" and "UP" in links[0]["flags"]
            and any(a.get("local")==ip and a.get("family")=="inet" for a in links[0]["addr_info"]),
            "private interface unavailable")
    return host


def clock():
    return datetime.now(timezone.utc)


def check_server(directory, host):
    path = directory/"server.crt"
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(path,directory/"server.key",password=lambda:b"")
    gateway.check_identity(ctx,path,host)
    return x509.load_pem_x509_certificate(path.read_bytes()).not_valid_after_utc


def renew(sites, root, group):
    """Run as a timer in a root-owned, dedicated directory. Never start a stopped site."""
    require(root.is_dir() and not root.is_symlink() and root.stat().st_uid==os.geteuid()
            and root.stat().st_gid==group and root.stat().st_mode & 0o777==0o710,"private TLS directory required")
    with (root/"rotation.lock").open("a") as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        host = network(sites)
        current = root/"current"
        restart = root/"restart.pending"
        if current.exists():
            old = x509.load_pem_x509_certificate((current/"server.crt").read_bytes())
            # A long outage can leave the previous certificate expired. Only use
            # it for the expiration decision, never as trust for the candidate.
            if old.not_valid_after_utc>clock()+timedelta(days=21):
                check_server(current,host)
                if restart.exists():
                    activate(restart)
                    return True
                return False
        stage = Path(tempfile.mkdtemp(dir=root,prefix="version-"))
        pending = root/(stage.name+".link")
        try:
            command("tailscale","cert","--min-validity=528h","--cert-file="+str(stage/"server.crt"),
                    "--key-file="+str(stage/"server.key"),host,timeout=120)
            for name in ("server.key","server.crt"):
                os.chown(stage/name,-1,group)
                (stage/name).chmod(0o640)
            os.chown(stage,-1,group)
            stage.chmod(0o710)
            require(check_server(stage,host)>clock()+timedelta(days=21),"replacement lifetime too short")
            pending.symlink_to(stage.name)
            restart.touch()
            os.replace(pending,current)
        finally:
            pending.unlink(missing_ok=True)
            if not current.exists() or current.resolve()!=stage.resolve():
                shutil.rmtree(stage)
        activate(restart)
        return True


def activate(marker):
    command("systemctl","try-restart","hmr-admin.service",timeout=60)
    marker.unlink()


def deadlines(certs):
    server = x509.load_pem_x509_certificate((certs/"server.crt").read_bytes())
    ca = x509.load_pem_x509_certificate((certs/"device-ca.crt").read_bytes())
    crl = x509.load_pem_x509_crl((certs/"device-crl.pem").read_bytes())
    approvals = gateway.read_json(certs/"tailnet.json")["devices"]
    review = [datetime.strptime(row["until"],"%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
              for row in approvals]
    clients = x509.load_pem_x509_certificates((certs/"device-certs.pem").read_bytes())
    return {"https":server.not_valid_after_utc, "issuer":ca.not_valid_after_utc,
            "crl":crl.next_update_utc, "approval":min(review), "device":min(c.not_valid_after_utc for c in clients)}


def supervise(sites, dates, cmd):
    network(sites)
    process = subprocess.Popen(cmd)
    warned = set()
    try:
        while True:
            try:
                process.wait(timeout=10)
                raise Invalid("private gateway stopped")
            except subprocess.TimeoutExpired:
                pass
            network(sites)
            for category, deadline in dates.items():
                remaining = deadline-clock()
                if category in ("https","issuer","crl"):
                    require(remaining.total_seconds()>0,"private trust expired")
                threshold = 7 if category=="crl" else 30
                if remaining<=timedelta(days=threshold) and category not in warned:
                    print("HMR_RENEWAL_DUE",category,flush=True)
                    warned.add(category)
    finally:
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


def snapshot(base, dest, role):
    """Copy one immutable TLS version to this service's private runtime (systemd 239)."""
    files = {"sites.json":base/"sites.json"}
    tls = (base/"tls/current").resolve(strict=True) if role=="admin" else base/"public"
    for name in ("server.key","server.crt"):
        files[name] = tls/name
    if role=="admin":
        for name in ("devices.json","device-ca.crt","device-crl.pem","device-certs.pem",
                     "tailnet.json","tailnet-policy.json"):
            files[name] = base/"admin"/name
    for name,path in files.items():
        require(path.is_file() and not path.is_symlink(), "missing or linked deployment file")
        if name!="sites.json":
            require(not path.stat().st_mode & 0o037 and path.stat().st_gid==os.getegid(),
                    "credential permissions or service group")
        shutil.copyfile(path,dest/name)


def main():
    os.umask(0o077)
    if sys.argv[1:]==["renew"]:
        changed = renew(gateway.read_json(SITES),TLS,grp.getgrnam("hmr-admin").gr_gid)
        print("HTTPS rotation complete" if changed else "HTTPS renewal not due")
        return
    require(len(sys.argv)==3 and sys.argv[1] in ("check","serve") and sys.argv[2] in gateway.TOKEN,
            "expected check/serve public/admin or renew")
    action,role = sys.argv[1:]
    runtime = RUN/(("hmr-check-" if action=="check" else "hmr-")+role)
    with tempfile.TemporaryDirectory(dir=runtime) as tmp:
        certs = Path(tmp)
        snapshot(SITES.parent,certs,role)
        sites = gateway.read_json(certs/"sites.json")
        args = [sys.executable,"-B",str(gateway.HERE/"gateway.py"),"check",role,
                str(certs/"sites.json"),str(certs),str(runtime),
                "--httpd",os.environ["HMR_HTTPD"],"--modules",os.environ["HMR_MODULES"]]
        subprocess.run(args,check=True,timeout=25)
        if role=="admin":
            managed(sites)
        if action=="check":
            if role=="admin":
                network(sites)
            print("Node and configuration ready")
            return
        args[3] = "serve"
        if role=="public":
            os.execv(args[0],args)
        supervise(sites,deadlines(certs),args)


if __name__=="__main__":
    try:
        main()
    except (OSError,ValueError,TypeError,KeyError,AttributeError,subprocess.SubprocessError) as error:
        print(str(error) if isinstance(error,Invalid) else "Edge service check failed",file=sys.stderr)
        sys.exit(2)
