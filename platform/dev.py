#!/usr/bin/env python3
"""Start the platform with an isolated local MySQL installation."""

import argparse
import json
import os
from pathlib import Path
import secrets
import shutil
import signal
import socket
import subprocess
import time
import hashlib
from zipfile import ZipFile
from urllib.request import urlopen


PROJECT = Path(__file__).resolve().parent
RUNTIME = PROJECT.parent / ".platform"
JAR = PROJECT / "target/reader-platform-0.1.0.jar"
MYSQL_PORT = 3307
APP_PORT = 8080
AGENT_PORT = 8101
AGENT = PROJECT.parent / "agent"


def live(pid_file, marker):
    if not pid_file.exists():
        return False
    pid = int(pid_file.read_text().strip())
    command = subprocess.run(["ps", "-p", str(pid), "-o", "command="], capture_output=True, text=True).stdout
    return marker in command


def wait_ready(check, process, log):
    for _ in range(180):
        if check():
            return
        if process.poll() is not None:
            raise RuntimeError(f"启动失败，请检查 {log}")
        time.sleep(0.5)
    raise RuntimeError(f"启动超时，请检查 {log}")


def port_free(port):
    with socket.socket() as connection:
        return connection.connect_ex(("127.0.0.1", port)) != 0


def app_ready():
    try:
        with urlopen(f"http://127.0.0.1:{APP_PORT}/", timeout=1) as response:
            return response.status == 200
    except OSError:
        return False


def credentials():
    path = RUNTIME / "development.json"
    if not path.exists():
        with path.open("x") as stream:
            os.chmod(path, 0o600)
            json.dump({"root": secrets.token_hex(24), "reader": secrets.token_hex(24)}, stream)
    values = json.loads(path.read_text())
    missing = [name for name in ("agent", "callback", "security", "admin") if name not in values]
    if missing:
        if live(RUNTIME / "app.pid", str(JAR)) or live(RUNTIME / "agent.pid", str(RUNTIME / "agent-venv/bin/python")):
            raise RuntimeError("开发凭据需要升级，请先执行 python3 platform/dev.py stop，再成对启动服务。")
        for name in missing:
            values[name] = secrets.token_hex(32)
        path.write_text(json.dumps(values))
    return values


def agent_environment(config):
    allowed = ("PATH", "LANG", "LC_ALL", "HOME", "TMPDIR", "READER_MODE", "READER_AI_TRACE",
               "READER_AI_TRACE_DIR", "READER_JAVA_URL", "READER_AGENT_URL", "AGENT_ENGINE", "DEEPSEEK_API_KEY",
               "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
               "SSL_CERT_FILE", "SSL_CERT_DIR")
    env = {name: os.environ[name] for name in allowed if name in os.environ}
    env.update(READER_AGENT_TOKEN=config["agent"], READER_CALLBACK_TOKEN=config["callback"],
               READER_PDF_ASSETS=str(RUNTIME / "parser-assets"))
    env.setdefault("READER_JAVA_URL", f"http://127.0.0.1:{APP_PORT}")
    return env


def java_environment(config):
    env = {k:v for k,v in os.environ.items() if k not in ("DEEPSEEK_API_KEY", "READER_PROXY_TOKEN", "READER_ADMIN_PROXY_TOKEN")
           and not k.startswith(("READER_AGENT_TOKEN_PREVIOUS", "READER_CALLBACK_TOKEN_PREVIOUS"))}
    env.update(READER_DB_PASSWORD=config["reader"], READER_STORAGE=str(RUNTIME / "files"),
               READER_AGENT_TOKEN=config["agent"], READER_CALLBACK_TOKEN=config["callback"])
    env.setdefault("READER_SECURITY_KEY", config["security"])
    env.setdefault("READER_ADMIN_KEY", config["admin"])
    if not env.get("READER_SMTP_HOST"):
        env.setdefault("READER_MAIL_DIR", str(RUNTIME / "mail"))
    return env


