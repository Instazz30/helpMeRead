"""Two accounts compete for a single site attempt on a disposable MySQL and mock Agent."""
from concurrent.futures import ThreadPoolExecutor
from http.server import ThreadingHTTPServer
import os
import re
import threading
from urllib.parse import urlsplit

from account_security import Agent, configure, sql
from integration import sample_password, Client
from reading_progress import snapshot
from account_recovery import new_email
from test_mail import directory

def run():
    configure()
    directory()
    assert os.environ["READER_MODE"]=="test"
    assert os.environ["READER_AI_SITE_ATTEMPTS"]=="1" and int(os.environ["READER_AI_DAILY"])>1
    for name in ("READER_TEST_PARSER","READER_AGENT_URL"):
        assert re.fullmatch(r"http://127\.0\.0\.1:\d+", os.environ[name])
    port = urlsplit(os.environ["READER_AGENT_URL"]).port
    assert sql("SELECT COUNT(*) FROM ai_requests")=="0"
    with ThreadingHTTPServer(("127.0.0.1",port),Agent) as mock:
        threading.Thread(target=mock.serve_forever,daemon=True).start()
        calls = []
        for _ in range(2):
            client = Client()
            email, password = new_email(), sample_password()
            client.register(dict(email=email,password=password,displayName="额度测试"))
            client.login(email,password)
            doc = client.upload("sample.md",b"# Test\n\nIsolated sample")["id"]
            calls.append((client,doc,snapshot(client,doc)["parse_id"]))
        def ask(call):
            client,doc,parse = call
            return client.request("POST",f"/documents/{doc}/reader/ask",
                                  dict(parse_id=parse,question="control"),status=(200,429))
        with ThreadPoolExecutor(2) as pool:
            results = list(pool.map(ask,calls))
        assert sum(r.get("explanation")=="model-result" for r in results)==1
        assert sum("error" in r for r in results)==1
        assert sql("SELECT COUNT(*),SUM(finished) FROM ai_requests")=="1\t1"
        mock.shutdown()
    print("Two users racing for one site-wide AI attempt, no stranded reservations OK")

if __name__=="__main__":
    run()
