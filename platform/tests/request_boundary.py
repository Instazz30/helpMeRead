"""Run only on a fresh loopback hmrstage* instance with synthetic credentials."""
import hashlib
import hmac
import http.client
import json
import os
import time
from urllib.parse import urlsplit
from account_security import configure, sql


def main():
    configure()
    local = os.environ["READER_TEST_URL"]
    site = os.environ["READER_PUBLIC_URL"]
    production = os.getenv("READER_MODE") == "production"
    assert (production and urlsplit(site).hostname=="example.invalid") or (not production and site==local)
    assert sql("SELECT COUNT(*) FROM security_limits") == "0", "Use a fresh test database"
    proxy = {"Host": urlsplit(site).netloc, "X-Forwarded-Proto": "https",
             "X-Forwarded-For": "192.0.2.1", "X-Reader-Proxy-Token": os.environ["READER_PROXY_TOKEN"]} if production else {}
    csrf_path = "/api/v1/auth/csrf"
    tools = "/api/internal/reader-tools"

    def call(status, path=csrf_path, *, method="GET", headers=proxy, duplicate=None, code=None):
        conn = http.client.HTTPConnection("127.0.0.1", urlsplit(local).port, timeout=8)
        try:
            conn.putrequest(method, path, skip_host="Host" in headers)
            for k,v in headers.items():
                conn.putheader(k, v)
            if duplicate:
                conn.putheader(duplicate, headers[duplicate])
            body = b'{"token":"synthetic"}' if method=="POST" else b""
            if path==tools:
                body = json.dumps(dict(context_id="0"*64, tool="list_sections", arguments={})).encode()
            if body:
                conn.putheader("Content-Type","application/json")
                conn.putheader("Content-Length",str(len(body)))
            conn.endheaders(body)
            response = conn.getresponse()
            data = response.read()
            assert response.status==status, (path,method,code,response.status)
            if production:
                for name in ("READER_PROXY_TOKEN","READER_ADMIN_PROXY_TOKEN"):
                    token = os.getenv(name)
                    if token:
                        assert token not in str(response.headers) and token.encode() not in data
            assert response.getheader("X-Frame-Options")=="DENY"
            assert response.getheader("X-Content-Type-Options")=="nosniff"
            if response.getheader("X-Robots-Tag")=="noindex, nofollow":
                assert response.getheader("Referrer-Policy")=="no-referrer"
                assert "no-store" in response.getheader("Cache-Control")
            else:
                assert response.getheader("Referrer-Policy")=="same-origin"
            assert response.getheader("Cross-Origin-Opener-Policy")=="same-origin"
            assert "camera=()" in response.getheader("Permissions-Policy")
            assert not response.getheader("Access-Control-Allow-Origin")
            if code:
                assert json.loads(data)["code"]==code
                if code!="CSRF":
                    assert not response.getheader("Set-Cookie")
            if path.startswith("/api/"):
                assert "no-store" in response.getheader("Cache-Control")
            return response.headers, data
        finally:
            conn.close()

    if production:
        call(403, headers={}, code="PROXY")
        for field in ("X-Forwarded-For","X-Forwarded-Proto","X-Reader-Proxy-Token"):
            call(403, headers={k:v for k,v in proxy.items() if k!=field}, code="PROXY")
            call(403, duplicate=field, code="PROXY")
        for k,v in [("X-Forwarded-For","192.0.2.1, 192.0.2.2"), ("X-Forwarded-For","localhost"),
                    ("X-Forwarded-For","999.0.0.1"), ("X-Forwarded-For","192.0.2.01"),
                    ("X-Forwarded-For","fe80::1%1"), ("X-Forwarded-For","192.0.2.1:123"),
                    ("X-Forwarded-Proto","http"), ("X-Forwarded-Proto","https,http"),
                    ("X-Reader-Proxy-Token","incorrect"), ("X-Forwarded-Host","example.invalid"),
                    ("Forwarded","proto=https"), ("X-Real-IP","192.0.2.1")]:
            call(403, headers={**proxy,k:v}, code="PROXY")
        call(403, tools, method="POST", headers={**proxy, "Authorization":"Bearer "+os.environ["READER_CALLBACK_TOKEN"]},
             code="PROXY")
        for path in ("/admin","/api/admin","/api/v1/admin","/api/v1/admin/membership",
                     "/api/v1/admin/action","/api/v1/admin/unknown","/api/v1/unclassified"):
            call(403,path,code="ENTRY_FORBIDDEN")
        call(403,"/api/v1/admin/action",method="POST",code="ENTRY_FORBIDDEN",
             headers={**proxy,"Origin":site,"X-Reader-Entry":"admin","X-Forwarded-For":"127.0.0.1"})
        for path in ("/console/console.js","/console/console.css","/private-ui/index.html",
                     "/local-ui/home.js","/console/console.js.map"):
            call(403,path,code="ENTRY_FORBIDDEN")
        for path in ("/assets/home.js","/react-build/library.js","/assets/account.css"):
            _,body=call(200,path)
            assert b"/admin/action" not in body and b".desk-tabs" not in body
        private_site = os.getenv("READER_ADMIN_URL","https://admin.example.invalid")
        assert urlsplit(private_site).hostname=="admin.example.invalid"
        private = {**proxy,"Host":urlsplit(private_site).netloc,
                   "X-Reader-Proxy-Token":os.getenv("READER_ADMIN_PROXY_TOKEN","unused")}
        if os.environ["READER_ADMIN_ENABLED"]=="true":
            for a,b in ((private,proxy),(proxy,private)):
                call(403,headers={**a,"Host":b["Host"]},code="PROXY")
                for name in ("Origin","Referer"):
                    call(403,headers={**a,name:"https://"+b["Host"]},code="REQUEST_ORIGIN")
            call(403,headers=private,duplicate="X-Reader-Proxy-Token",code="PROXY")
            call(403,headers={**private,"Host":"admin.example.invalid:1"},code="HOST")
            call(403,tools,method="POST",headers=private,code="PROXY")
            call(403,"/api/v1/admin/action",method="POST",headers=private,code="REQUEST_ORIGIN")
            for path in ("/index.html","/library.html","/read/1","/react-build/library.js","/api/v1/me",
                         "/assets/account.css","/assets/home.js","/console/console.js.map","/console/index.html",
                         "/api/v1/me/security","/api/v1/documents","/api/v1/folders","/api/v1/learning/week",
                         "/api/v1/admin/action","/api/v1/admin/membership/","/api/v1/admin/future"):
                call(403,path,headers=private,code="ENTRY_FORBIDDEN")
            for path in ("/api/v1/auth/register","/api/v1/auth/reset","/api/v1/auth/invite",
                         "/api/v1/documents","/api/v1/admin/membership","/api/v1/admin/action/"):
                call(403,path,method="POST",headers={**private,"Origin":private_site},code="ENTRY_FORBIDDEN")
            call(401,"/api/v1/admin/membership",headers=private)
            for path,kind,marker in (("/","text/html",b"/console/console.js"),
                                     ("/console/console.js","text/javascript",b"/admin/action"),
                                     ("/console/console.css","text/css",b".desk-tabs")):
                h,body=call(200,path,headers=private)
                assert h["Content-Type"].startswith(kind) and marker in body
                assert "no-store" in h["Cache-Control"] and h["X-Robots-Tag"]=="noindex, nofollow"
                assert "unsafe-inline" not in h["Content-Security-Policy"]
                assert "form-action 'none'" in h["Content-Security-Policy"]
                assert not h.get("Set-Cookie")
                call(403,path,method="POST",headers={**private,"Origin":private_site},code="ENTRY_FORBIDDEN")
            call(403,"/console/console.js",method="HEAD",headers=private)
        else:
            for path in (csrf_path,"/","/console/console.js","/console/console.css"):
                call(403,path,headers=private,code="HOST")
    else:
        for path,marker in (("/assets/home.js",b"/admin/action"),("/react-build/library.js",b"/admin/action"),
                            ("/assets/account.css",b".desk-tabs")):
            assert marker in call(200,path)[1]
        call(403,headers={"X-Forwarded-Proto":"https"},code="PROXY")
        call(403,headers={"X-Forwarded-For":"192.0.2.1"},code="PROXY")
    call(403,headers={**proxy,"Host":"wrong.invalid"},code="HOST")
    call(401,tools,method="POST",headers={})
    if os.getenv("READER_CALLBACK_TOKEN"):
        def callback(token, status, duplicate=None):
            call(status,tools,method="POST",headers={"Authorization":"Bearer "+token},duplicate=duplicate)
        callback(os.environ["READER_AGENT_TOKEN"],401)
        callback(os.environ["READER_CALLBACK_TOKEN"],401,"Authorization")
        callback(os.environ["READER_CALLBACK_TOKEN"],404)
        if os.getenv("READER_TEST_ROTATION")=="1":
            old = os.environ["READER_CALLBACK_TOKEN_PREVIOUS"]
            end = int(os.environ["READER_CALLBACK_TOKEN_PREVIOUS_UNTIL"])
            assert 0 < end-time.time() <= 60
            callback(old,404)
            time.sleep(max(0,end-time.time()+0.1))
            callback(old,401)
            callback(os.environ["READER_CALLBACK_TOKEN"],404)
    call(403,tools,method="POST",headers={"Origin":site},code="REQUEST_ORIGIN")
    call(403,tools,method="POST",headers={"Referer":site+"/"},code="REQUEST_ORIGIN")
    call(403,tools+"?test=1",method="POST",headers={},code="REQUEST_ORIGIN")
    call(403,headers={**proxy,"Sec-Fetch-Site":"cross-site"},code="REQUEST_ORIGIN")
    call(403,method="OPTIONS",headers={**proxy,"Origin":"https://wrong.invalid"},code="REQUEST_ORIGIN")
    assert sql("SELECT COUNT(*) FROM SPRING_SESSION")=="0"

    home,_ = call(200,"/",headers={**proxy,"Referer":"https://other.invalid/","Sec-Fetch-Site":"cross-site"})
    for directive in ("frame-ancestors 'none'","form-action 'self'","base-uri 'none'","connect-src 'self'"):
        assert directive in home["Content-Security-Policy"]
    assert home["Cross-Origin-Resource-Policy"]=="same-origin"
    assert home["Strict-Transport-Security"]==("max-age=86400" if production else None)
    redirect,_ = call(302,"/library.html")
    assert redirect["Location"]=="/?returnTo=%2Flibrary.html"
    headers,data = call(200)
    cookie = headers["Set-Cookie"]
    assert ("Secure" in cookie)==production and "HttpOnly" in cookie and "SameSite=Lax" in cookie
    csrf = json.loads(data)
    post = {**proxy, "Cookie":cookie.split(";")[0], "Origin":site, "Referer":site+"/",
            "Sec-Fetch-Site":"same-origin", csrf["headerName"]:csrf["token"]}
    invite = "/api/v1/auth/invite"
    for k,v in [("Origin","null"),("Origin",site+"/"),("Origin","https://wrong.invalid"),
                ("Referer","https://wrong.invalid/"),("Referer","broken"),("Sec-Fetch-Site","same-site"),
                ("Sec-Fetch-Site","cross-site")]:
        call(403,invite,method="POST",headers={**post,k:v},code="REQUEST_ORIGIN")
    call(403,invite,method="POST",headers=post,duplicate="Origin",code="PROXY")
    no_origin = {k:v for k,v in post.items() if k!="Origin"}
    if production:
        call(403,invite,method="POST",headers=no_origin,code="REQUEST_ORIGIN")
    call(403,invite,method="POST",headers={k:v for k,v in post.items() if k!=csrf["headerName"]},code="CSRF")
    assert sql("SELECT COUNT(*) FROM security_limits")=="0"
    if production and urlsplit(site).port in (None,443):
        call(200,headers={**proxy,"Host":"example.invalid","Origin":"https://example.invalid"})
        call(200,headers={**proxy,"Host":"example.invalid:443","Origin":"https://example.invalid:443"})
    # A synthetic invalid invitation reaches the handler without sending mail.
    call(400,invite,method="POST",headers=post)
    if production:
        if os.environ["READER_ADMIN_ENABLED"]=="true":
            private_headers,_ = call(200,headers={**private,"Origin":private_site})
            assert private_headers["Strict-Transport-Security"]=="max-age=86400"
            assert "Secure" in private_headers["Set-Cookie"] and "Domain=" not in private_headers["Set-Cookie"]
            assert private_headers["Set-Cookie"].startswith("__Host-HMR_ADMIN_SESSION=")
            assert "SameSite=Strict" in private_headers["Set-Cookie"]
            assert "Max-Age=" not in private_headers["Set-Cookie"]
            assert headers["Set-Cookie"].startswith("HMR_SESSION=")
            for a,b in ((private,headers),(proxy,private_headers)):
                call(403,headers={**a,"Cookie":b["Set-Cookie"].split(";")[0]},code="ENTRY_SESSION")
        for addr in ("2001:db8::2","2001:0db8:0:0:0:0:0:2"):
            call(400,invite,method="POST",headers={**post,"X-Forwarded-For":addr})
        for address, count in [("192.0.2.1","1"), ("2001:db8:0:0:0:0:0:2","2")]:
            bucket = hmac.new(bytes.fromhex(os.environ["READER_SECURITY_KEY"]),
                              ("limit\nsource:"+address).encode(),hashlib.sha256).hexdigest()
            assert sql(f"SELECT attempts FROM security_limits WHERE bucket='{bucket}'")==count
    else:
        call(400,invite,method="POST",headers=no_origin)
    call(200,"/api/v1/auth/logout",method="POST",headers=post)
    print("Request boundary passed", "production" if production else "local")


if __name__ == "__main__":
    main()
