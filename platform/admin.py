"""Offline deployment controls. Bootstrap once, then require two detached signatures."""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
from uuid import UUID, uuid4

from admin_review import unique_fields, verify
from invite import query


def _log(tag, line):
    try:
        print(tag, line, file=sys.stderr, flush=True)
    except OSError:
        pass


def _alert(receipt, action, uid, outcome):
    # Match AdminAlerts. Reviewer identifiers stay in the deployment audit only.
    line = json.dumps(dict(time=datetime.now(timezone.utc).isoformat(), event="deployment",
                           receipt=receipt, actor="operator", authority="deployment",
                           action=action, target=uid, reason="offline", outcome=outcome,
                           transition=""), separators=(",", ":"))
    _log("ADMIN_ALERT", line)
    path = os.getenv("READER_ADMIN_ALERT_DIR")
    if not path:
        return
    root = Path(path)
    try:
        if not root.is_absolute() or root.is_symlink() or not root.is_dir() or root.stat().st_mode & 0o777 != 0o700:
            raise OSError()
        with tempfile.NamedTemporaryFile(dir=root, prefix=".admin-", suffix=".tmp", delete=False) as temp:
            try:
                temp.write((line+"\n").encode())
                temp.flush()
                os.fsync(temp.fileno())
                # A failed status check or retry cannot replace a prior definitive event.
                suffix = ".unconfirmed.json" if outcome == "unconfirmed" else ".json"
                os.replace(temp.name, root/(receipt+suffix))
            finally:
                Path(temp.name).unlink(missing_ok=True)
    except OSError:
        _log("ADMIN_ALERT_SINK_FAILED", line)


REVIEWED = ("successor", "recover", "revoke")


def _snapshot(uid):
    # The same locks and eligibility test are used for the preview and the final decision.
    return f"""SET time_zone='+00:00';
    SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
    START TRANSACTION;
    SELECT initialized INTO @ready FROM admin_policy WHERE singleton=1 FOR UPDATE;
    SELECT deployment INTO @instance FROM recovery_state WHERE singleton=1 AND phase='ready' FOR SHARE;
    SELECT security_version,account_state='active' AND email_verified_at IS NOT NULL
      INTO @version,@active FROM users WHERE id='{uid}' FOR UPDATE;
    SELECT seat_id,authority,valid_until IS NULL OR valid_until>NOW(6),accepted_at,
      CASE WHEN setup_device IS NOT NULL THEN 'binding'
           WHEN deployment_hash IS NOT NULL OR accepted_at IS NULL THEN 'pending'
           WHEN entered_at IS NULL THEN 'bound' ELSE 'entered' END
      INTO @seat,@role,@valid,@accepted,@stage FROM admin_seats WHERE user_id='{uid}' FOR UPDATE;
    SELECT COUNT(*),MIN(CONCAT(a.user_id,'/',a.seat_id,'/',a.accepted_at)) INTO @others,@standby
      FROM admin_seats a JOIN users u ON u.id=a.user_id
      WHERE a.authority='super' AND a.user_id<>'{uid}'
      AND a.accepted_at IS NOT NULL AND a.entered_at>=a.accepted_at
      AND a.factor IS NOT NULL AND a.backup_hash IS NOT NULL AND a.deployment_hash IS NULL
      AND a.setup_device IS NULL AND a.setup_until IS NULL
      AND (a.valid_until IS NULL OR a.valid_until>NOW(6))
      AND u.account_state='active' AND u.email_verified_at IS NOT NULL FOR UPDATE;
    SET @snapshot=CONCAT_WS('/',@instance,@version,COALESCE(@seat,'none'),
      COALESCE(@role,'reader'),COALESCE(@stage,'none'),COALESCE(@accepted,'none'),
      @others,COALESCE(@standby,'none/none/none'));
    """


