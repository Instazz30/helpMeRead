package com.helpmeread.platform;

import jakarta.servlet.http.HttpServletRequest;
import com.helpmeread.platform.AdminPermissions.Access;
import com.helpmeread.platform.AdminPermissions.Action;
import com.helpmeread.platform.AdminPermissions.Target;
import java.util.*;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.dao.DataAccessException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.TransactionStatus;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;

@RestController
class AdminController {
    static final Set<String> REASONS=Set.of("support","risk","appeal","abuse","duty","capacity","repair");
    private final JdbcTemplate db;
    private final TransactionTemplate tx;
    private final SessionAccess access;
    private final AdminFactors factors;
    private final AccountService accounts;
    private final SecurityMail mail;
    private final AdminOperations operations;
    private final AdminRequests requests;
    private final AdminAlerts alerts;
    private final boolean enabled;
    private final boolean writes;
    private static final org.slf4j.Logger log=org.slf4j.LoggerFactory.getLogger(AdminController.class);

    AdminController(JdbcTemplate db, PlatformTransactionManager manager, SessionAccess access, AdminFactors factors,
                    AccountService accounts,SecurityMail mail,AdminOperations operations,AdminRequests requests,
                    AdminAlerts alerts,
                    @Value("${READER_ADMIN_ENABLED:true}") boolean enabled,
                    @Value("${READER_ADMIN_WRITES:true}") boolean writes) {
        this.db=db; this.tx=new TransactionTemplate(manager); this.access=access;
        this.tx.setIsolationLevel(TransactionDefinition.ISOLATION_READ_COMMITTED);
        this.factors=factors; this.accounts=accounts; this.mail=mail; this.operations=operations;
        this.requests=requests; this.alerts=alerts;
        this.enabled=enabled && factors.configured(); this.writes=writes;
    }

    static class AdminFailure extends ResponseStatusException {
        final String code;
        AdminFailure(org.springframework.http.HttpStatus status,String code,String message) {
            super(status,message);
            this.code=code;
        }
    }

    @ExceptionHandler(AdminFailure.class)
    org.springframework.http.ResponseEntity<?> failure(AdminFailure error) {
        return org.springframework.http.ResponseEntity.status(error.getStatusCode())
                .body(Map.of("error",error.getReason(),"code",error.code));
    }

    static AdminFailure denied() { return new AdminFailure(FORBIDDEN,"ADMIN_FORBIDDEN","无法执行此操作。"); }
    static AdminFailure stale() { return new AdminFailure(CONFLICT,"ADMIN_TARGET_CHANGED","目标已变化，请重新查询并确认。"); }
    static AdminFailure expired() { return new AdminFailure(FORBIDDEN,"ADMIN_SESSION_EXPIRED","请重新验证后进入管理模式。"); }
    static AdminFailure revoked() { return new AdminFailure(FORBIDDEN,"ADMIN_ROLE_REVOKED","当前账户已无可用的管理资格。"); }
    static ResponseStatusException bad() { return new ResponseStatusException(BAD_REQUEST,"请核对填写的内容。"); }

    static class Command {
        final SessionAccess.Ticket ticket;
        final String actor, device, requestId, receipt=UUID.randomUUID().toString();
        boolean replay,auditFailed,rolledBack;
        final Map<String,String> input;
        Action action;
        String mode,role="reader",reason="access",target,transition="";
        Command(SessionAccess.Ticket ticket,Map<String,String> input,String requestId) {
            this.requestId=requestId;
            this.ticket=ticket; this.input=input;
            actor=ticket.userId; device=AccountController.deviceId(ticket.sessionId);
        }
        String get(String name) { return Objects.toString(input.get(name),"").strip(); }
        int number(String name,int min,int max) {
            String value=get(name);
            if (!value.matches("[0-9]{1,9}")) throw bad();
            int n=Integer.parseInt(value);
            if (n<min || n>max) throw bad();
            return n;
        }
        boolean supervisor() { return "super".equals(role); }
        void fields(String... names) {
            var allowed=new HashSet<>(List.of(names));
            allowed.addAll(List.of("action","reason"));
            if (!allowed.containsAll(input.keySet())) throw denied();
        }
    }

    private void audit(Command c,String result) {
        db.update("""
            INSERT INTO admin_audit(receipt,actor,authority,action_name,target,reason,outcome,transition)
            VALUES(?,?,?,?,?,?,?,?)
            """,c.receipt,c.actor,c.role,c.action==null?"unknown":c.action.name(),c.target,c.reason,result,c.transition);
    }

