"""Validate and launch one isolated Apache 2.4 HTTPS ingress. Never starts with dev.py."""
import argparse
import ipaddress
import json
import os
from pathlib import Path
import re
import ssl
import stat
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
PRIVATE = tuple(map(ipaddress.ip_network, ("10.0.0.0/8","172.16.0.0/12","192.168.0.0/16","100.64.0.0/10")))
TOKEN = {"public":"READER_PROXY_TOKEN","admin":"READER_ADMIN_PROXY_TOKEN"}
ORIGIN = {"public":"READER_PUBLIC_URL","admin":"READER_ADMIN_URL"}

# Positive lists match RequestBoundary.allowed. The private API does not use query strings.
ADMIN = (
    ("GET", r"/(?:console/console[.](?:js|css)|api/v1/(?:auth/(?:csrf|session)|admin/membership))?"),
    ("POST", r"/api/v1/(?:auth/(?:login|logout)|admin/action)"),
)
PUBLIC = (
    ("GET|HEAD", r"/(?:(?:index|library|home-preview)[.]html|"
                 r"(?:read|assets|videos|fonts|react-build|vendor|pdfjs-assets)/[^? ]+|"
                 r"(?:pdf-page|platform-reader|flow-document|flow-content|document-layout|text-ranges|"
                 r"reading-position|reader-progress|reader-settings|markdown-editor|reader-motion|reader-controls)[.]js|"
                 r"(?:reader-controls|reader|typography)[.]css)?"),
    ("GET", r"/api/v1/auth/(?:csrf|session)"),
    ("POST", r"/api/v1/auth/(?:login|logout|invite|code|prove|register|forgot|reset|cancel-deletion)"),
    ("GET|HEAD|POST|PUT|PATCH|DELETE", r"/api/v1/(?:me|folders|documents|learning|libraries)(?:/[^? ]*)?"),
)


class Invalid(ValueError):
    pass


def require(condition, reason):
    if not condition:
        raise Invalid(reason)


def read_json(path):
    def unique(pairs):
        require(len(dict(pairs))==len(pairs),"duplicate JSON field")
        return dict(pairs)
    return json.loads(path.read_text(encoding="utf-8"),object_pairs_hook=unique)


def address(value, private):
    require(isinstance(value,str),"expected IPv4")
    ip = ipaddress.IPv4Address(value)
    require(not (ip.is_multicast or ip.is_reserved or ip.is_loopback or ip.is_link_local or
                 ip in ipaddress.ip_network("0.0.0.0/8")),"invalid interface")
    require(any(ip in block for block in PRIVATE) or (not private and ip.is_global),"invalid network")
    return str(ip)


def policy(data):
    require(isinstance(data,dict) and set(data)=={"java_port","public","admin"},"sites fields")
    java = data["java_port"]
    require(type(java) is int and 0<java<=65535,"java_port")
    for name in TOKEN:
        entry = data[name]
        if name=="admin" and entry is None:
            continue
        fields = {"origin","listen"}
        if name=="admin" and isinstance(entry,dict) and entry.get("network")=="tailscale":
            fields.add("network")
            if entry.get("revocation")=="crl":
                fields.add("revocation")
        require(isinstance(entry,dict) and set(entry)==fields,"entry fields")
        address(entry["listen"],name=="admin")
        value = entry["origin"]
        require(isinstance(value,str) and re.fullmatch(
            r"https://(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?[.])+[a-z][a-z0-9-]*(?::[1-9][0-9]{0,4})?",value),
            "expected canonical lower-case HTTPS origin")
        site = urlsplit(value)
        require(not site.hostname.endswith(".localhost") and len(site.hostname)<=253 and
                len(site.hostname.split(".")[-1])<=63 and not site.hostname.endswith("-") and
                (site.port or 443)!=java,"invalid origin or port")
    if data["admin"]:
        require(data["public"]["listen"]!=data["admin"]["listen"],"separate interfaces required")
        require(urlsplit(data["public"]["origin"]).hostname!=urlsplit(data["admin"]["origin"]).hostname,
                "separate hosts required")
        if data["admin"].get("network")=="tailscale":
            import tailnet
            try:
                tailnet.endpoint(data)
            except tailnet.PolicyError as error:
                raise Invalid(str(error)) from error
    return data


def devices(rows, sites):
    require(isinstance(rows,list) and 0<len(rows)<=128,"empty or oversized device list")
    result = {}
    for row in rows:
        require(isinstance(row,dict) and set(row)=={"address","serial"},"device fields")
        ip,serial = address(row["address"],True),row["serial"]
        require(ip not in (sites["public"]["listen"],sites["admin"]["listen"]),"server address in devices")
        require(isinstance(serial,str) and re.fullmatch("[0-9A-F]{1,40}",serial) and int(serial,16)>0,
                "expected positive uppercase hexadecimal certificate serial")
        serial = serial.lstrip("0")
        require(ip not in result and serial not in result.values(),"duplicate device address or serial")
        result[ip]=serial
    return result


