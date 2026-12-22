"""Run with the Agent venv. Uses synthetic credentials, loopback sockets and a model double."""
from contextlib import contextmanager
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile
import threading
import time
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "platform"))
from agent.service_security import ServiceAccess
import dev


def key():
    return secrets.token_hex(32)


def preflight(config, error=None):
    result = subprocess.run([sys.executable, "-B", "-m", "agent.service_security", "preflight"],
                            cwd=ROOT, env=config, capture_output=True, text=True, timeout=10)
    output = result.stdout + result.stderr
    assert result.returncode == (2 if error else 0), (error, result.returncode)
    assert (error or "AGENT PREFLIGHT OK") in output and "Traceback" not in output
    assert "canary" not in output
    assert all(value not in output for name,value in config.items()
               if name.endswith(("_TOKEN","_KEY","_PREVIOUS","_PASSWORD")) and len(value)>=12)


def configuration(env):
    preflight(env)
    preflight({"READER_AGENT_TOKEN":key()})
    preflight({"READER_AGENT_TOKEN":key(), "READER_JAVA_URL":"http://127.0.0.1:8080/"})
    preflight(dict(env,READER_AGENT_URL="https://127.0.0.1:8101"), "READER_AGENT_URL")
    preflight(dict(env,READER_AGENT_URL="http://127.0.0.1:8102"), "READER_AGENT_URL")
    for name in ("READER_JAVA_URL","READER_AGENT_TOKEN","READER_CALLBACK_TOKEN"):
        preflight({k:v for k,v in env.items() if k!=name}, name)
    for name in ("READER_DB_PASSWORD","READER_SECURITY_KEY","READER_PROXY_TOKEN", "READER_ADMIN_PROXY_TOKEN","READER_ADMIN_KEY",
                 "READER_CALLBACK_TOKEN_PREVIOUS","READER_SMTP_PASSWORD"):
        preflight({**env, name:key()}, name)
    for url in ("http://canary.invalid:8080", "http://127.0.0.1:8080/path", "http://127.0.0.1:0"):
        preflight(dict(env,READER_JAVA_URL=url), "READER_JAVA_URL")
    preflight(dict(env,READER_CALLBACK_TOKEN=env["READER_AGENT_TOKEN"]), "READER_CALLBACK_TOKEN")
    preflight(dict(env,DEEPSEEK_API_KEY=env["READER_AGENT_TOKEN"]), "READER_AGENT_TOKEN")
    preflight(dict(env,READER_AGENT_TOKEN_PREVIOUS=env["READER_CALLBACK_TOKEN"]), "READER_AGENT_TOKEN_PREVIOUS")
    for deadline in ("", "1", "canary", str(int(time.time())+90000)):
        preflight(dict(env,READER_AGENT_TOKEN_PREVIOUS_UNTIL=deadline), "READER_AGENT_TOKEN_PREVIOUS_UNTIL")
    with tempfile.TemporaryDirectory() as directory, patch.object(dev, "RUNTIME", Path(directory)):
        original = dict(root=key(), reader=key(), agent=key(), admin=key(), security=key())
        path = Path(directory)/"development.json"
        path.write_text(json.dumps(original))
        for running_pid in ("app.pid", "agent.pid"):
            with patch.object(dev, "live", side_effect=lambda f,_: f.name==running_pid):
                try:
                    dev.credentials()
                except RuntimeError as error:
                    assert "dev.py stop" in str(error)
                else:
                    raise AssertionError("upgraded one live process")
                assert json.loads(path.read_text())==original
        config = dev.credentials()
        assert all(config[k]==v for k,v in original.items()) and config==dev.credentials()
        assert config["callback"] not in original.values()
        with patch.dict(os.environ, dict(READER_SMTP_PASSWORD=key(), READER_ADMIN_KEY=key(),
                                       READER_PROXY_TOKEN=key(), READER_ADMIN_PROXY_TOKEN=key(), DEEPSEEK_API_KEY=key(),
                                       READER_AGENT_URL="http://127.0.0.1:8101"), clear=True):
            agent,java = dev.agent_environment(config),dev.java_environment(config)
            assert "DEEPSEEK_API_KEY" not in java and "DEEPSEEK_API_KEY" in agent
            assert not any(k in agent for k in ("READER_ADMIN_KEY","READER_SECURITY_KEY","READER_DB_PASSWORD",
                                                "READER_PROXY_TOKEN", "READER_ADMIN_PROXY_TOKEN","READER_SMTP_PASSWORD"))
            assert "READER_ADMIN_PROXY_TOKEN" not in java and "READER_PROXY_TOKEN" not in java
            assert java["READER_CALLBACK_TOKEN"]==agent["READER_CALLBACK_TOKEN"]!=java["READER_AGENT_TOKEN"]
            assert java["READER_AGENT_URL"]==agent["READER_AGENT_URL"]
            os.environ["READER_AGENT_URL"]="https://127.0.0.1:8101"
            with patch.object(dev,"live",side_effect=AssertionError("started with mismatched endpoint")):
                try:
                    dev.start()
                except RuntimeError as error:
                    assert "READER_AGENT_URL" in str(error)
                else:
                    raise AssertionError("accepted mismatched endpoint")