    private static String rejection(RuntimeException error) {
        if (error instanceof AdminFailure failure) return failure.code;
        if (error instanceof ResponseStatusException response) return "HTTP_"+response.getStatusCode().value();
        return "ADMIN_UNAVAILABLE";
    }

    private void record(Command c,TransactionStatus status,Object result) {
        boolean denied=result instanceof AdminFailure;
        if (result instanceof AdminFailure refused) c.transition=refused.code;
        // A statement error may leave the restriction intact. A transaction-wide failure must
        // never be mistaken for that case. Verify the savepoint before proceeding to commit.
        Object point=!denied && c.action.emergencyRestriction()?status.createSavepoint():null;
        try {
            audit(c,denied?"denied":"ok");
        } catch (DataAccessException failure) {
            c.auditFailed=true;
            if (point==null) throw failure;
            status.rollbackToSavepoint(point);
        }
        if (point!=null) status.releaseSavepoint(point);
    }

    @PostMapping("/api/v1/admin/action")
    Object execute(HttpServletRequest request,@RequestBody Map<String,String> input) {
        var c=new Command(SessionAccess.ticket(request),input,request.getHeader("Idempotency-Key"));
        Object result;
        try {
            result=tx.execute(status -> {
                TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
                    @Override public void afterCompletion(int completion) {
                        c.rolledBack=completion==STATUS_ROLLED_BACK;
                    }
                });
                var handled=handle(c,status);
                if (c.action!=Action.status && !c.replay) record(c,status,handled);
                return handled;
            });
        } catch (RuntimeException failure) {
            // A commit error can have an unknown outcome. Never log an attempted transition as applied.
            boolean rejectedRequest=failure instanceof ResponseStatusException;
            c.transition=c.auditFailed && c.rolledBack?"AUDIT_ROLLBACK":rejection(failure);
            if (c.rolledBack) {
                try { audit(c,"denied"); }
                catch (DataAccessException unavailable) { c.auditFailed=true; }
            }
            alerts.rejected(c,!c.rolledBack?"unconfirmed":rejectedRequest?"denied":"rolled_back");
            if (failure instanceof ResponseStatusException rejected) throw rejected;
            log.error("Management operation unavailable {} {}",c.receipt,failure.getClass().getSimpleName());
            throw new AdminFailure(SERVICE_UNAVAILABLE,"ADMIN_UNAVAILABLE","操作未确认，请重新查询后核对。");
        }
        // The primary transaction and policy lock are finished before any alert I/O.
        if (result instanceof AdminFailure rejected) {
            if (!c.replay) alerts.rejected(c,"denied");
            return failure(rejected);
        }
        if (!c.replay) alerts.completed(c);
        if (c.ticket.adminLogin && (c.action==Action.leave || c.action==Action.leaveAll))
            request.getSession().invalidate();
        return result;
    }

    private Object handle(Command c,TransactionStatus status) {
        try { c.action=Action.valueOf(c.get("action")); }
        catch (IllegalArgumentException ex) { throw denied(); }
        if (c.input.values().stream().anyMatch(v -> v==null || v.length()>254)) throw bad();
        var policy=db.queryForMap("SELECT * FROM admin_policy WHERE singleton=1 FOR UPDATE");
        var user=db.queryForMap("SELECT email_verified_at FROM users WHERE id=? FOR UPDATE",c.actor);
        access.lockForCommit(c.ticket);
        if (!enabled) throw new AdminFailure(FORBIDDEN,"ADMIN_UNAVAILABLE","管理模式已关闭。");
        if (user.get("email_verified_at")==null) throw revoked();
        var seat=db.queryForList("""
            SELECT *,invite_until>NOW(6) AS invited,setup_until>NOW(6) AS fresh
            FROM admin_seats WHERE user_id=? AND (valid_until IS NULL OR valid_until>NOW(6)) FOR UPDATE
            """,c.actor).stream().findFirst().orElseThrow(AdminController::revoked);
        c.role=(String)seat.get("authority");
        if (c.action.target==Target.SELF && !c.action.allows(c.role)) throw denied();
        boolean accepted=seat.get("accepted_at")!=null;
        boolean deployment=seat.get("deployment_hash")!=null;
        boolean setup=seat.get("setup_device")!=null;
        boolean bound=accepted && !setup && seat.get("factor")!=null && !deployment;
        if (c.action==Action.leave) {
            if (c.ticket.adminLogin) db.update("DELETE FROM admin_logins WHERE device=?",c.device);
            int ended=db.update("DELETE FROM admin_modes WHERE user_id=? AND device=?",c.actor,c.device);
            c.transition="ended "+ended;
            return Map.of("ok",true);
        }
        if (c.action.access==Access.CREDENTIALS) {
            if (!writes && !c.action.allowedWhilePaused()) throw denied();
            c.fields("password","code","backup","deployment");
            String password=c.input.get("password");
            if (password==null || password.length()>128) throw bad();
            accounts.confirmPassword(c.actor,password);
            if (!accepted || deployment) {
                if (!yes(seat,"invited") || (long)seat.get("invited_version")!=c.ticket.version) throw denied();
                if (!deployment && db.queryForList("""
                    SELECT 1 FROM admin_seats a JOIN users u ON a.user_id=u.id
                    WHERE a.user_id=? AND a.seat_id=? AND a.authority='super' AND a.accepted_at IS NOT NULL
                    AND a.setup_device IS NULL AND a.factor IS NOT NULL AND a.deployment_hash IS NULL
                    AND (a.valid_until IS NULL OR a.valid_until>NOW(6))
                    AND u.account_state='active' AND u.email_verified_at IS NOT NULL FOR SHARE
                    """,seat.get("issuer"),seat.get("issuer_seat")).isEmpty()) throw denied();
            }
            switch (c.action) {
                case setup -> {
                    // Once a deployment credential has started binding, only that device may
                    // finish. A lost setup requires a newly reviewed offline recovery.
                    if (deployment && setup)
                        throw new AdminFailure(FORBIDDEN,"ADMIN_BINDING_STARTED",
                                "请在原页面完成绑定。页面已关闭或绑定超时，请联系部署负责人重新复核恢复。");
                    if (!deployment && accepted) throw denied();
                    if (deployment && !SecurityMail.equal((String)seat.get("deployment_hash"),
                            AccountController.deviceId(c.get("deployment")))) throw AdminFactors.invalid();
                    c.transition="binding started";
                    return startBinding(c);
                }
                case recover -> {
                    if (!accepted || deployment) throw denied();
                    factors.backup(c.actor,seat,c.get("backup"));
                    db.update("DELETE FROM admin_logins WHERE user_id=? AND device<>?",c.actor,c.device);
                    db.update("DELETE FROM admin_seats WHERE issuer=? AND accepted_at IS NULL",c.actor);
                    mail.event(c.actor,"管理验证器恢复已开始，原管理会话已退出",true);
                    c.transition="factor recovery started, modes ended";
                    return startBinding(c);
                }
                case accept -> {
                    if (!c.device.equals(seat.get("setup_device")) || !yes(seat,"fresh")) throw denied();
                    factors.backup(c.actor,seat,c.get("backup"));
                    factors.check(c.actor,seat,c.get("code"));
                    db.update("""
                        UPDATE admin_seats SET accepted_at=NOW(6),setup_device=NULL,setup_until=NULL,
                        deployment_hash=NULL WHERE user_id=?
                        """,c.actor);
                    mail.event(c.actor,"管理验证器绑定成功，请使用下一枚动态码进入管理模式",true);
                    c.transition="factor bound";
                    return Map.of("ok",true);
                }
                case enter -> {
                    if (!bound) throw denied();
                    factors.check(c.actor,seat,c.get("code"));
                    if (c.ticket.adminLogin)
                        db.update("UPDATE admin_logins SET pending_until=NULL WHERE device=?",c.device);
                    db.update("UPDATE admin_seats SET entered_at=NOW(6) WHERE user_id=?",c.actor);
                    db.update("DELETE FROM admin_modes WHERE device=?",c.device);
                    db.update("INSERT INTO admin_modes VALUES(?,?,NOW(6),NOW(6))",c.device,c.actor);
                    mail.event(c.actor,"已进入管理模式",true);
                    c.transition="mode started";
                    return Map.of("role",c.role);
                }
                default -> throw denied();
            }
        }
        var mode=db.queryForList("""
                SELECT started,started>NOW(6)-INTERVAL 5 MINUTE AS recent,
                    TIMESTAMPDIFF(SECOND,NOW(6),LEAST(started+INTERVAL 2 HOUR,touched+INTERVAL 15 MINUTE,
                        COALESCE(s.valid_until,started+INTERVAL 2 HOUR))) AS remainingSeconds
                FROM admin_modes m JOIN admin_seats s ON s.user_id=m.user_id
                WHERE m.user_id=? AND device=? AND started>NOW(6)-INTERVAL 2 HOUR AND touched>NOW(6)-INTERVAL 15 MINUTE
                  AND (s.valid_until IS NULL OR s.valid_until>NOW(6))
            FOR UPDATE
            """,c.actor,c.device);
        if (!bound || mode.isEmpty()) throw expired();
        c.mode=c.device+":"+mode.getFirst().get("started")+":"+seat.get("seat_id");
        String seatId=(String)seat.get("seat_id");
        if (c.action==Action.status) {
            long remaining=((Number)mode.getFirst().get("remainingSeconds")).longValue();
            if (c.ticket.adminLogin)
                remaining=Math.min(remaining,db.queryForObject("""
                        SELECT TIMESTAMPDIFF(SECOND,NOW(6),opened+INTERVAL 2 HOUR)
                        FROM admin_logins WHERE device=?
                        """,Long.class,c.device));
            return Map.of("role",c.role,"modeId",mail.sign("mode",c.mode),
                "requestScope",mail.sign("admin-requests",c.actor+":"+seatId),
                "remainingSeconds",Math.max(0,remaining));
        }
        if (c.action==Action.result) return requests.result(c,seatId);
        if (c.action==Action.leaveAll) {
            c.fields();
            db.update("DELETE FROM admin_logins WHERE user_id=?",c.actor);
            int ended=db.update("DELETE FROM admin_modes WHERE user_id=?",c.actor);
            c.transition="ended "+ended;
            return Map.of("ok",true);
        }
        if (!writes && !c.action.allowedWhilePaused()) throw denied();
        if (c.action.access==Access.WRITE && !yes(mode.getFirst(),"recent"))
            throw new AdminFailure(FORBIDDEN,"ADMIN_REAUTH_REQUIRED","请重新验证后进入管理模式。");
        if (!REASONS.contains(c.get("reason"))) throw bad();
        c.reason=c.get("reason");
        // Preserve the validated reason in the audit even when the role is denied.
        if (!c.action.allows(c.role)) throw denied();
        java.util.function.Supplier<Object> operation=()->{
            db.update("UPDATE admin_modes SET touched=NOW(6) WHERE device=?",c.device);
            return operations.perform(c,policy,seat);
        };
        if (c.action.access==Access.WRITE && c.requestId!=null)
            return requests.perform(c,seatId,status,operation);
        return operation.get();
    }

    private Map<String,String> startBinding(Command c) {
        var result=factors.start(c.actor,c.device);
        // Binding is tied to this device. Never consume a credential if the hard deadline
        // would cut short the new setup window. Throwing rolls back the entire command.
        if (c.ticket.adminLogin && db.update("""
                UPDATE admin_logins l JOIN admin_seats a ON a.user_id=l.user_id
                SET l.pending_until=a.setup_until
                WHERE l.device=? AND l.opened+INTERVAL 2 HOUR>=a.setup_until
                """,c.device)!=1)
            throw new AdminFailure(FORBIDDEN,"ADMIN_REAUTH_REQUIRED","请重新登录后再开始绑定。");
        return result;
    }

    static boolean yes(Map<String,Object> row,String name) {
        return Boolean.TRUE.equals(row.get(name)) || row.get(name) instanceof Number n && n.intValue()==1;
    }

    @org.springframework.context.event.EventListener(org.springframework.boot.context.event.ApplicationReadyEvent.class)
    void closeDisabledModes() {
        if (!enabled) {
            db.update("DELETE FROM admin_logins");
            db.update("DELETE FROM admin_modes");
        }
    }

    @org.springframework.scheduling.annotation.Scheduled(fixedDelay=300000)
    void expireModes() {
        db.update("DELETE FROM admin_logins WHERE opened<=NOW(6)-INTERVAL 2 HOUR OR pending_until<=NOW(6)");
        db.update("DELETE FROM admin_modes WHERE started<=NOW(6)-INTERVAL 2 HOUR OR touched<=NOW(6)-INTERVAL 15 MINUTE");
    }

    Map<String,Object> membership(SessionAccess.Ticket ticket) {
        if (!enabled) return Map.of();
        return db.queryForList("""
            SELECT authority AS role,valid_until AS expires,
              EXISTS(SELECT 1 FROM admin_modes m WHERE m.user_id=admin_seats.user_id AND device=?
                  AND started>NOW(6)-INTERVAL 2 HOUR AND touched>NOW(6)-INTERVAL 15 MINUTE) AS inMode,
              CASE WHEN deployment_hash IS NOT NULL THEN 'deployment' WHEN accepted_at IS NULL THEN 'offer'
                   WHEN setup_device IS NOT NULL THEN 'recover' ELSE 'bound' END AS stage
            FROM admin_seats WHERE user_id=? AND (valid_until IS NULL OR valid_until>NOW(6))
              AND (accepted_at IS NOT NULL OR invite_until>NOW(6))
            """,AccountController.deviceId(ticket.sessionId),ticket.userId).stream().findFirst().orElse(Map.of());
    }
}
