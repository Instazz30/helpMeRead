"""Synthetic reviewers only. Exercise the same signature checks as the offline command."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
from uuid import UUID

from account_security import configure
import admin
from admin_review import NAMESPACE


_lock = threading.Lock()
_temp = None


def signer(name):
    global _temp
    configure()
    name = str(UUID(name))
    with _lock:
        if _temp is None:
            _temp = tempfile.TemporaryDirectory()
        root = Path(_temp.name)
        roster = root/"reviewers.json"
        path = root/name
        if not path.exists():
            subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "test", "-f", path],
                           check=True, stdin=subprocess.DEVNULL)
            keys = json.loads(roster.read_text()) if roster.exists() else {}
            keys[name] = path.with_suffix(".pub").read_text().strip()
            pending = root/"new.json"
            pending.write_text(json.dumps(keys))
            pending.chmod(0o600)
            pending.replace(roster)
        os.environ["READER_ADMIN_REVIEWERS"] = str(roster)
        return path


def sign(payload, name):
    signature = subprocess.check_output(["ssh-keygen", "-Y", "sign", "-q", "-f", signer(name),
                                         "-n", NAMESPACE], input=payload)
    return name, signature


def operate(action, user, reviewers=()):
    configure()
    if action == "bootstrap":
        return admin.bootstrap(user)
    payload = admin.prepare(action, user)
    return admin.apply(payload, [sign(payload, name) for name in reviewers])
