"""Exercise real invitations through the local mail transport. Never use real recipients."""
import os
from pathlib import Path
import re
import subprocess
import sys
import time

PLATFORM = Path(__file__).resolve().parents[1]

def directory():
    assert re.fullmatch(r"http://127\.0\.0\.1:\d+", os.getenv("READER_TEST_URL","http://127.0.0.1:8080"))
    assert not os.getenv("READER_SMTP_HOST")
    return Path(os.getenv("READER_MAIL_DIR",PLATFORM.parent/".platform/mail"))

def messages(address,kind):
    for path in sorted(directory().glob("*.txt"),key=lambda f:f.stat().st_mtime_ns,reverse=True):
        payload=path.read_text()
        if payload.startswith(address+"\n"+kind+"\n"):
            yield path.name,payload

def receive(address,kind,exclude=()):
    for _ in range(120):
        for name,body in messages(address,kind):
            if name in exclude:
                continue
            if kind in ("invite","reset"):
                return body.split("#"+kind+"=")[1].splitlines()[0]
            return re.search(r"\b\d{6}\b",body).group()
        time.sleep(.1)
    raise AssertionError("Test mail not delivered: "+kind)

def invite(address, action="send"):
    directory()
    assert address.endswith("@example.invalid")
    before={name for name,_ in messages(address,"invite")}
    subprocess.run([sys.executable,"-B",str(PLATFORM/"invite.py"),action,address],
                   check=True,stdout=subprocess.DEVNULL)
    if action=="send":
        return receive(address,"invite",before)

def registration(client,data):
    email=data["email"].lower()
    token=invite(email)
    before={name for name,_ in messages(email,"join")}
    challenge=client.request("POST","/auth/code",dict(token=token))
    code=receive(email,"join",before)
    proof=client.request("POST","/auth/prove",dict(token=token,**challenge,code=code))
    return dict(token=token,**proof,password=data["password"],displayName=data["displayName"])

if __name__=="__main__":
    # Only the child test process reads these synthetic credentials via its private pipe.
    kind,address=sys.argv[1:]
    assert address.endswith("@example.invalid")
    print(invite(address) if kind=="invite" else receive(address,kind))
