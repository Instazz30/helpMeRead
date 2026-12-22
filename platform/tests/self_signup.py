"""Run only on an isolated hmrstage* database with local test mail."""
import os
import secrets
from account_recovery import configure, elapse, new_email, race, sql
from integration import Client
from test_mail import directory, receive, messages

def run():
    configure()
    directory()
    assert os.environ["READER_MODE"] == "test"
    client = Client()
    email = new_email()
    password = "Q7" + secrets.token_hex(3)
    post = lambda path, data, status=200: client.request("POST", "/auth/"+path, data, status=status)
    if os.environ["READER_SELF_SIGNUP"] == "false":
        assert not client.csrf.get("selfSignup")
        post("code", {"email":email}, 403)
        client.register(dict(email=email, displayName="受邀读者", password=password))
        print("Default closed, invite registration OK")
        return
    assert client.csrf.get("selfSignup") is True, "Missing public signup"
    post("code", {"email":"bad"},400)
    post("code", {"email":email,"token":"invalid"},400)
    first = post("code", {"email":email.upper()})
    otp = receive(email,"join")
    post("code", {"email":email},429)
    post("prove", dict(first,code=str((int(otp)+1)%1000000).zfill(6)),400)
    old = post("prove", dict(first,code=otp))
    post("prove", dict(first,code=otp),400)
    elapse(email)
    before = {n for n,_ in messages(email,"join")}
    fresh = post("code", {"email":email})
    code = receive(email,"join",before)
    data = dict(displayName="新读者",password=password)
    post("register", dict(data,token=first["token"],**old),400)
    post("prove", dict(fresh,token=first["token"],code=code),400)
    proof = post("prove",dict(fresh,code=code))
    form = dict(data,token=fresh["token"],**proof)
    for invalid in (password[:-1], "abcdefghijkmno", "68590417528064", "password1", "a1"*4,
                    "🌿"*5+"a1", "A8bCdEfGhIjKlMn", "Alpha9!a", "Alpha9 a", "Alpha9中文",
                    "P4"+secrets.token_hex(64)[:127]):
        post("register",dict(form,password=invalid),400)
    post("register",dict(form,token=first["token"]),400)
    try:
        sql("UPDATE admin_policy SET registration=0 WHERE singleton=1")
        post("register",form,403)
        post("code",{"email":new_email()},403)
    finally:
        sql("UPDATE admin_policy SET registration=1 WHERE singleton=1")
    race("/auth/register",form,201)
    client.login(email,password)
    me = client.request("GET","/me")
    assert me["email"]==email and me["emailVerified"]
    assert sql(f"SELECT COUNT(*) FROM libraries WHERE owner_id='{me['id']}'")=="1"
    for invalid in ("青山小溪春雨微风和明月好梦夜深", "L3"+secrets.token_hex(63), "Q7"+secrets.token_hex(6)+"x"):
        client.request("POST","/me/password",dict(password=password,next=invalid),status=400)
    next_password = "Q7"+secrets.token_hex(6)
    client.request("POST","/me/password",dict(password=password,next=next_password))
    Client().login(email,next_password)
    print("Self signup, limits, binding, resend, pause, race and login OK")

if __name__=="__main__":
    run()
