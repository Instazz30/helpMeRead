"""Agent process configuration. Only the receiving service gets a previous credential."""
import argparse
import hmac
import os
from pathlib import Path
import re
import sys
import time


class ServiceAccess:
    def __init__(self, env):
        self.mode = env.get("READER_MODE", "development")
        if self.mode not in ("development", "test", "production"):
            raise ValueError("READER_MODE must be development, test or production")
        self.production = self.mode == "production"
        if self.production:
            for name in ("READER_DB_PASSWORD", "READER_SECURITY_KEY", "READER_ADMIN_KEY",
                         "READER_PROXY_TOKEN", "READER_ADMIN_PROXY_TOKEN", "READER_SMTP_PASSWORD", "READER_CALLBACK_TOKEN_PREVIOUS",
                         "READER_CALLBACK_TOKEN_PREVIOUS_UNTIL", "MYSQL_PWD", "SPRING_DATASOURCE_PASSWORD"):
                if name in env:
                    raise ValueError(f"{name} must not be injected into Agent")
            if env.get("READER_AI_TRACE", "true").lower() not in ("false", "off", "0"):
                directory = Path(env.get("READER_AI_TRACE_DIR", ""))
                if not directory.is_absolute() or directory.is_symlink() or not directory.is_dir():
                    raise ValueError("Set READER_AI_TRACE=false or provide an absolute READER_AI_TRACE_DIR")

        default = "" if self.production else "http://127.0.0.1:8080"
        url = env.get("READER_JAVA_URL", default)
        if not self.production:
            url = url.rstrip("/")
        match = re.fullmatch(r"https?://127\.0\.0\.1:([1-9][0-9]{0,4})", url)
        if not match or int(match[1]) > 65535:
            raise ValueError("READER_JAVA_URL must be a loopback HTTP(S) origin with an explicit port")
        self.java_port = int(match[1])

        used = {env.get("DEEPSEEK_API_KEY","").strip().lower()}

        def token(name):
            value = env.get(name, "")
            if not re.fullmatch(r"[!-~]{32,}", value) or value.lower() in used:
                raise ValueError(f"{name} must be an independent credential of at least 32 visible ASCII characters")
            used.add(value.lower())
            return value

        current = token("READER_AGENT_TOKEN")
        self.current = ("Bearer " + current).encode("ascii")
        self.callback = (token("READER_CALLBACK_TOKEN") if self.production or "READER_CALLBACK_TOKEN" in env
                         else current)
        self.previous = None
        self.until = 0
        previous = "READER_AGENT_TOKEN_PREVIOUS"
        until = previous + "_UNTIL"
        if previous in env or until in env:
            if "READER_CALLBACK_TOKEN" not in env:
                raise ValueError("READER_CALLBACK_TOKEN is required during rotation")
            self.previous = ("Bearer " + token(previous)).encode("ascii")
            deadline = env.get(until, "")
            now = int(time.time())
            if not re.fullmatch(r"[0-9]{1,11}", deadline) or not now < int(deadline) <= now + 86400:
                raise ValueError(f"{until} must be a Unix timestamp within the next 24 hours")
            self.until = int(deadline)

    def accepts(self, supplied):
        return hmac.compare_digest(self.current, supplied) or (
            self.previous is not None and time.time() < self.until and hmac.compare_digest(self.previous, supplied))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("preflight", "serve"))
    parser.add_argument("--port", type=int, default=8101)
    args = parser.parse_args()
    try:
        access = ServiceAccess(os.environ)
    except ValueError as error:
        print(error, file=sys.stderr)
        return 2
    if not 1 <= args.port <= 65535 or args.port == access.java_port:
        print("Agent requires its own port", file=sys.stderr)
        return 2
    endpoint = f"http://127.0.0.1:{args.port}"
    if os.getenv("READER_AGENT_URL", endpoint) != endpoint:
        print("READER_AGENT_URL must match this HTTP loopback listener", file=sys.stderr)
        return 2
    if args.command == "preflight":
        print("AGENT PREFLIGHT OK", access.mode)
        return 0
    import uvicorn
    uvicorn.run("agent.server:app", host="127.0.0.1", port=args.port, proxy_headers=False, access_log=False)
    return 0


if __name__ == "__main__":
    sys.exit(main())
