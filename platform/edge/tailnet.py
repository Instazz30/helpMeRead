"""Offline grants and policy-file tests for a dedicated Tailscale network."""
import argparse
from datetime import datetime, timezone
from ipaddress import IPv4Address, IPv4Network
import json
import os
from pathlib import Path
import re
import sys
from urllib.parse import urlsplit

POOL = IPv4Network("100.64.0.0/10")
# https://tailscale.com/docs/reference/reserved-ip-addresses
RESERVED = tuple(map(IPv4Network, ("100.100.0.0/24", "100.100.100.0/24",
                                    "100.115.92.0/23", "100.101.102.103/32")))
DEVICE_FIELDS = {"name", "operator", "address", "serial", "approved", "compliant", "until"}


class PolicyError(ValueError):
    """Only fixed messages, never echo an approval, IP or credential."""


def require(ok, message):
    if not ok:
        raise PolicyError(message)


def node(value):
    require(isinstance(value, str), "expected Tailscale IPv4")
    ip = IPv4Address(value)
    require(ip in POOL and not any(ip in block for block in RESERVED), "invalid Tailscale node address")
    return value


def label(value):
    return isinstance(value, str) and re.fullmatch("[a-z][a-z0-9-]{0,39}", value)


def endpoint(sites):
    """Shared by both gateway roles, without loading private approval files."""
    admin = sites["admin"]
    require(admin and admin.get("network") == "tailscale", "Tailscale site required")
    require(IPv4Address(sites["public"]["listen"]) not in POOL, "public listener in Tailscale range")
    server = node(admin["listen"])
    port = urlsplit(admin["origin"]).port or 443
    internal = {22, 80, 3306, 3307, 8101, sites["java_port"]}
    require(port not in internal, "management port conflicts with a protected service")
    return server, port, internal


def approvals(enrolled, record, server, port):
    """Intersect the reviewed roster with the actual mTLS registry, failing on drift."""
    require(isinstance(record, dict) and set(record) == {"operators", "server", "devices", "blocked"},
            "approval fields")
    require(record["server"] == f"{server}:{port}", "unapproved management endpoint")
    operators = record["operators"]
    require(isinstance(operators, list) and operators and all(map(label, operators))
            and len(set(operators)) == len(operators), "operator roster")
    rows = record["devices"]
    require(isinstance(rows, list) and 1 <= len(rows) == len(enrolled) <= 128, "registry size mismatch")
    now = datetime.now(timezone.utc)
    names, deadlines = set(), {}
    for row in rows:
        require(isinstance(row, dict) and set(row) == DEVICE_FIELDS, "device fields")
        name, ip = row["name"], node(row["address"])
        require(label(name) and name not in names and ip not in deadlines, "duplicate or invalid device")
        require(row["operator"] in operators and row["approved"] is True and row["compliant"] is True,
                "operator or device not approved")
        require(ip in enrolled and isinstance(row["serial"], str) and re.fullmatch("[A-F0-9]{1,40}", row["serial"])
                and row["serial"].lstrip("0") == enrolled[ip], "certificate registry mismatch")
        require(isinstance(row["until"], str), "invalid approval deadline")
        until = datetime.strptime(row["until"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
        require(until.strftime("%Y-%m-%dT%H:%M:%SZ") == row["until"] and until > now, "approval expired or invalid")
        names.add(name)
        deadlines[ip] = until.strftime("%Y%m%d%H%M%S")
    blocked = record["blocked"]
    require(isinstance(blocked, list) and 1 <= len(blocked) <= 128, "negative test addresses required")
    require(all(node(ip) != server and ip not in enrolled for ip in blocked)
            and len(blocked) == len(set(blocked)), "conflicting negative test address")
    return deadlines


def generate(sites, enrolled, record):
    address, port, internal = endpoint(sites)
    deadlines = approvals(enrolled, record, address, port)
    server = "hmr-server"
    target = f"{server}:{port}"
    hosts = {server: address}
    clients = []
    for index, address in enumerate(sorted(enrolled, key=IPv4Address), 1):
        alias = f"hmr-client-{index}"
        hosts[alias] = address
        clients.append(alias)

    # Grants add permissions. Never include a user/group selector alongside the IPs.
    grant = {"src": clients, "dst": [server], "ip": [f"tcp:{port}"]}
    denied = [f"{server}:{p}" for p in sorted(internal)]
    tests = []
    for i, client in enumerate(clients):
        # Sample a neighboring peer per device to keep the policy linear in size.
        peer = clients[(i + 1) % len(clients)]
        lateral = [f"{peer}:22", f"{peer}:{port}"] if peer != client else []
        tests.append({"src": client, "proto": "tcp", "accept": [target], "deny": denied + lateral})
        tests.append({"src": client, "proto": "udp", "deny": [target]})
    tests.append({"src": server, "proto": "tcp", "deny": [f"{c}:{port}" for c in clients]})
    for index, address in enumerate(sorted(record["blocked"], key=IPv4Address), 1):
        alias = f"hmr-blocked-{index}"
        hosts[alias] = address
        tests.append({"src": alias, "proto": "tcp", "deny": [target] + denied})
    return {"hosts": hosts, "grants": [grant], "tests": tests}, deadlines


def verify(sites, enrolled, record, candidate):
    expected, deadlines = generate(sites, enrolled, record)
    # Compare the entire strict JSON document. Extra ACLs/grants could widen access.
    require(candidate == expected, "policy or embedded tests differ from approved configuration")
    return deadlines


def main():
    import gateway

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("render", "check"))
    for field in ("sites", "devices", "approvals", "policy"):
        parser.add_argument(field, type=Path)
    args = parser.parse_args()
    sites = gateway.policy(gateway.read_json(args.sites))
    require(sites["admin"], "management disabled")
    devices = gateway.devices(gateway.read_json(args.devices), sites)
    record = gateway.read_json(args.approvals)
    if args.action == "render":
        policy, _ = generate(sites, devices, record)
        os.umask(0o077)
        with args.policy.open("x", encoding="utf-8") as out:
            json.dump(policy, out, indent=2)
            out.write("\n")
    else:
        verify(sites, devices, record, gateway.read_json(args.policy))
    print("TAILNET", args.action, "OK (offline only)")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, TypeError, RecursionError) as error:
        reason = str(error) if isinstance(error, PolicyError) else "check input files and output path"
        print("TAILNET FAILED", reason, file=sys.stderr)
        sys.exit(2)
