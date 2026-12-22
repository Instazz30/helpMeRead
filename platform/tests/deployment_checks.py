"""Exercise the packaged entry point with synthetic configuration and no running services."""
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys
import time
import tempfile
from unittest.mock import patch

PLATFORM = Path(__file__).resolve().parents[1]
JAR = Path(os.getenv("READER_TEST_JAR", PLATFORM / "target/reader-platform-0.1.0.jar")).resolve()
sys.path.insert(0, str(PLATFORM))
import invite


def check(root, config, *errors, args=(), command=("preflight",)):
    env = {k: os.environ[k] for k in ("PATH", "HOME", "JAVA_HOME", "LANG", "TMPDIR") if k in os.environ}
    env.update(config)
    result = subprocess.run(["java", "-jar", str(JAR), *command, *args], cwd=root,
                            env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            timeout=20, text=True)
    output = result.stdout
    for name, value in config.items():
        if name.endswith(("_KEY", "_TOKEN", "_PASSWORD")) and len(value) >= 8:
            assert value not in output, f"leaked {name}"
    assert "canary" not in output and str(root) not in output, "configuration leaked"
    assert result.returncode == (2 if errors else 0), (command, errors, result.returncode)
    if errors:
        for name in errors:
            assert name in output, f"missing diagnostic for {name}"
    else:
        assert "PREFLIGHT OK " + config.get("READER_MODE", "development") in output
    assert not any(s in output for s in ("Tomcat started", "Flyway", "HikariPool", "Exception"))