@contextmanager
def running(app):
    import uvicorn
    with socket.socket() as sock:
        sock.bind(("127.0.0.1",0))
        port = sock.getsockname()[1]
        server = uvicorn.Server(uvicorn.Config(app, access_log=False, proxy_headers=False, log_level="error"))
        thread = threading.Thread(target=server.run,kwargs={"sockets":[sock]},daemon=True)
        thread.start()
        try:
            for _ in range(200):
                if server.started:
                    break
                time.sleep(.02)
            assert server.started
            yield port
        finally:
            server.should_exit = True
            thread.join(timeout=8)
            assert not thread.is_alive()


def exercise(env):
    from agent import server, document_tools
    from explanation import ModelError, api_key
    current,old,callback = (env[name] for name in
                            ("READER_AGENT_TOKEN","READER_AGENT_TOKEN_PREVIOUS","READER_CALLBACK_TOKEN"))
    with patch("explanation.KEY_FILE") as local:
        try:
            api_key()
        except ModelError:
            pass
        else:
            raise AssertionError("unexpected model key")
        local.is_file.assert_not_called()
    with running(server.app) as port:
        def call(status, path="/health", token=current, headers=None, body=b"canary", duplicate=False):
            conn = HTTPConnection("127.0.0.1",port,timeout=8)
            try:
                headers = headers or {}
                conn.putrequest("GET" if path=="/health" else "POST",path,skip_host="Host" in headers)
                if token:
                    conn.putheader("Authorization","Bearer "+token)
                    if duplicate:
                        conn.putheader("Authorization","Bearer "+token)
                for k,v in headers.items():
                    conn.putheader(k,v)
                if path=="/health":
                    body = b""
                conn.putheader("Content-Type","application/json")
                conn.putheader("Content-Length",str(len(body)))
                conn.endheaders(body)
                response = conn.getresponse()
                data = response.read().decode()
                assert response.status==status, (path,status,response.status)
                assert not any(s in data+str(response.headers) for s in (current,old,callback,"canary"))
                return data
            finally:
                conn.close()

        for path in ("/health","/parse","/answer","/answer/stream","/title"):
            call(401,path,token=None)
            call(401,path,token=callback)
            call(401,path,duplicate=True)
        for name in ("Origin","Referer","Cookie","Forwarded","X-Forwarded-For","X-Reader-Proxy-Token",
                     "Sec-Fetch-Site","Host"):
            call(403,headers={name:"canary"})
        call(200)
        call(200,token=old)
        call(422,"/answer")
        question = json.dumps(dict(context_id="0"*64,document=dict(characters=1,paragraphs=1),
                                   question="canary")).encode()
        with patch.object(server,"answer_reading_question",return_value=dict(context_mode="test",numbers=[])) as model:
            call(200,"/answer",body=question)
            assert "event: result" in call(200,"/answer/stream",token=old,body=question)
            assert model.call_count==2 and all(c.args[1]==callback for c in model.call_args_list)
            assert model.call_args.args[0].document.sections == []
            payload = json.loads(question)
            payload["document"].update(title="sample.md", sections=["opening", "closing"])
            call(200, "/answer", body=json.dumps(payload).encode())
            assert model.call_args.args[0].document.sections == ["opening", "closing"]
            payload["document"]["sections"] = ["a"*61]
            call(422, "/answer", body=json.dumps(payload).encode())
        with patch.object(server,"summarize_title",return_value="sample"):
            call(200,"/title",body=b'[{"question":"q","answer":"a"}]')
        with patch.object(server.subprocess,"run",return_value=subprocess.CompletedProcess([],0,b"{}")) as parse:
            server.parse_file(Path("synthetic.md"),"md")
            assert not set(parse.call_args.kwargs["env"]).intersection(env.keys() - {"PATH","LANG","TMPDIR"})
        # Advance just the Agent credential clock. No process restart at the cutoff.
        with patch("agent.service_security.time") as clock:
            clock.time.return_value = server.access.until
            call(401,token=old)
            call(200)
        with patch.object(server,"access",ServiceAccess({"READER_AGENT_TOKEN":current})):
            call(200,token=None)
            call(401,token=old)

    seen = []
    class Redirect(BaseHTTPRequestHandler):
        def log_message(self,*args):
            pass
        def do_POST(self):
            seen.append((self.path,self.headers.get("Authorization")=="Bearer "+callback))
            self.send_response(302)
            self.send_header("Location","/other")
            self.end_headers()
        do_GET = do_POST
    with ThreadingHTTPServer(("127.0.0.1",0),Redirect) as peer:
        thread = threading.Thread(target=peer.serve_forever,daemon=True)
        thread.start()
        try:
            with patch.object(document_tools,"JAVA_URL",f"http://127.0.0.1:{peer.server_port}"):
                try:
                    document_tools.DocumentTools("0"*64,callback).call("list_sections",{})
                except ModelError:
                    pass
                else:
                    raise AssertionError("redirect accepted")
            assert seen==[("/api/internal/reader-tools",True)]
        finally:
            peer.shutdown()
            thread.join()


if __name__ == "__main__":
    env = dict(READER_MODE="production", READER_JAVA_URL="http://127.0.0.1:8080", READER_AI_TRACE="false",
               READER_AGENT_TOKEN=key(), READER_CALLBACK_TOKEN=key(), READER_AGENT_TOKEN_PREVIOUS=key(),
               READER_AGENT_TOKEN_PREVIOUS_UNTIL=str(int(time.time())+300), AGENT_ENGINE="legacy")
    configuration(env)
    with patch.dict(os.environ,env,clear=True):
        exercise(env)
    print("Agent preflight, local migration, authentication, credential expiry, callback and parser isolation passed")
