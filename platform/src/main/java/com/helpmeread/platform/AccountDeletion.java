package com.helpmeread.platform;

import java.time.Instant;
import java.util.Map;
import java.util.UUID;
import org.springframework.context.annotation.DependsOn;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.server.ResponseStatusException;

@Service
@DependsOn("flyway")
public class AccountDeletion {
    private final JdbcTemplate db;
    private final TransactionTemplate tx;
    private final AccountService accounts;
    private final SessionAccess access;
    private final SecurityMail mail;
    private final AccountLimits limits;
    private final org.springframework.security.crypto.password.PasswordEncoder encoder;
    private final String placeholder;
    private final DeletionLedger ledger;
    private static final org.slf4j.Logger log=org.slf4j.LoggerFactory.getLogger(AccountDeletion.class);

    AccountDeletion(JdbcTemplate db,TransactionTemplate tx,AccountService accounts,SessionAccess access,
                    AccountLimits limits,org.springframework.security.crypto.password.PasswordEncoder encoder,
                    SecurityMail mail,DeletionLedger ledger) {
        this.db=db; this.tx=tx; this.accounts=accounts; this.access=access; this.mail=mail; this.ledger=ledger;
        this.limits=limits; this.encoder=encoder; this.placeholder=encoder.encode(UUID.randomUUID().toString());
    }

    @Transactional
    public Map<String,Object> request(SessionAccess.Ticket ticket,String password) {
        String uid=ticket.userId;
        db.queryForMap("SELECT id FROM users WHERE id=? FOR UPDATE",uid);
        access.lockForCommit(ticket);
        accounts.confirmPassword(uid,password);
        if (!db.queryForList("SELECT 1 FROM admin_seats WHERE user_id=? AND accepted_at IS NOT NULL AND (valid_until IS NULL OR valid_until>NOW(6)) FOR UPDATE",uid).isEmpty())
            throw new org.springframework.web.server.ResponseStatusException(org.springframework.http.HttpStatus.CONFLICT,"请先交接并撤销管理资格。");
        String receipt=UUID.randomUUID().toString();
        db.update("INSERT INTO account_deletions(user_id,receipt,due_at) VALUES(?,?,NOW(6)+INTERVAL 7 DAY)",uid,receipt);
        db.update("UPDATE users SET account_state='deleting' WHERE id=?",uid);
        db.update("UPDATE account_mail SET state='revoked' WHERE user_id=? AND kind IN ('reset','verify')",uid);
        Instant due=deadline(uid);
        mail.event(uid,"已申请注销账户。可在 "+due+" 前用原密码撤销注销",true);
        return Map.of("receipt",receipt,"dueAt",due);
    }

    Instant deadline(String uid) {
        return db.query("SELECT due_at FROM account_deletions WHERE user_id=? AND due_at>NOW(6) AND started_at IS NULL AND paused_at IS NULL",
                (rs,n)->rs.getTimestamp(1).toInstant(),uid).stream().findFirst().orElse(null);
    }

    @Transactional
    public void cancel(String email,String password) {
        limits.take("cancel:"+email,5,300);
        var row=db.queryForList("SELECT id,password_hash FROM users WHERE email=? AND account_state='deleting' FOR UPDATE",email);
        String hash=row.isEmpty()?placeholder:(String)row.getFirst().get("password_hash");
        if (!encoder.matches(password,hash) || row.isEmpty()) throw invalid();
        String uid=(String)row.getFirst().get("id");
        if (db.update("DELETE FROM account_deletions WHERE user_id=? AND due_at>NOW(6) AND started_at IS NULL AND paused_at IS NULL",uid)!=1)
            throw invalid();
        db.update("UPDATE users SET account_state='active' WHERE id=?",uid);
        mail.event(uid,"已撤销注销，请重新登录",true);
    }

    private static ResponseStatusException invalid() {
        return new ResponseStatusException(HttpStatus.BAD_REQUEST,"无法撤销，请检查登录信息和撤销期限。");
    }