def path_value(path):
    require(path.is_absolute() and re.fullmatch(r"/[A-Za-z0-9_./-]+",str(path)) and ".." not in path.parts,
            "use a safe absolute path")
    return str(path)


def render(sites, role, root, certs, modules, enrolled):
    site = sites[role]
    private = role=="admin"
    require(bool(site) and bool(enrolled)==private,"disabled entry or missing device policy")
    origin = urlsplit(site["origin"])
    host, port = origin.hostname, origin.port or 443
    authority = host if port==443 else host+":"+str(port)
    check = f"tolower(req('Host')) == '{authority}'"
    if port==443:
        check += f" || tolower(req('Host')) == '{host}:443'"
    loads = []
    for mod in ("mpm_event","unixd","authz_core","ssl","headers","proxy","proxy_http","reqtimeout"):
        loads.append(f'<IfModule !{mod}_module>\nLoadModule {mod}_module "{path_value(modules)}/mod_{mod}.so"\n</IfModule>')
    routes = ["<RequireAny>"]
    for methods,path in ADMIN if private else PUBLIC:
        suffix = "" if private else "(?:[?][^ ]*)?"
        routes.append(f'    Require expr "%{{THE_REQUEST}} =~ m!^(?:{methods}) {path}{suffix} HTTP/[0-9.]+$!"')
    routes.append("</RequireAny>")
    checks = []
    if private:
        checks.append("<RequireAny>")
        for ip,(serial,deadline) in enrolled.items():
            condition = f"%{{CONN_REMOTE_ADDR}} == '{ip}' && toupper(ssl('SSL_CLIENT_M_SERIAL')) =~ m!^0*{serial}$!"
            if deadline:
                # Apache TIME is YYYYMMDDhhmmss in the process time zone (UTC below).
                condition += f" && %{{TIME}} < '{deadline}'"
            checks.append(f'    Require expr "{condition}"')
        checks.append("</RequireAny>")
    replacements = dict(ROOT=path_value(root),MODULES="\n".join(loads),HOST=host,PORT=str(port),
        LISTEN=site["listen"],AUTHORITY=authority,HOST_CHECK=check,JAVA=str(sites["java_port"]),
        ROUTES="\n        ".join(routes),DEVICE_CHECK="\n        ".join(checks),
        CERTS=path_value(certs),BODY="65536" if private else str(51*1024*1024),
        CLIENT_TLS=f'SSLVerifyClient require\nSSLVerifyDepth 1\nSSLCACertificateFile "{certs}/device-ca.crt"' if private else "")
    if private and site.get("revocation")=="crl":
        replacements["CLIENT_TLS"] += f'\nSSLCARevocationFile "{certs}/device-crl.pem"\nSSLCARevocationCheck leaf'
    return re.sub("@([A-Z_]+)@",lambda m:replacements[m[1]],(HERE/"httpd.conf.in").read_text())


def check_identity(server, certificate, host):
    # Exchange the server flight in memory. Trust just this leaf for the local name,
    # validity and usage check. The real clients must verify the public/private chain.
    client = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    client.verify_flags |= ssl.VERIFY_X509_PARTIAL_CHAIN
    client.hostname_checks_common_name = False
    client.load_verify_locations(cafile=str(certificate))
    to_client, to_server = ssl.MemoryBIO(), ssl.MemoryBIO()
    peer = client.wrap_bio(to_client, to_server, server_hostname=host)
    endpoint = server.wrap_bio(to_server, to_client, server_side=True)
    for _ in range(4):
        for current in (peer, endpoint):
            try:
                current.do_handshake()
            except ssl.SSLWantReadError:
                continue
            if current is peer:
                return
    raise Invalid("server TLS handshake incomplete")


