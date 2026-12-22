"""Run the private console with real Spring sessions and an isolated two-host TLS proxy."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import http.client
import json
import os
from pathlib import Path
import ssl
import subprocess
import tempfile
import threading
from urllib.parse import urlsplit

from entry_boundary import main


def browser(env, staff, reader, root):
    public, private = env["READER_PUBLIC_URL"],env["READER_ADMIN_URL"]
    assert public=="https://example.invalid" and private=="https://admin.example.invalid:9443"
    sites = {"example.invalid:443":(public,env["READER_PROXY_TOKEN"]),
             "admin.example.invalid:9443":(private,env["READER_ADMIN_PROXY_TOKEN"])}
    cert, key = root/"test.crt", root/"test.key"
    subprocess.run(["openssl","req","-x509","-newkey","rsa:2048","-nodes","-days","1","-keyout",key,
                    "-out",cert,"-subj","/CN=example.invalid","-addext",
                    "subjectAltName=DNS:example.invalid,DNS:admin.example.invalid"],
                   check=True,stderr=subprocess.DEVNULL)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(cert,key)

    class TLS(BaseHTTPRequestHandler):
        def log_message(self,*args):
            pass

        def do_GET(self):
            origin, token = sites[self.server.tunnel]
            if self.headers.get("Host") != urlsplit(origin).netloc or not self.path.startswith("/"):
                return self.send_error(403)
            headers = {k:v for k,v in self.headers.items() if k.lower() in {
                "host","cookie","sec-fetch-site","origin","referer","content-type","x-csrf-token",
                "accept","user-agent","x-reader-account","idempotency-key"}}
            headers.update({"X-Forwarded-Proto":"https","X-Forwarded-For":"192.0.2.90","X-Reader-Proxy-Token":token})
            conn = http.client.HTTPConnection("127.0.0.1",int(env["READER_PORT"]),timeout=10)
            try:
                conn.request(self.command,self.path,self.rfile.read(int(self.headers.get("Content-Length",0))),headers)
                response = conn.getresponse()
                data = response.read()
                self.send_response(response.status)
                for k,v in response.getheaders():
                    if k.lower() not in ("transfer-encoding","connection","content-length","date","server"):
                        self.send_header(k,v)
                self.send_header("Content-Length",str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            finally:
                conn.close()
        do_POST=do_GET

    class Proxy(BaseHTTPRequestHandler):
        def log_message(self,*args):
            pass

        def do_CONNECT(self):
            if self.path not in sites:
                return self.send_error(403)
            self.send_response_only(200)
            self.end_headers()
            self.tunnel=self.path
            try:
                with ctx.wrap_socket(self.connection,server_side=True) as conn:
                    TLS(conn,self.client_address,self)
            except (ssl.SSLError, ConnectionError):
                pass

    with ThreadingHTTPServer(("127.0.0.1",0),Proxy) as proxy:
        threading.Thread(target=proxy.serve_forever,daemon=True).start()
        try:
            data = dict(public=public,private=private,proxy="http://127.0.0.1:"+str(proxy.server_port),
                        email=staff.email,password=staff.password,secret=staff.secret,reader=reader.number,
                        ordinary=reader.email,ordinaryPassword=reader.password)
            runtime={k:os.environ[k] for k in ("HOME","PATH","NODE_PATH","PLAYWRIGHT_BROWSERS_PATH",
                    "READER_TEST_CHROME","READER_SCREENSHOT_DIR","TMPDIR") if k in os.environ}
            subprocess.run(["node",str(Path(__file__).with_suffix(".cjs"))],check=True,env=runtime,
                           input=json.dumps(data),text=True,timeout=85)
        finally:
            proxy.shutdown()


if __name__=="__main__":
    with tempfile.TemporaryDirectory() as work:
        main(Path(work).resolve(),browser)