def _document(action, uid, receipt, snapshot, issued):
    instance, version, seat, role, stage, accepted, others, standby, standby_seat, bound = snapshot.split("/")
    if action not in REVIEWED or role not in ("reader", "support", "security", "super"):
        raise ValueError("无效的交接操作或角色")
    if stage not in ("none", "binding", "pending", "bound", "entered"):
        raise ValueError("无效的席位状态")
    expiry = datetime.fromtimestamp(issued+900, timezone.utc).isoformat()
    return dict(action=action, target=str(UUID(uid)), receipt=str(UUID(receipt)),
                deployment=str(UUID(instance)), securityVersion=int(version),
                seat=str(UUID(seat)) if seat != "none" else seat, role=role, stage=stage, acceptedUTC=accepted,
                otherReadySupers=int(others), standby=str(UUID(standby)) if standby != "none" else standby,
                standbySeat=str(UUID(standby_seat)) if standby_seat != "none" else standby_seat,
                standbyAcceptedUTC=bound, issued=issued, expiresUTC=expiry)


def _encode(plan):
    return (json.dumps(plan, sort_keys=True, indent=2)+"\n").encode("ascii")


def prepare(action, user):
    uid = str(UUID(user))
    result = query(_snapshot(uid)+"""
        SELECT @snapshot,UNIX_TIMESTAMP() WHERE @instance IS NOT NULL AND @version IS NOT NULL AND @ready=1;
        ROLLBACK;""", quiet=True)
    if not result:
        raise ValueError("部署未就绪、尚未初始化或目标账户不存在")
    snapshot, issued = result.split("\t")
    return _encode(_document(action, uid, str(uuid4()), snapshot, int(issued)))


def apply(payload, approvals):
    plan = json.loads(payload, object_pairs_hook=unique_fields)
    if not isinstance(plan, dict) or type(plan.get("issued")) is not int:
        raise ValueError("申请格式无效")
    snapshot = "/".join(str(plan[k]) for k in
                        ("deployment", "securityVersion", "seat", "role", "stage", "acceptedUTC",
                         "otherReadySupers", "standby", "standbySeat", "standbyAcceptedUTC"))
    checked = _document(plan["action"], plan["target"], plan["receipt"], snapshot, plan["issued"])
    if _encode(checked) != payload:
        raise ValueError("请使用未经改动的申请原件")
    names = verify(payload, checked["target"], approvals)
    if checked["role"] == "super" and checked["action"] == "revoke" and checked["standby"] in names:
        raise ValueError("接班人不能复核本次交接")
    # Only a canonical, signed document can reach the deployment transaction.
    return _execute(checked["action"], checked["target"], checked["receipt"], names,
                    f"@ready=1 AND @snapshot=0x{snapshot.encode('ascii').hex()} AND "
                    f"UNIX_TIMESTAMP() BETWEEN {checked['issued']} AND {checked['issued']+899}")


def bootstrap(user):
    return _execute("bootstrap", str(UUID(user)), str(uuid4()), [], "@ready=0")