    private record Job(String uid,String receipt) {}
    private Job claim() {
        var rows=db.queryForList("""
            SELECT d.user_id,d.receipt,d.started_at FROM account_deletions d JOIN users u ON u.id=d.user_id
            WHERE u.account_state='deleting' AND d.paused_at IS NULL AND d.due_at<=NOW(6) AND d.retry_at<=NOW(6)
            ORDER BY d.due_at LIMIT 1 FOR UPDATE SKIP LOCKED
            """);
        if (rows.isEmpty()) return null;
        var row=rows.getFirst();
        var job=new Job((String)row.get("user_id"),(String)row.get("receipt"));
        if (row.get("started_at")==null) {
            db.update("""
                INSERT INTO deletion_files(receipt,object_key)
                SELECT DISTINCT ?,v.object_key FROM document_versions v JOIN documents d ON d.id=v.document_id
                JOIN libraries l ON d.library_id=l.id WHERE l.owner_id=?
                """,job.receipt,job.uid);
        }
        db.update("""
            UPDATE account_deletions SET started_at=COALESCE(started_at,NOW(6)),attempts=attempts+1,
            retry_at=NOW(6)+INTERVAL 1 MINUTE WHERE receipt=?
            """,job.receipt);
        ledger.recordAccount(job.uid,job.receipt);
        return job;
    }

    @Scheduled(fixedDelay=3000)
    public void sweep() {
        Job job=tx.execute(status->claim());
        if (job==null) return;
        try {
            ledger.publish(job.uid+".deleted");
            for (String key : db.queryForList("SELECT object_key FROM deletion_files WHERE receipt=?",String.class,job.receipt)) {
                if (!db.queryForList("""
                        SELECT 1 FROM document_versions v JOIN documents d ON d.id=v.document_id
                        JOIN libraries l ON l.id=d.library_id WHERE v.object_key=? AND l.owner_id<>? LIMIT 1
                        """, key,job.uid).isEmpty()) throw new IllegalStateException("Shared original");
                ledger.remove(key);
                db.update("DELETE FROM deletion_files WHERE receipt=? AND object_key=?",job.receipt,key);
            }
            tx.executeWithoutResult(status -> finish(job));
        } catch (Exception failure) {
            log.warn("Pending account cleanup receipt={}, failure={}",job.receipt,failure.getClass().getSimpleName());
        }
    }

    private void finish(Job job) {
        var rows=db.queryForList("""
            SELECT l.id FROM users u JOIN account_deletions d ON u.id=d.user_id JOIN libraries l ON l.owner_id=u.id
            WHERE u.id=? AND d.receipt=? AND u.account_state='deleting' AND d.started_at IS NOT NULL
            AND NOT EXISTS(SELECT 1 FROM deletion_files WHERE receipt=d.receipt) FOR UPDATE
            """,String.class,job.uid,job.receipt);
        if (rows.isEmpty()) return;
        String library=rows.getFirst();
        db.update("DELETE FROM documents WHERE library_id=?",library);
        db.update("DELETE FROM folders WHERE library_id=?",library);
        db.update("DELETE FROM libraries WHERE id=?",library);
        db.update("DELETE FROM SPRING_SESSION WHERE PRINCIPAL_NAME=?",job.uid);
        db.update("DELETE FROM account_mail WHERE user_id=? OR email=(SELECT email FROM users WHERE id=?)",job.uid,job.uid);
        db.update("DELETE FROM users WHERE id=?",job.uid);
    }

    @Scheduled(fixedDelay=3600000)
    public void expire() {
        db.update("DELETE FROM security_limits WHERE until_at<NOW(6)");
        db.update("DELETE FROM account_events WHERE occurred_at<NOW(6)-INTERVAL 30 DAY");
        db.update("DELETE FROM account_mail WHERE expires_at<NOW(6)");
    }
}
