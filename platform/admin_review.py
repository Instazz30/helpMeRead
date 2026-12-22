"""Offline, detached approvals for one short-lived deployment decision."""
import base64
import json
import os
from pathlib import Path
import subprocess
import tempfile
from uuid import UUID


NAMESPACE = "helpmeread-admin-v1"


def unique_fields(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("重复字段")
    return fields


def roster():
    source = Path(os.environ.get("READER_ADMIN_REVIEWERS", ""))
    if (not source.is_absolute() or source.is_symlink() or not source.is_file()
            or source.stat().st_mode & 0o022):
        raise ValueError("请配置受保护的复核人公钥名册")
    records = json.loads(source.read_text(encoding="utf-8"), object_pairs_hook=unique_fields)
    if not isinstance(records, dict) or len(records) < 2:
        raise ValueError("需要至少两位授权复核人")
    keys = {}
    for name, line in records.items():
        if str(UUID(name)) != name or not isinstance(line, str):
            raise ValueError("复核人配置无效")
        parts = line.split()
        if len(parts) < 2 or parts[0] != "ssh-ed25519":
            raise ValueError("请使用独立的 SSH Ed25519 签名公钥")
        blob = base64.b64decode(parts[1], validate=True)
        if len(blob) != 51 or not blob.startswith(b"\0\0\0\x0bssh-ed25519\0\0\0 "):
            raise ValueError("签名公钥格式无效")
        keys[name] = base64.b64encode(blob).decode("ascii")
    if len(set(keys.values())) != len(keys):
        raise ValueError("复核人不能共用签名公钥")
    return keys


def verify(payload, target, approvals):
    if len(approvals) != 2:
        raise ValueError("需要两份独立复核签名")
    names = [str(UUID(name)) for name, _ in approvals]
    keys = roster()
    if len({target, *names}) != 3 or not all(name in keys for name in names):
        raise ValueError("需要两名不同且非当事人的授权复核人")
    with tempfile.TemporaryDirectory() as work:
        allowed = Path(work)/"signers"
        signature = Path(work)/"approval.sig"
        for name, (_, signed) in zip(names, approvals):
            allowed.write_text(f"{name} ssh-ed25519 {keys[name]}\n", encoding="ascii")
            signature.write_bytes(signed)
            check = subprocess.run(["ssh-keygen", "-Y", "verify", "-n", NAMESPACE, "-f", str(allowed),
                                    "-I", name, "-s", str(signature)], input=payload,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            if check.returncode:
                raise ValueError("复核签名未通过，请核对申请原件及签名人")
    return names