def _execute(action, uid, receipt, reviewers, guard):
    code = secrets.token_hex(16)
    digest = hashlib.sha256(code.encode()).hexdigest()
    sql = _snapshot(uid)+f"""
    SET @seen=EXISTS(SELECT 1 FROM admin_audit WHERE receipt='{receipt}');
    SET @approved=NOT @seen AND @instance IS NOT NULL AND @version IS NOT NULL AND ({guard});
    """
    if action in ("bootstrap", "successor"):
        sql += f"""INSERT INTO admin_seats(user_id,seat_id,authority,invited_version,invite_until,deployment_hash)
          SELECT '{uid}',UUID(),'super',@version,NOW(6)+INTERVAL 1 DAY,'{digest}'
          WHERE @approved AND @active AND @seat IS NULL AND @ready={int(action=='successor')};
        SET @ok=ROW_COUNT();
        UPDATE admin_policy SET initialized=TRUE WHERE singleton=1 AND @ok=1;"""
    elif action == "revoke":
        sql += f"""DELETE FROM admin_seats WHERE user_id='{uid}' AND @approved
                     AND (authority<>'super' OR @others>0);
        SET @ok=ROW_COUNT();"""
    elif action == "recover":
        sql += f"""UPDATE admin_seats SET seat_id=UUID(),factor=NULL,backup_hash=NULL,setup_device=NULL,
          setup_until=NULL,entered_at=NULL,last_step=-1,deployment_hash='{digest}',
          invite_until=NOW(6)+INTERVAL 1 DAY,invited_version=@version
          WHERE user_id='{uid}' AND @approved AND @active AND @valid AND authority='super';
        SET @ok=ROW_COUNT();"""
    else:
        raise ValueError("无效操作")
    sql += f"""
    DELETE FROM admin_modes WHERE user_id='{uid}' AND @ok=1;
    DELETE FROM admin_seats WHERE issuer='{uid}' AND accepted_at IS NULL AND @ok=1;
    INSERT INTO admin_audit(receipt,actor,authority,action_name,target,reason,outcome,transition)
      SELECT '{receipt}','operator','deployment','{action}','{uid}','offline',IF(@ok=1,'ok','denied'),'{",".join(reviewers)}'
      WHERE NOT @seen;
    COMMIT; SELECT IF(@seen,'used',@ok);"""
    try:
        result = query(sql, quiet=True)
        if result not in ("0", "1", "used"):
            raise ValueError("无法确认数据库返回结果")
    except (OSError, subprocess.CalledProcessError, ValueError):
        _alert(receipt, action, uid, "unconfirmed")
        raise RuntimeError(f"操作未确认，请按处理编号 {receipt} 核对审计和实际资格。") from None
    if result == "used":
        raise ValueError(f"申请已处理，请按编号 {receipt} 核对原结果")
    applied = result == "1"
    _alert(receipt, action, uid, "committed" if applied else "denied")
    if not applied:
        raise ValueError(f"操作未生效，请核对申请有效期、账户和继任状态。处理编号 {receipt}")
    return receipt, code if action != "revoke" else None


def status(receipt):
    receipt = str(UUID(receipt))
    row = query(f"""SELECT action_name,target,outcome FROM admin_audit
                    WHERE authority='deployment' AND receipt='{receipt}'""", quiet=True)
    if not row:
        return "尚无已确认记录，请核对实际席位，勿重复执行。"
    action, uid, outcome = row.split("\t")
    return f"{receipt} {action} {uid} {outcome}"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("bootstrap").add_argument("user")
    preview = commands.add_parser("prepare")
    preview.add_argument("action", choices=REVIEWED)
    preview.add_argument("user")
    run = commands.add_parser("apply")
    run.add_argument("request", type=Path)
    for suffix in ("a", "b"):
        run.add_argument("reviewer_"+suffix)
        run.add_argument("signature_"+suffix, type=Path)
    commands.add_parser("status").add_argument("receipt")
    args = parser.parse_args()
    if args.command == "prepare":
        sys.stdout.buffer.write(prepare(args.action, args.user))
        return
    if args.command == "status":
        print(status(args.receipt))
        return
    if args.command == "bootstrap":
        receipt, token = bootstrap(args.user)
    else:
        receipt, token = apply(args.request.read_bytes(), [(args.reviewer_a, args.signature_a.read_bytes()),
                                                          (args.reviewer_b, args.signature_b.read_bytes())])
    print("处理编号", receipt)
    if token:
        print("请离线交付，一天内有效的绑定凭证", token)


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, ValueError, KeyError, TypeError, OverflowError, OSError, subprocess.CalledProcessError) as error:
        print(str(error) if type(error) is RuntimeError else "未能完成操作，请核对复核签名、申请和部署状态。", file=sys.stderr)
        sys.exit(1)
