"""Offline CA, actual loopback mTLS, and synthetic Tailscale/systemd responses."""
import configparser
from datetime import timedelta
import http.client
import hashlib
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import sqlite3
import ssl
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch
from urllib.parse import urlsplit

from network_boundary import EDGE, LOCAL, DEVICES, HTTPD, MODULES, Site, Origin, ThreadingHTTPServer
import device_ca as ca
import gateway
import operations as ops
import tailnet
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization as ser
from cryptography.hazmat.primitives.asymmetric import ec


def keypair():
    key = ec.generate_private_key(ec.SECP256R1())
    pem = key.private_bytes(ca.PEM,ser.PrivateFormat.PKCS8,ser.NoEncryption())
    return key,pem


def request():
    key,pem = keypair()
    csr = (x509.CertificateSigningRequestBuilder().subject_name(ca.subject("untrusted"))
           .add_extension(x509.BasicConstraints(True,0),True).sign(key,hashes.SHA256()))
    return pem,csr.public_bytes(ca.PEM),hashlib.sha256(csr.public_bytes(ser.Encoding.DER)).hexdigest()


def server_cert(path, host, days=90):
    key,pem = keypair()
    cert = (ca.build(host,key.public_key(),ca.subject(host),days)
            .add_extension(x509.SubjectAlternativeName([x509.DNSName(host)]),False)
            .sign(key,hashes.SHA256()))
    (path/"server.crt").write_bytes(cert.public_bytes(ca.PEM))
    (path/"server.key").write_bytes(pem)


