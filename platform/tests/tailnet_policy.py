"""No network or Tailscale account required. Exercise the project's exact grants subset."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from itertools import product
import json
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest

EDGE = Path(__file__).resolve().parents[1]/"edge"
sys.path.insert(0, str(EDGE))
import gateway
import tailnet


def allows(policy, source, target, protocol, port):
    # Evaluate only literal host aliases and protocol:port grants. No ACL/HuJSON parser.
    hosts = policy["hosts"]
    return any(source in {hosts[name] for name in rule["src"]}
               and target in {hosts[name] for name in rule["dst"]}
               and f"{protocol}:{port}" in rule["ip"] for rule in policy["grants"])


class TailnetTests(unittest.TestCase):
    def setUp(self):
        self.sites = gateway.policy(gateway.read_json(EDGE/"sites.tailscale.example.json"))
        self.devices = gateway.devices(gateway.read_json(EDGE/"devices.example.json"),self.sites)
        self.record = gateway.read_json(EDGE/"tailnet.example.json")
        until = datetime.now(timezone.utc) + timedelta(days=1)
        for row in self.record["devices"]:
            row["until"] = until.strftime("%Y-%m-%dT%H:%M:%SZ")

    def generate(self):
        return tailnet.generate(self.sites,self.devices,self.record)[0]

    def test_literal_grants_and_native_tests(self):
        policy = self.generate()
        self.assertEqual(policy,gateway.read_json(EDGE/"tailnet-policy.example.json"))
        self.assertEqual(set(policy),{"hosts","grants","tests"})
        self.assertEqual(len(policy["grants"]),1)
        hosts = policy["hosts"]
        self.assertEqual(set(hosts.values()),{"100.80.0.8","100.80.0.21","100.80.0.22","100.80.0.23"})
        for src,dst,proto,port in product(hosts.values(),hosts.values(),("tcp","udp"),
                                          (22,80,443,3306,3307,8080,8101,8443,9443,9444)):
            expected = (src in ("100.80.0.21","100.80.0.22") and dst=="100.80.0.8"
                        and proto=="tcp" and port==9443)
            self.assertEqual(allows(policy,src,dst,proto,port),expected)
        self.assertEqual(len(policy["tests"]),6)
        for case in policy["tests"]:
            for verdict in ("accept","deny"):
                for target in case.get(verdict,[]):
                    dst,port = target.split(":")
                    self.assertEqual(allows(policy,hosts[case["src"]],hosts[dst],case["proto"],int(port)),
                                     verdict=="accept")
        self.assertNotIn("owner",json.dumps(policy))
        self.assertNotIn("11AABB",json.dumps(policy))

    def test_endpoint_and_profile(self):
        for change in ({"network":"other"},{"listen":"192.168.1.1"},{"listen":"100.80.0.9"},
                       {"origin":"https://ops.example.invalid:9444"}):
            sites = deepcopy(self.sites)
            sites["admin"].update(change)
            with self.assertRaises(ValueError):
                tailnet.generate(gateway.policy(sites),self.devices,self.record)
        private = deepcopy(self.sites)
        private["public"]["listen"]="100.80.0.7"
        with self.assertRaises(gateway.Invalid):
            gateway.policy(private)
        with self.assertRaises(ValueError):
            tailnet.generate(private,self.devices,self.record)
        for ip in ("100.100.100.100","10.20.0.9"):
            invalid = deepcopy(self.sites)
            invalid["admin"]["listen"] = ip
            with self.assertRaises(gateway.Invalid):
                gateway.policy(invalid)
        for bad in (None,dict(self.sites["admin"],network="wrong")):
            with self.assertRaises(ValueError):
                tailnet.generate(gateway.policy(dict(self.sites,admin=bad)),self.devices,self.record)
        self.sites["admin"]["origin"]="https://ops.example.invalid"
        self.record["server"]="100.80.0.8:443"
        self.assertEqual(self.generate()["grants"][0]["ip"],["tcp:443"])
        self.sites["admin"]["origin"]="https://ops.example.invalid:22"
        self.record["server"]="100.80.0.8:22"
        with self.assertRaises(ValueError):
            self.generate()

    def test_node_addresses(self):
        for bad in ("100.100.100.100","100.100.100.1","100.100.0.254","100.115.92.1","100.115.93.254",
                    "100.101.102.103","100.128.0.1","100.63.255.255","10.0.0.1","::1","100.80.0.0/24","*"):
            with self.subTest(bad=bad),self.assertRaises(ValueError):
                tailnet.node(bad)
        for good in ("100.64.0.1","100.127.255.254","100.115.94.1"):
            self.assertEqual(tailnet.node(good),good)

    def test_approval_drift(self):
        for change in ({"approved":False},{"approved":1},{"compliant":"true"},{"compliant":False},
                       {"name":"owner-backup"},{"operator":"guest"},{"address":"100.80.0.22"},
                       {"address":"100.80.0.24"},{"serial":"11AABB02"},{"until":"2000-01-01T00:00:00Z"},
                       {"until":"2099-02-30T00:00:00Z"},{"until":"2099-02-01"},{"extra":"*"},
                       {"until":None},{"serial":123}):
            record = deepcopy(self.record)
            record["devices"][0].update(change)
            with self.subTest(change=change),self.assertRaises(ValueError):
                tailnet.generate(self.sites,self.devices,record)
        for change in ({"operators":[]},{"operators":["*"]},{"operators":["owner","owner"]},
                       {"devices":[]},{"devices":self.record["devices"][:1]},{"blocked":[]},
                       {"blocked":["100.80.0.8"]},{"blocked":["100.80.0.21"]}):
            with self.assertRaises(ValueError):
                tailnet.generate(self.sites,self.devices,dict(self.record,**change))

    def test_withdrawal(self):
        old = self.generate()
        lost = self.record["devices"].pop(0)
        self.record["blocked"].append(lost["address"])
        with self.assertRaises(ValueError):
            self.generate()
        del self.devices[lost["address"]]
        with self.assertRaises(ValueError):
            tailnet.verify(self.sites,self.devices,self.record,old)
        new = self.generate()
        self.assertFalse(allows(new,lost["address"],"100.80.0.8","tcp",9443))
        self.assertTrue(allows(new,"100.80.0.22","100.80.0.8","tcp",9443))
        self.devices.clear()
        self.record["devices"].clear()
        with self.assertRaises(ValueError):
            self.generate()

    def test_reject_extra_permissions_or_lost_tests(self):
        original = self.generate()
        for mutate in (
            lambda p: p.update(acls=[{"action":"accept","src":["*"],"dst":["*:*"]}]),
            lambda p: p.update(ssh=[]),
            lambda p: p["grants"].append({"src":["*"],"dst":["*"],"ip":["*"]}),
            lambda p: p["grants"][0]["src"].append("group:staff"),
            lambda p: p["grants"][0]["ip"].append("udp:9443"),
            lambda p: p["hosts"].update({"hmr-client-1":"100.80.0.23"}),
            lambda p: p["tests"].pop(),
        ):
            candidate = deepcopy(original)
            mutate(candidate)
            with self.assertRaises(ValueError):
                tailnet.verify(self.sites,self.devices,self.record,candidate)

    def test_cli(self):
        with tempfile.TemporaryDirectory() as work:
            path = Path(work)
            approval,output = path/"tailnet.json",path/"tailnet-policy.json"
            approval.write_text(json.dumps(self.record))

            def run(action, expected):
                result = subprocess.run([sys.executable,"-B",EDGE/"tailnet.py",action,
                                         EDGE/"sites.tailscale.example.json",EDGE/"devices.example.json",
                                         approval,output],capture_output=True,timeout=10)
                self.assertEqual(result.returncode,expected)
                for marker in (b"100.80",b"owner",b"11AABB",b"Traceback"):
                    self.assertNotIn(marker,result.stdout+result.stderr)
            run("render",0)
            self.assertEqual(stat.S_IMODE(output.stat().st_mode),0o600)
            self.assertEqual(gateway.read_json(output),self.generate())
            run("render",2)
            run("check",0)
            output.write_text('{"grants":[],"grants":[]}')
            run("check",2)
            output.write_text(json.dumps(dict(self.generate(),acls=[])))
            run("check",2)


if __name__=="__main__":
    unittest.main(verbosity=2)
