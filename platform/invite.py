"""Local operator command. Requires the platform database credential."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess

def run(action, email):
    email = email.strip().lower()
    if len(email) > 254 or not re.fullmatch(r"[a-z0-9][a-z0-9._%+-]{0,63}@[a-z0-9-]+(?:\.[a-z0-9-]+)+", email):
        raise ValueError("请检查邮箱格式")
    address = "0x" + email.encode("ascii").hex()
    sql = "SET time_zone='+00:00'; START TRANSACTION;\n"
    if action in ("send", "revoke"):
        sql += f"UPDATE account_mail SET state='revoked' WHERE email={address} AND kind='invite' AND state='open';\n"
    if action == "send":
        sql += f"INSERT INTO account_mail(id,kind,email,expires_at) VALUES(UUID(),'invite',{address},NOW(6)+INTERVAL 7 DAY);\n"
    sql += f"""COMMIT;
        SELECT CASE WHEN state<>'open' THEN state WHEN expires_at<=NOW(6) THEN 'expired'
               WHEN delivered_at IS NULL THEN 'queued' ELSE 'sent' END, expires_at
        FROM account_mail WHERE email={address} AND kind='invite' ORDER BY created_at DESC LIMIT 1;"""
    return query(sql)

def query(sql, *, quiet=False):
    mode = os.getenv("READER_MODE", "development")
    if mode not in ("development", "test", "production"):
        raise ValueError("请检查 READER_MODE")
    if mode == "production" and any(not os.getenv(name, "").strip() for name in
                                    ("READER_DB_URL", "READER_DB_USER", "READER_DB_PASSWORD")):
        raise ValueError("生产操作需要明确指定数据库地址、用户和密码")
    url = os.getenv("READER_DB_URL", "jdbc:mysql://127.0.0.1:3307/reader_platform")
    db = re.fullmatch(r"jdbc:mysql://127\.0\.0\.1:(\d+)/(\w+)(?:\?.*)?", url)
    if not db:
        raise ValueError("仅支持本机 MySQL")
    password = os.getenv("READER_DB_PASSWORD")
    if not password and "READER_DB_URL" not in os.environ:
        password = json.loads((Path(__file__).resolve().parents[1]/".platform/development.json").read_text())["reader"]
    if not password:
        raise ValueError("缺少数据库凭据")
    return subprocess.check_output(["mysql", "--no-defaults", "-h127.0.0.1", "-P"+db[1],
        "-u"+os.getenv("READER_DB_USER", "reader"), db[2], "-BN"], input=sql, text=True,
        stderr=subprocess.DEVNULL if quiet else None, env=dict(os.environ, MYSQL_PWD=password)).strip()

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["send","revoke","status"])
    parser.add_argument("email", nargs="?")
    args = parser.parse_args()
    print(run(args.action, args.email or input("受邀邮箱 " )) or "没有邀请记录")