class Ops(unittest.TestCase):
    def setUp(self):
        old = os.umask(0o077)
        self.addCleanup(os.umask,old)
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.sites = gateway.read_json(EDGE/"sites.managed.example.json")
        self.host,self.ip = ops.managed(self.sites)
        self.record = gateway.read_json(EDGE/"tailnet.example.json")
        self.home = self.root/"offline"
        self.secret = secrets.token_bytes(32).hex().encode()

    def open(self):
        return ca.transaction(self.home,self.secret)

    def add(self, i, previous=None):
        key,csr,digest = request()
        name,ip = self.record["devices"][i]["name"], DEVICES[i]["address"]
        with self.open() as (db,authority,private):
            ca.issue(db,authority,private,name,ip,csr,digest,previous)
        return key

    def export(self, folder):
        dest = self.root/folder
        with self.open() as items:
            ca.export(*items,dest)
        return dest

    def join(self,dest):
        rows = gateway.read_json(dest/"devices.json")
        enrolled = gateway.devices(rows,self.sites)
        for device in self.record["devices"]:
            device.update(serial=enrolled[device["address"]],
                          until=(ca.now()+timedelta(days=60)).strftime("%Y-%m-%dT%H:%M:%SZ"))
        (dest/"tailnet.json").write_text(json.dumps(self.record))
        policy,_ = tailnet.generate(self.sites,enrolled,self.record)
        (dest/"tailnet-policy.json").write_text(json.dumps(policy))
        return enrolled

    def test_offline_lifecycle(self):
        ca.initialize(self.home,self.secret)
        with self.assertRaises(FileExistsError):
            ca.initialize(self.home,self.secret)
        with self.assertRaises(ValueError),ca.transaction(self.home,b"wrong"):
            pass
        self.add(0)
        self.add(1)
        first = self.export("first")
        enrolled = self.join(first)
        ca.verify_bundle(first,enrolled,self.record)
        cert = x509.load_pem_x509_certificate((first/"clients/owner-mac.crt").read_bytes())
        self.assertFalse(cert.extensions.get_extension_for_class(x509.BasicConstraints).value.ca)
        self.assertNotIn(b"PRIVATE KEY",b"".join(p.read_bytes() for p in first.rglob("*") if p.is_file()))
        old = enrolled[DEVICES[0]["address"]]
        with self.open() as (db,_,__), patch.object(ca,"now",return_value=ca.now()+timedelta(days=181)):
            recovered,expiry = ca.lookup(db,"owner-mac")
            self.assertLess(expiry,ca.now())
            self.assertEqual(recovered,old)
        with self.assertRaises(gateway.Invalid):
            self.add(0,"BAD")
        self.add(0,old)
        second = self.export("second")
        shutil.copyfile(second/"device-crl.pem",first/"device-crl.pem")
        with self.assertRaisesRegex(gateway.Invalid,"revoked"):
            ca.verify_bundle(first,enrolled,self.record)
        replaced = self.join(second)
        self.assertNotEqual(enrolled,replaced)
        ca.verify_bundle(second,replaced,self.record)
        with self.assertRaises(gateway.Invalid),self.open() as (db,_,__):
            ca.cancel(db,"owner-mac",old)
        with self.open() as (db,_,__):
            ca.cancel(db,"owner-mac",replaced[DEVICES[0]["address"]])
        self.assertEqual(len(gateway.read_json(self.export("backup")/"devices.json")),1)
        with self.open() as (db,_,__):
            ca.cancel(db,"owner-backup",replaced[DEVICES[1]["address"]])
        self.assertEqual(gateway.read_json(self.export("empty")/"devices.json"),[])
        with self.assertRaises(gateway.Invalid),self.open() as (db,_,__):
            ca.lookup(db,"owner-mac")
        with self.assertRaises(gateway.Invalid):
            self.export("empty")

    def test_bad_csr_and_rollback(self):
        ca.initialize(self.home,self.secret)
        _,csr,digest = request()
        args = ("owner-mac","100.80.0.21",csr)
        with self.assertRaises(gateway.Invalid),self.open() as items:
            ca.issue(*items,*args,"0"*64)
        with self.open() as items:
            ca.issue(*items,*args,digest)
        serial = gateway.read_json(self.export("first")/"devices.json")[0]["serial"]
        with self.assertRaises(sqlite3.IntegrityError),self.open() as items:
            ca.issue(*items,*args,digest,serial)
        self.assertEqual(gateway.read_json(self.export("again")/"devices.json")[0]["serial"],serial)

    def test_revocation_inputs(self):
        ca.initialize(self.home,self.secret)
        self.add(0)
        self.record["devices"].pop()
        dest = self.export("initial")
        entries = self.join(dest)
        with patch.object(ca,"now",return_value=ca.now()+timedelta(days=31)),self.assertRaises(gateway.Invalid):
            ca.verify_bundle(dest,entries,self.record)
        with self.assertRaises(gateway.Invalid):
            ca.verify_bundle(dest,{DEVICES[0]["address"]:"AB"},self.record)
        (dest/"device-crl.pem").write_text("invalid")
        with self.assertRaises(ValueError):
            ca.verify_bundle(dest,entries,self.record)

    def test_tunnel_and_stop(self):
        state = {"BackendState":"Running","Self":{"Online":True,"DNSName":self.host+".","TailscaleIPs":[self.ip]}}
        links = [{"ifname":"tailscale0","flags":["UP"],"addr_info":[{"family":"inet","local":self.ip}]}]
        for online,interfaces in ((state,links),({**state,"BackendState":"Stopped"},links),
                                  (state,[]),(state,[dict(links[0],flags=[])]),
                                  ({**state,"Self":dict(state["Self"],TailscaleIPs=["100.80.0.9"])},links)):
            with patch.object(ops,"command",side_effect=[json.dumps(online),json.dumps(interfaces)]):
                if online==state and interfaces==links:
                    self.assertEqual(ops.network(self.sites),self.host)
                else:
                    with self.assertRaises(gateway.Invalid):
                        ops.network(self.sites)
        for second in (gateway.Invalid("offline"),self.host):
            proc = Mock()
            proc.wait.side_effect = [subprocess.TimeoutExpired("test",10),0]
            proc.poll.return_value = None
            with patch.object(ops,"network",side_effect=[self.host,second]),patch.object(
                    ops.subprocess,"Popen",return_value=proc), self.assertRaises(gateway.Invalid):
                ops.supervise(self.sites,{"crl":ca.now()},["synthetic"])
            proc.terminate.assert_called_once()

    def test_renewal(self):
        tls = self.root/"tls"
        tls.mkdir(mode=0o710)
        tls.chmod(0o710)
        changed = []
        requested_host = self.host
        def fake(*args,**kwargs):
            if args[0]=="systemctl":
                self.assertEqual(args,("systemctl","try-restart","hmr-admin.service"))
                changed.append(True)
            else:
                self.assertEqual(args[:2],("tailscale","cert"))
                server_cert(Path(args[3].split("=",1)[1]).parent,requested_host)
        with patch.object(ops,"network",return_value=self.host),patch.object(ops,"command",side_effect=fake):
            self.assertTrue(ops.renew(self.sites,tls,os.getegid()))
            self.assertFalse(ops.renew(self.sites,tls,os.getegid()))
            old = (tls/"current").resolve()
            server_cert(old,self.host,days=10)
            requested_host = "wrong.invalid"
            with self.assertRaises(ssl.SSLCertVerificationError):
                ops.renew(self.sites,tls,os.getegid())
            self.assertEqual((tls/"current").resolve(),old)
            requested_host = self.host
            self.assertTrue(ops.renew(self.sites,tls,os.getegid()))
            self.assertNotEqual((tls/"current").resolve(),old)
            self.assertEqual(len(changed),2)

    def test_expired_https_and_failed_activation(self):
        tls = self.root/"tls"
        old = tls/"old"
        old.mkdir(parents=True)
        tls.chmod(0o710)
        (tls/"current").symlink_to("old")
        with patch.object(ca,"now",return_value=ca.now()-timedelta(days=100)):
            server_cert(old,self.host)
        attempts = []
        def fake(*args,**kwargs):
            attempts.append(args[0])
            if args[0]=="tailscale":
                server_cert(Path(args[3].split("=",1)[1]).parent,self.host)
            elif len(attempts)==2:
                raise subprocess.CalledProcessError(1,"systemctl")
        with patch.object(ops,"network",return_value=self.host),patch.object(ops,"command",side_effect=fake):
            with self.assertRaises(subprocess.CalledProcessError):
                ops.renew(self.sites,tls,os.getegid())
            self.assertTrue((tls/"restart.pending").exists())
            self.assertTrue(ops.renew(self.sites,tls,os.getegid()))
            self.assertFalse((tls/"restart.pending").exists())
            self.assertEqual(attempts,["tailscale","systemctl","systemctl"])

    def test_units_and_public_snapshot(self):
        for name in ("admin.service","public.service","renew.timer","renew.service",
                     "check@.service","java.service","agent.service"):
            unit = configparser.ConfigParser(interpolation=None,strict=False)
            path = EDGE/"systemd"/("hmr-"+name)
            unit.read(path)
            if name=="renew.timer":
                self.assertEqual(unit["Timer"]["OnCalendar"],"daily")
                continue
            service = unit["Service"]
            self.assertNotIn("LoadCredential",service)
            self.assertNotIn("%d",service["ExecStart"])
            if name in ("java.service","agent.service"):
                lines = [line for line in path.read_text().splitlines() if line.startswith("ExecStartPre=")]
                self.assertEqual(lines[0],"ExecStartPre=/usr/bin/test ${READER_MODE} = production")
                self.assertIn(" preflight",lines[1])
                self.assertEqual(service["EnvironmentFile"],"/etc/hmr/"+name.split(".")[0]+".env")
            elif name=="check@.service":
                self.assertIn("check %i",service["ExecStart"])
            elif name=="public.service":
                self.assertNotIn("tailscaled",unit["Unit"]["After"])
            else:
                self.assertIn("ConditionPathExists",unit["Unit"])
        public = self.root/"public"
        self.assertIsNone(gateway.policy(gateway.read_json(EDGE/"sites.public.example.json"))["admin"])
        dest = self.root/"stage"
        public.mkdir()
        dest.mkdir()
        (self.root/"sites.json").write_text(json.dumps(self.sites))
        server_cert(public,"read.example.invalid")
        ops.snapshot(self.root,dest,"public")
        self.assertEqual({p.name for p in dest.iterdir()},{"sites.json","server.key","server.crt"})
        with self.assertRaises(gateway.Invalid):
            ops.managed(dict(self.sites,admin=dict(self.sites["admin"],origin="https://ops.sample.ts.net")))
        (public/"server.key").chmod(0o644)
        with self.assertRaises(gateway.Invalid):
            ops.snapshot(self.root,dest,"public")

    def test_preflight_both_services(self):
        ca.initialize(self.home,self.secret)
        self.add(0)
        self.record["devices"].pop()
        self.join(self.export("admin"))
        source = self.root/"sites.json"
        source.write_text(json.dumps(self.sites))
        for role in ("admin","public"):
            tls = self.root/("tls/version" if role=="admin" else "public")
            tls.mkdir(parents=True)
            if role=="admin":
                (self.root/"tls/current").symlink_to("version")
            runtime = self.root/("hmr-check-"+role)
            runtime.mkdir()
            origin = self.sites[role]["origin"]
            server_cert(tls,urlsplit(origin).hostname)
            env = {"READER_MODE":"production","READER_PORT":"8080",gateway.ORIGIN[role]:origin,
                   gateway.TOKEN[role]:secrets.token_hex(32),"HMR_HTTPD":HTTPD,"HMR_MODULES":MODULES}
            with patch.object(ops,"SITES",source),patch.object(ops,"RUN",self.root),patch.object(
                    ops,"network") as network,patch.dict(os.environ,env,clear=True),patch.object(
                    sys,"argv",["operations.py","check",role]):
                ops.main()
                self.assertEqual(network.call_count,int(role=="admin"))
                self.assertFalse(list(runtime.iterdir()))

    def test_real_device_handover(self):
        with ThreadingHTTPServer((LOCAL,0),Origin) as upstream:
            upstream.calls = []
            thread = threading.Thread(target=upstream.serve_forever)
            thread.start()
            try:
                with socket.socket() as sock:
                    sock.bind((LOCAL,0))
                    port = sock.getsockname()[1]
                self.handover(dict(READER_ADMIN_URL=f"https://{self.host}:{port}",
                              READER_ADMIN_PROXY_TOKEN=secrets.token_hex(32),
                              READER_MODE="production",READER_PORT=str(upstream.server_port)))
                self.assertEqual(len(upstream.calls),2)
            finally:
                upstream.shutdown()
                thread.join()

    def handover(self,env,staff=None):
        ca.initialize(self.home,self.secret)
        for index,alias in enumerate(("first","second")):
            (self.root/(alias+".key")).write_bytes(self.add(index))
        (self.root/"admin-run").mkdir()
        admin = Site(self.root,env,"admin")
        self.record["server"]=f"{self.ip}:{admin.site.port}"
        self.sites["admin"]["origin"] = env["READER_ADMIN_URL"]
        self.sites["java_port"]=int(env["READER_PORT"])
        (self.root/"sites.json").write_text(json.dumps(self.sites))
        dest = self.export("admin")
        enrolled = self.join(dest)
        server_cert(dest,admin.site.hostname)
        for alias,name in (("first","owner-mac"),("second","owner-backup")):
            shutil.copyfile(dest/"clients"/(name+".crt"),self.root/(alias+".crt"))
        headers = {}
        with admin.run():
            admin.request(device="first")
            admin.request(device="second",status=403)
            if staff:
                from entry_boundary import Browser, command, SEAT, otp
                first = Browser(env,True,staff,connect=lambda:admin.connection("first"))
                command(first,"enter",password=staff.password,code=otp(staff.secret))
                self.assertTrue(first.request(SEAT)["inMode"])
                headers["Cookie"] = first.cookie
        with self.open() as (db,_,__):
            ca.cancel(db,"owner-mac",enrolled[DEVICES[0]["address"]])
        self.record["devices"].pop(0)
        self.record["blocked"].append(DEVICES[0]["address"])
        backup = self.export("backup")
        self.join(backup)
        for name in ("server.crt","server.key"):
            shutil.copyfile(dest/name,backup/name)
        dest.rename(self.root/"old")
        backup.rename(dest)
        self.assertIn("crl",ops.deadlines(dest))
        with admin.run():
            with self.assertRaises((ssl.SSLError,ConnectionResetError,http.client.RemoteDisconnected)):
                admin.request("/api/v1/admin/membership",device="first",headers=headers)
            admin.request(device="second")
            if staff:
                second = Browser(env,True,staff,connect=lambda:admin.connection("second"))
                command(second,"enter",password=staff.password,code=otp(staff.secret,1))
                self.assertTrue(second.request(SEAT)["inMode"])
                command(second,"leaveAll")
                second.request("/auth/session",status=401,cookie=first.cookie)
                print("Backup MFA, revoked client certificate and all-device session exit passed")


def with_platform():
    import entry_boundary
    test = Ops()
    test.setUp()
    try:
        with socket.socket() as public, socket.socket() as admin:
            for sock in (public,admin):
                sock.bind((LOCAL,0))
            ports = (public.getsockname()[1],admin.getsockname()[1])
        entry_boundary.main(test.root,lambda env,staff,reader,root:test.handover(env,staff),ports=ports)
    finally:
        test.doCleanups()


if __name__=="__main__":
    if sys.argv[1:]==["--platform"]:
        if not __debug__:
            raise RuntimeError("tests require assertions")
        with_platform()
    else:
        unittest.main(verbosity=2)