def main(root):
    key = lambda: secrets.token_hex(32)
    local = dict(READER_SECURITY_KEY=key(), READER_DB_PASSWORD=key(),
                 READER_DB_URL="jdbc:mysql://127.0.0.1:1/hmrstagepreflight"
                               "?connectionTimeZone=UTC&forceConnectionTimeZoneToSession=true",
                 READER_MAIL_DIR=str(root / "pickup"))
    check(root, dict(local, READER_MODE="canary-invalid"), "READER_MODE")
    check(root, local)
    check(root, dict(local, READER_MODE="development"))
    check(root, dict(local, READER_MODE="test"))
    check(root, dict(local, READER_SELF_SIGNUP="true"))
    check(root, dict(local, READER_SELF_SIGNUP="yes"), "READER_SELF_SIGNUP")
    check(root, dict(local, READER_AI_SITE_ATTEMPTS="-1"), "READER_AI_SITE_ATTEMPTS")
    check(root, dict(local, READER_AGENT_URL="https://canary.invalid:8101"), "READER_AGENT_URL")
    check(root, dict(local, READER_AGENT_URL="bad canary", READER_MAIL_DIR=str(JAR)),
          "READER_AGENT_URL", "READER_MAIL_DIR")
    check(root, dict(local, READER_BIND_ADDRESS="0.0.0.0"), "READER_BIND_ADDRESS")
    check(root, dict(local, READER_SMTP_HOST="canary.invalid"), "READER_MAIL_DIR")
    check(root, dict(local, READER_MODE="production"), "READER_MAIL_DIR", "READER_PUBLIC_URL",
          "READER_SECURE_COOKIE", "READER_AGENT_TOKEN", "READER_ADMIN_ENABLED",
          "READER_ADMIN_WRITES", "READER_AI_DAILY", "READER_DELETION_LEDGER", "READER_STORAGE",
          "READER_ADMIN_ALERT_DIR", "READER_APPEAL_CONTACT", "READER_DB_USER")
    assert not list(root.iterdir()), "preflight created files"

    for name in ("store", "ledger", "alerts", "traces"):
        (root / name).mkdir(mode=0o700)
    prod = dict(READER_MODE="production", READER_PROXY_TOKEN=key(), READER_DB_URL=local["READER_DB_URL"],
                READER_DB_USER="reader", READER_DB_PASSWORD=key(),
                READER_STORAGE=str(root / "store"), READER_DELETION_LEDGER=str(root / "ledger"),
                READER_ADMIN_ALERT_DIR=str(root / "alerts"), READER_SECURITY_KEY=key(),
                READER_PUBLIC_URL="https://canary.invalid", READER_SECURE_COOKIE="true",
                READER_ADMIN_URL="https://admin.canary.invalid:9443", READER_ADMIN_PROXY_TOKEN=key(),
                READER_SMTP_HOST="mail.canary.invalid", READER_SMTP_USER="canary-user",
                READER_SMTP_PASSWORD=key(), READER_SMTP_FROM="sender@canary.invalid",
                READER_ADMIN_ENABLED="true", READER_ADMIN_WRITES="false", READER_ADMIN_KEY=key(),
                READER_AI_DAILY="0", READER_AI_TRACE="false", READER_AGENT_TOKEN=key(), READER_CALLBACK_TOKEN=key(),
                READER_AGENT_URL="http://127.0.0.1:8101", READER_APPEAL_CONTACT="review@canary.invalid")
    check(root, prod)
    public_only = {k:v for k,v in prod.items() if k not in ("READER_ADMIN_URL","READER_ADMIN_PROXY_TOKEN")}
    for command in (("preflight",), ()):
        check(root, public_only, "READER_ADMIN_URL", "READER_ADMIN_PROXY_TOKEN", command=command)
    check(root, prod, "READER_ADMIN_ENABLED","READER_ADMIN_WRITES",
          args=("--READER_ADMIN_ENABLED=false","--READER_ADMIN_WRITES=true"))
    check(root, dict(public_only, READER_ADMIN_ENABLED="false"))
    for field in ("READER_ADMIN_URL","READER_ADMIN_PROXY_TOKEN"):
        check(root, {k:v for k,v in prod.items() if k!=field}, field)
        check(root, dict(public_only, READER_ADMIN_ENABLED="false", **{field:prod[field]}),
              "READER_ADMIN_PROXY_TOKEN" if field=="READER_ADMIN_URL" else "READER_ADMIN_URL")
    for site in ("https://CANARY.invalid:8443", "http://admin.canary.invalid", "https://127.0.0.1",
                 "https://admin.canary.invalid/path", "https://admin.canary.invalid?x=1"):
        check(root, dict(prod, READER_ADMIN_URL=site), "READER_ADMIN_URL")
    check(root, prod, "READER_ADMIN_URL","READER_ADMIN_PROXY_TOKEN","READER_PUBLIC_URL",
          args=("--READER_ADMIN_URL=https://override.invalid","--READER_ADMIN_PROXY_TOKEN="+key(),
                "--READER_PUBLIC_URL=https://override2.invalid"))
    check(root, dict(prod, READER_ADMIN_PROXY_TOKEN="canary-short"), "READER_ADMIN_PROXY_TOKEN")
    for field in ("READER_PROXY_TOKEN","READER_SECURITY_KEY","READER_ADMIN_KEY","READER_DB_PASSWORD",
                  "READER_SMTP_PASSWORD","READER_AGENT_TOKEN","READER_CALLBACK_TOKEN"):
        check(root, dict(prod, READER_ADMIN_PROXY_TOKEN=prod[field].upper()), "READER_ADMIN_PROXY_TOKEN")
    check(root, {k:v for k,v in prod.items() if k!="READER_CALLBACK_TOKEN"}, "READER_CALLBACK_TOKEN")
    check(root, dict(prod, READER_CALLBACK_TOKEN=prod["READER_AGENT_TOKEN"]), "READER_CALLBACK_TOKEN")
    check(root, dict(prod, READER_CALLBACK_TOKEN=prod["READER_PROXY_TOKEN"],
                     READER_AGENT_TOKEN=prod["READER_SMTP_PASSWORD"]), "READER_CALLBACK_TOKEN", "READER_AGENT_TOKEN")
    rotation = dict(prod, READER_CALLBACK_TOKEN_PREVIOUS=key(),
                    READER_CALLBACK_TOKEN_PREVIOUS_UNTIL=str(int(time.time())+600))
    check(root, rotation)
    check(root, dict(rotation, READER_ADMIN_PROXY_TOKEN=rotation["READER_CALLBACK_TOKEN_PREVIOUS"]),
          "READER_ADMIN_PROXY_TOKEN")
    check(root, dict(rotation, READER_CALLBACK_TOKEN_PREVIOUS=prod["READER_AGENT_TOKEN"]),
          "READER_CALLBACK_TOKEN_PREVIOUS")
    for deadline in ("", "canary-invalid", "1", str(int(time.time())+90000)):
        check(root, dict(rotation, READER_CALLBACK_TOKEN_PREVIOUS_UNTIL=deadline),
              "READER_CALLBACK_TOKEN_PREVIOUS_UNTIL")
    check(root, dict(prod, READER_CALLBACK_TOKEN_PREVIOUS_UNTIL=rotation["READER_CALLBACK_TOKEN_PREVIOUS_UNTIL"],
                     READER_AGENT_TOKEN_PREVIOUS=key(), DEEPSEEK_API_KEY="canary-secret"),
          "READER_CALLBACK_TOKEN_PREVIOUS", "READER_AGENT_TOKEN_PREVIOUS", "DEEPSEEK_API_KEY")
    check(root, {k:v for k,v in prod.items() if k!="READER_PROXY_TOKEN"}, "READER_PROXY_TOKEN")
    check(root, dict(prod, READER_PROXY_TOKEN=prod["READER_AGENT_TOKEN"]), "READER_PROXY_TOKEN")
    check(root, dict(prod, READER_PROXY_TOKEN="canary-short"), "READER_PROXY_TOKEN",
          "server.forward-headers-strategy", args=("--server.forward-headers-strategy=framework",))
    check(root, local, "server.tomcat.remoteip.remote-ip-header",
          args=("--server.tomcat.remoteip.remote-ip-header=X-Forwarded-For",))
    check(root, prod, "Usage", command=("--preflight=true",))
    check(root, prod, "READER_MODE", args=("--READER_MODE=development",))
    check(root, prod, "READER_DB_URL", "READER_DELETION_LEDGER",
          args=("--READER_DB_URL=" + prod["READER_DB_URL"].replace("hmrstagepreflight", "hmrstageother"),
                "--READER_DELETION_LEDGER=" + str(root / "traces")))
    check(root, dict(prod, READER_DB_URL=prod["READER_DB_URL"].split("?")[0],
                     READER_PUBLIC_URL="https://127.0.0.2", READER_PORT="canary-invalid"),
          "READER_DB_URL", "READER_PUBLIC_URL", "READER_PORT")
    check(root, dict(prod, READER_DB_URL=prod["READER_DB_URL"] + "&password=canary",
                     READER_AGENT_URL="http://127.0.0.1:8080"), "READER_DB_URL", "READER_AGENT_URL")
    disabled = dict(prod, READER_ADMIN_ENABLED="false", READER_AI_TRACE="true",
                    READER_AI_TRACE_DIR=str(root / "traces"), READER_AI_DAILY="10000")
    del disabled["READER_ADMIN_KEY"]
    check(root, disabled)
    check(root, dict(prod, READER_ADMIN_ENABLED="false", READER_ADMIN_WRITES="true"),
          "READER_ADMIN_WRITES")
    check(root, dict(prod, READER_MAIL_DIR="", READER_PUBLIC_URL="http://canary.invalid",
                     READER_SECURE_COOKIE="false", READER_ADMIN_KEY=prod["READER_SECURITY_KEY"].upper(),
                     READER_AGENT_TOKEN=prod["READER_SECURITY_KEY"], READER_AI_TRACE="true"),
          "READER_MAIL_DIR", "READER_PUBLIC_URL", "READER_SECURE_COOKIE", "READER_ADMIN_KEY",
          "READER_AGENT_TOKEN", "READER_AI_TRACE_DIR")
    check(root, dict(prod, READER_PUBLIC_URL="https://user:canary@reader.invalid/",
                     READER_SMTP_PORT="65536", READER_SMTP_HOST="https://canary.invalid",
                     READER_SMTP_FROM="canary", READER_SMTP_PASSWORD=" ", READER_SMTP_USER="",
                     READER_AGENT_TOKEN="canary-short", READER_AGENT_URL="http://outside.invalid",
                     READER_APPEAL_CONTACT="请联系邀请人复核", READER_ADMIN_KEY=""),
          "READER_PUBLIC_URL", "READER_SMTP_PORT", "READER_SMTP_HOST", "READER_SMTP_FROM",
          "READER_SMTP_PASSWORD", "READER_SMTP_USER", "READER_AGENT_TOKEN", "READER_AGENT_URL",
          "READER_APPEAL_CONTACT", "READER_ADMIN_KEY")
    check(root, dict(prod, READER_ADMIN_ENABLED="on", READER_AI_DAILY="10001",
                     READER_STORAGE_MB="0", READER_AI_ESTIMATE_FEN="-1", READER_PORT="0",
                     READER_DB_URL="jdbc:mysql://canary.invalid/", READER_DB_PASSWORD=" ",
                     READER_STORAGE="relative", READER_DELETION_LEDGER=str(root / "missing"),
                     READER_SECURITY_KEY="canary-bad-key"),
          "READER_ADMIN_ENABLED", "READER_AI_DAILY", "READER_STORAGE_MB", "READER_AI_ESTIMATE_FEN",
          "READER_PORT", "READER_DB_URL", "READER_DB_PASSWORD", "READER_STORAGE",
          "READER_DELETION_LEDGER", "READER_SECURITY_KEY")
    missing = {k: v for k, v in prod.items() if k not in
               ("READER_DB_PASSWORD", "READER_DB_URL", "READER_AGENT_URL", "READER_SECURITY_KEY")}
    check(root, missing, "READER_DB_PASSWORD", "READER_DB_URL", "READER_AGENT_URL", "READER_SECURITY_KEY")
    for command in (("preflight",), ()):
        check(root, prod, "READER_SECURE_COOKIE", "READER_BIND_ADDRESS", "READER_DB_URL",
              args=("--reader.secure-cookie=false", "--server.address=0.0.0.0",
                    "--spring.datasource.url=invalid-canary"), command=command)
    (root / "alerts").chmod(0o755)
    (root / "alias").symlink_to(root / "ledger")
    check(root, dict(local, READER_MAIL_DIR=str(root / "alias/pickup")))
    check(root, dict(local, READER_MAIL_DIR=str(root / "alias")), "READER_MAIL_DIR")
    check(root, dict(prod, READER_STORAGE=str(root / "alias")), "READER_STORAGE", "READER_ADMIN_ALERT_DIR")
    (root / "alerts").chmod(0o700)
    (root / "store/sub").mkdir()
    check(root, dict(prod, READER_DELETION_LEDGER=str(root / "store/sub")), "READER_DELETION_LEDGER")
    assert sorted(p.relative_to(root).as_posix() for p in root.rglob("*")) == [
        "alerts", "alias", "ledger", "store", "store/sub", "traces"]
    # Run a copy only. A regression must never start the user's development installation.
    (root / "platform").mkdir()
    script = shutil.copy(PLATFORM / "dev.py", root / "platform")
    blocked = subprocess.run([sys.executable, "-B", script, "start"], cwd=root, capture_output=True,
                             env={"READER_MODE": "production", "PATH": ""}, timeout=10)
    assert blocked.returncode != 0 and b"READER_MODE" in blocked.stderr and not (root / ".platform").exists()
    with patch.dict(os.environ, {"READER_MODE": "production"}, clear=True), \
            patch.object(Path, "read_text", side_effect=AssertionError("read development credentials")), \
            patch.object(subprocess, "check_output", side_effect=AssertionError("ran mysql")):
        try:
            invite.query("SELECT 1")
        except ValueError:
            pass
        else:
            raise AssertionError("missing deployment credentials accepted")
    print("Deployment checks passed (local, test, production, startup, privacy and no writes)")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        main(Path(directory).resolve())