def start_agent(config):
    python = RUNTIME / "agent-venv/bin/python"
    if live(RUNTIME / "agent.pid", str(python)):
        return
    setup_parser()
    requirements = AGENT / "requirements.txt"
    stamp = RUNTIME / "agent-requirements.txt"
    if not python.exists():
        subprocess.run(["uv", "venv", str(python.parent.parent)], check=True)
    if not stamp.exists() or stamp.read_text() != requirements.read_text():
        subprocess.run(["uv", "pip", "install", "--python", str(python), "-r", str(requirements)], check=True)
        stamp.write_text(requirements.read_text())
    if not port_free(AGENT_PORT):
        raise RuntimeError("8101 端口已被其他服务使用。")
    environment = agent_environment(config)
    log = RUNTIME / "agent.log"
    with log.open("a") as output:
        process = subprocess.Popen([str(python), "-m", "agent.service_security", "serve", "--port", str(AGENT_PORT)],
                cwd=PROJECT.parent, env=environment, stdout=output, stderr=output, start_new_session=True)
    (RUNTIME / "agent.pid").write_text(str(process.pid))
    def healthy():
        try:
            with urlopen(f"http://127.0.0.1:{AGENT_PORT}/health", timeout=1) as response:
                return response.status == 200
        except OSError:
            return False
    wait_ready(healthy, process, log)


def setup_parser():
    parser = PROJECT.parent / "parser"
    lock = hashlib.sha256((parser / "package-lock.json").read_bytes()).hexdigest()
    stamp = RUNTIME / "parser-dependencies.sha256"
    if not (parser / "node_modules").is_dir() or not stamp.exists() or stamp.read_text() != lock:
        subprocess.run(["npm", "ci", "--no-audit", "--no-fund"], cwd=parser, check=True)
        stamp.write_text(lock)
    assets = RUNTIME / "parser-assets"
    archive = PROJECT.parent / "web/vendor/resources.zip"
    marker = assets / ".source-time"
    if not marker.exists() or marker.read_text() != str(archive.stat().st_mtime_ns):
        assets.mkdir(exist_ok=True)
        with ZipFile(archive) as resources:
            for entry in resources.infolist():
                if Path(entry.filename).is_absolute() or ".." in Path(entry.filename).parts:
                    raise RuntimeError("PDF 资源包路径无效。")
            resources.extractall(assets)
        marker.write_text(str(archive.stat().st_mtime_ns))


def start_database():
    mysql = shutil.which("mysql")
    server = shutil.which("mysqld")
    if not server and mysql:
        server = str(Path(mysql).resolve().parent / "mysqld")
    if not mysql or not server or not Path(server).is_file():
        raise RuntimeError("请安装 MySQL 8.0+，或按 platform/README.md 配置已有 MySQL。")
    data = RUNTIME / "mysql"
    pid_file = RUNTIME / "mysql.pid"
    log = RUNTIME / "mysql.log"
    secrets_config = credentials()
    if not (data / "mysql").is_dir():
        data.mkdir(exist_ok=True)
        with log.open("a") as output:
            subprocess.run([server, "--no-defaults", "--initialize-insecure", f"--datadir={data}"], stdout=output, stderr=output, check=True)
    if not live(pid_file, str(data)):
        if not port_free(MYSQL_PORT):
            raise RuntimeError("3307 端口已被其他服务使用。")
        with log.open("a") as output:
            process = subprocess.Popen([server, "--no-defaults", f"--datadir={data}",
                "--bind-address=127.0.0.1", f"--port={MYSQL_PORT}", f"--socket={RUNTIME / 'mysql.sock'}",
                f"--pid-file={pid_file}", "--mysqlx=0", "--skip-name-resolve", "--skip-log-bin"],
                stdout=output, stderr=output, start_new_session=True)
        wait_ready(lambda: not port_free(MYSQL_PORT), process, log)
    admin = RUNTIME / "mysql-admin.cnf"
    admin.write_text(f"[client]\nuser=root\npassword={secrets_config['root']}\nsocket={RUNTIME / 'mysql.sock'}\n")
    admin.chmod(0o600)
    command = [mysql, f"--defaults-file={admin}"]
    for _ in range(30):
        probe = subprocess.run(command, input="SELECT 1;", capture_output=True, text=True)
        if probe.returncode == 0:
            break
        fresh = subprocess.run([mysql, "--no-defaults", "-uroot", f"--socket={RUNTIME / 'mysql.sock'}"],
            input=f"ALTER USER 'root'@'localhost' IDENTIFIED BY '{secrets_config['root']}';", capture_output=True, text=True)
        if fresh.returncode == 0:
            break
        time.sleep(0.5)
    sql = f"""CREATE DATABASE IF NOT EXISTS reader_platform CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs;
CREATE USER IF NOT EXISTS 'reader'@'127.0.0.1' IDENTIFIED BY '{secrets_config['reader']}';
GRANT ALL PRIVILEGES ON reader_platform.* TO 'reader'@'127.0.0.1';
"""
    setup = subprocess.run(command, input=sql, capture_output=True, text=True)
    if setup.returncode:
        raise RuntimeError("开发数据库初始化失败，请检查 MySQL 状态。")
    return secrets_config