def validate(sites,role,certs,env):
    require(sites[role] is not None,"entry disabled")
    require(env.get("READER_MODE")=="production","READER_MODE")
    require(env.get(ORIGIN[role])==sites[role]["origin"],ORIGIN[role])
    require(env.get("READER_PORT","8080")==str(sites["java_port"]),"READER_PORT")
    require(not (set(k for k in env if k.startswith("READER_")) -
                 {ORIGIN[role],TOKEN[role],"READER_PORT","READER_MODE"}),"unrelated READER_ environment")
    require(re.fullmatch("[0-9A-Fa-f]{64}",env.get(TOKEN[role],"")),TOKEN[role])
    path_value(certs)
    require(certs.is_dir() and not certs.is_symlink() and not certs.stat().st_mode & 0o077,"private credentials directory required")
    for filename in ("server.crt","server.key")+(("devices.json","device-ca.crt") if role=="admin" else ()):
        path = certs/filename
        require(path.is_file() and not path.is_symlink(),"missing or linked credentials file")
    require(not (certs/"server.key").stat().st_mode & 0o077,"private server.key required")
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(certs/"server.crt",certs/"server.key",password=lambda:b"")
    check_identity(ctx,certs/"server.crt",urlsplit(sites[role]["origin"]).hostname)
    if role=="public":
        return {}
    ca = certs/"device-ca.crt"
    require(ca.read_bytes().count(b"-----BEGIN ")==1, "expected one dedicated device CA")
    ctx.load_verify_locations(cafile=str(ca))
    require(ctx.cert_store_stats()["x509_ca"]==1, "expected a device CA")
    enrolled = devices(read_json(certs/"devices.json"),sites)
    approvals, policy_file = certs/"tailnet.json", certs/"tailnet-policy.json"
    deadlines = {}
    if sites["admin"].get("network")=="tailscale":
        import tailnet
        for path in (approvals,policy_file):
            require(path.is_file() and not path.is_symlink(),"missing or linked Tailscale policy file")
        try:
            record = read_json(approvals)
            deadlines = tailnet.verify(sites,enrolled,record,read_json(policy_file))
        except tailnet.PolicyError as error:
            raise Invalid(str(error)) from error
    else:
        require(not any(os.path.lexists(path) for path in (approvals,policy_file)),
                "Tailscale files require network=tailscale")
    bundle = [certs/"device-crl.pem",certs/"device-certs.pem"]
    if sites["admin"].get("revocation")=="crl":
        require(all(p.is_file() and not p.is_symlink() for p in bundle),"missing or linked device inventory")
        import device_ca
        try:
            device_ca.verify_bundle(certs,enrolled,record)
        except (device_ca.InvalidSignature,device_ca.UnsupportedAlgorithm,device_ca.x509.ExtensionNotFound) as error:
            raise Invalid("invalid device certificate or signature") from error
    else:
        require(not any(os.path.lexists(p) for p in bundle),"device inventory requires revocation=crl")
    return {ip:(serial,deadlines.get(ip)) for ip,serial in enrolled.items()}


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action",choices=["check","serve"])
    parser.add_argument("role",choices=TOKEN)
    parser.add_argument("sites",type=Path)
    parser.add_argument("certs",type=Path)
    parser.add_argument("runtime",type=Path)
    parser.add_argument("--httpd",default="/usr/sbin/httpd",type=Path)
    parser.add_argument("--modules",default="/usr/libexec/apache2",type=Path)
    args=parser.parse_args()
    os.umask(0o077)
    require(os.geteuid()!=0,"use a dedicated unprivileged account")
    sites=policy(read_json(args.sites))
    enrolled=validate(sites,args.role,args.certs,os.environ)
    root=args.runtime
    path_value(root)
    require(root.is_dir() and not root.is_symlink() and root.stat().st_uid==os.geteuid()
            and stat.S_IMODE(root.stat().st_mode)==0o700 and not root.samefile(args.certs),"dedicated 0700 runtime required")
    config=render(sites,args.role,root,args.certs,args.modules,enrolled)
    env={"HMR_EDGE_TOKEN":os.environ[TOKEN[args.role]]}
    if sites[args.role].get("network")=="tailscale":
        env["TZ"]="UTC"
    with tempfile.TemporaryDirectory(dir=root) as work:
        candidate = Path(work)/"httpd.conf"
        candidate.write_text(config, encoding="utf-8")
        command=[path_value(args.httpd),"-f",str(candidate)]
        result=subprocess.run(command+["-t"],env=env,capture_output=True,timeout=15)
        require(result.returncode==0,"httpd syntax or module check failed")
        if args.action=="check":
            print("EDGE CHECK OK",args.role)
            return
        target=root/"gateway.conf"
        require(not (root/"httpd.pid").exists(),"stop the running instance and check its PID first")
        os.replace(candidate,target)
    os.execve(command[0],[command[0],"-f",str(target),"-DFOREGROUND"],env)


if __name__=="__main__":
    try:
        main()
    except (OSError,ValueError,TypeError,subprocess.SubprocessError) as error:
        print("EDGE CHECK FAILED",str(error) if isinstance(error,Invalid) else "check paths, sites and certificates",file=sys.stderr)
        sys.exit(2)
