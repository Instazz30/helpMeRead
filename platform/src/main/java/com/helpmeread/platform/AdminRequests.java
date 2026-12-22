package com.helpmeread.platform;

import java.util.Map;
import java.util.TreeMap;
import java.util.function.Supplier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.TransactionStatus;
import tools.jackson.databind.ObjectMapper;
import static com.helpmeread.platform.AdminController.*;
import static org.springframework.http.HttpStatus.CONFLICT;

/** Called with the policy and current appointment locked in the command transaction. */
@Service
class AdminRequests {
    private final JdbcTemplate db;
    private final SecurityMail mail;
    private final ObjectMapper json;

    AdminRequests(JdbcTemplate db,SecurityMail mail,ObjectMapper json) {
        this.db=db; this.mail=mail; this.json=json;
    }

    private String validate(String id) {
        if (!id.matches("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")) throw bad();
        return id;
    }

    Object result(Command c,String seat) {
        c.fields("requestId");
        String id=validate(c.get("requestId"));
        var rows=db.queryForList("""
            SELECT receipt,action_name AS action,outcome,FLOOR(UNIX_TIMESTAMP(recorded_at)*1000) AS recordedAt
            FROM admin_requests WHERE request_id=? AND actor=? AND seat_id=?
            """,id,c.actor,seat);
        if (rows.isEmpty() || !AdminPermissions.Action.valueOf((String)rows.getFirst().get("action")).allows(c.role))
            return Map.of("requestId",id,"outcome","unconfirmed");
        var result=rows.getFirst();
        c.transition="receipt "+result.get("receipt");
        result.put("requestId",id);
        return result;
    }

    Object perform(Command c,String seat,TransactionStatus tx,Supplier<Object> operation) {
        String id=validate(c.requestId);
        String fingerprint=mail.sign("admin-write:"+c.actor+":"+seat+":"+id,
                json.writeValueAsString(new TreeMap<>(c.input)));
        var prior=db.queryForList("SELECT fingerprint,receipt,outcome FROM admin_requests WHERE request_id=?",id);
        if (!prior.isEmpty()) {
            var row=prior.getFirst();
            if (!SecurityMail.equal((String)row.get("fingerprint"),fingerprint))
                throw new AdminFailure(CONFLICT,"ADMIN_REQUEST_CONFLICT","操作编号已被使用，请核对原操作。");
            c.replay=true;
            return switch ((String)row.get("outcome")) {
                case "completed" -> Map.of("receipt",row.get("receipt"));
                case "denied" -> denied();
                case "stale" -> stale();
                default -> throw new IllegalStateException();
            };
        }

        Object result;
        String outcome="completed";
        var point=tx.createSavepoint();
        try {
            result=operation.get();
        } catch (AdminFailure failure) {
            // Only persist definitive business refusals. Never commit partial effects.
            if (tx.isRollbackOnly()) throw failure;
            outcome=switch (failure.code) {
                case "ADMIN_TARGET_CHANGED" -> "stale";
                case "ADMIN_FORBIDDEN" -> "denied";
                default -> throw failure;
            };
            tx.rollbackToSavepoint(point);
            result=failure;
        }
        tx.releaseSavepoint(point);
        db.update("""
            INSERT INTO admin_requests(request_id,actor,seat_id,action_name,fingerprint,receipt,outcome)
            VALUES(?,?,?,?,?,?,?)
            """,id,c.actor,seat,c.action.name(),fingerprint,c.receipt,outcome);
        return result;
    }
}