def start():
    endpoint = f"http://127.0.0.1:{AGENT_PORT}"
    if os.getenv("READER_AGENT_URL", endpoint) != endpoint:
        raise RuntimeError("READER_AGENT_URL 与本机开发脚本启动的 HTTP Agent 不一致。")
    if live(RUNTIME / "app.pid", str(JAR)):
        start_agent(credentials())
        print(f"资料库已在运行 http://127.0.0.1:{APP_PORT}/")
        return
    if not port_free(APP_PORT):
        raise RuntimeError("8080 端口已被其他服务使用。")
    secrets_config = start_database()
    start_agent(secrets_config)
    frontend = PROJECT.parent / "frontend"
    web = PROJECT.parent / "web"
    sources = (list((PROJECT / "src").rglob("*")) + list(web.rglob("*"))
               + list((frontend / "src").rglob("*"))
               + [PROJECT / "pom.xml", frontend / "package-lock.json", frontend / "package.json", frontend / "build.mjs"])
    if not JAR.exists() or any(path.is_file() and path.stat().st_mtime > JAR.stat().st_mtime for path in sources):
        subprocess.run(["mvn", "-B", "-ntp", "package", "-DskipTests"], cwd=PROJECT, check=True)
    environment = java_environment(secrets_config)
    log = RUNTIME / "app.log"
    with log.open("a") as output:
        process = subprocess.Popen(["java", "-jar", str(JAR)], cwd=PROJECT, env=environment,
                stdout=output, stderr=output, start_new_session=True)
    (RUNTIME / "app.pid").write_text(str(process.pid))
    wait_ready(app_ready, process, log)
    print(f"资料库已启动 http://127.0.0.1:{APP_PORT}/")


def stop(pid_file, marker):
    if live(pid_file, marker):
        pid = int(pid_file.read_text().strip())
        os.kill(pid, signal.SIGTERM)
        for _ in range(40):
            if not live(pid_file, marker):
                return
            time.sleep(0.25)
        raise RuntimeError("服务仍在停止，请稍后检查状态。")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["start", "stop", "status"])
    args = parser.parse_args()
    if args.command == "start" and os.getenv("READER_MODE", "development") not in ("development", "test"):
        raise SystemExit("READER_MODE 不适用于本机开发脚本，请使用部署 JAR。")
    RUNTIME.mkdir(exist_ok=True, mode=0o700)
    try:
        if args.command == "start":
            start()
        elif args.command == "stop":
            stop(RUNTIME / "app.pid", str(JAR))
            stop(RUNTIME / "agent.pid", str(RUNTIME / "agent-venv/bin/python"))
            stop(RUNTIME / "mysql.pid", str(RUNTIME / "mysql"))
            print("开发服务已停止，数据保存在 .platform。")
        else:
            print("Spring Boot", "运行中" if live(RUNTIME / "app.pid", str(JAR)) else "已停止")
            print("MySQL", "运行中" if live(RUNTIME / "mysql.pid", str(RUNTIME / "mysql")) else "已停止")
            print("Agent", "运行中" if live(RUNTIME / "agent.pid", str(RUNTIME / "agent-venv/bin/python")) else "已停止")
    except (RuntimeError, subprocess.CalledProcessError) as error:
        raise SystemExit(str(error)) from None
