package com.helpmeread.platform;

import com.helpmeread.platform.AdminPermissions.Action;
import java.util.*;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;
import static com.helpmeread.platform.AdminController.*;
import static org.springframework.http.HttpStatus.*;

@Service
class AdminOperations {
    private final JdbcTemplate db;
    private final AccountRecovery recovery;
    private final SecurityMail mail;
    private final AccountLimits limits;
    private final AccountQuota quota;
    private final String appeal;

    AdminOperations(JdbcTemplate db,AccountRecovery recovery,SecurityMail mail,AccountLimits limits,AccountQuota quota,
                    @Value("${READER_APPEAL_CONTACT:请联系邀请人复核}") String appeal) {
        this.db=db; this.recovery=recovery; this.mail=mail; this.limits=limits; this.quota=quota; this.appeal=appeal;
        if (appeal.length()>120) throw new IllegalArgumentException("Appeal contact too long");
    }

    Object perform(Command c,Map<String,Object> policy,Map<String,Object> seat) {
        return switch (c.action.target) {
            case SELF -> throw denied();
            case AUDIT -> audit(c);
            case CASES -> db.queryForList("""
                SELECT c.receipt,c.status,c.updated,u.reader_number AS reader FROM admin_cases c
                JOIN users u ON c.user_id=u.id ORDER BY c.updated DESC LIMIT 40
                """);
            case PLATFORM -> policy(c,policy);
            case INVITATION -> invitation(c,policy);
            case TASK -> task(c,policy);
            case LOOKUP,READER,SEAT -> account(c,seat);
        };
    }

    private String stamp(Command c,Object version) {
        return mail.sign("review:"+c.mode+":"+c.target,String.valueOf(version));
    }
    private void match(Command c,String stamp) {
        if (!SecurityMail.equal(stamp,c.get("stamp"))) throw stale();
    }
    private Object done(Command c) { return Map.of("receipt",c.receipt); }

    private Object account(Command c,Map<String,Object> seat) {
        String query=AccountService.normalizeEmail(c.get("query"));
        if (c.action==Action.lookup && query.matches("[a-f0-9-]{36}")) {
            query=db.queryForList("""
                SELECT u.reader_number FROM admin_cases t JOIN users u ON t.user_id=u.id
                WHERE t.receipt=?
                """,String.class,query).stream().findFirst().orElseThrow(() -> new ResponseStatusException(NOT_FOUND,"没有匹配的账户。"));
        }
        boolean number=query.matches("[0-9]{1,15}");
        if (!number && (c.action!=Action.lookup || !query.contains("@"))) throw bad();
        var user=db.queryForList("""
            SELECT id,email,email_verified_at,created_at,account_state,reader_number,security_version
            FROM users WHERE
            """+(number?"reader_number=?":"email=?")+" FOR UPDATE",number?Long.valueOf(query):query)
                .stream().findFirst().orElseThrow(() -> new ResponseStatusException(NOT_FOUND,"没有匹配的账户。"));
        c.target=(String)user.get("id");
        String state=(String)user.get("account_state");
        String email=(String)user.get("email");
        boolean verified=user.get("email_verified_at")!=null;
        var other=db.queryForList("""
            SELECT seat_id,authority,accepted_at,valid_until,invite_until FROM admin_seats WHERE user_id=?
            AND (valid_until IS NULL OR valid_until>NOW(6)) AND (accepted_at IS NOT NULL OR invite_until>NOW(6)) FOR UPDATE
            """,c.target).stream().findFirst().orElse(Map.of());
        boolean self=c.actor.equals(c.target);
        boolean allowed=c.action.allowsAccount(c.role,self,(String)other.get("authority"));
        // For another person's seat, report a stale revoke confirmation before denying the new state.
        if (!allowed && (self || c.action!=Action.revoke)) throw denied();
        var sessions=db.queryForObject("SELECT COUNT(*) FROM SPRING_SESSION WHERE PRINCIPAL_NAME=? AND EXPIRY_TIME>?",
                Integer.class,c.target,System.currentTimeMillis());
        // A seat has its own stable version. A confirmed revoke must not need audit read access.
        long revision=other.isEmpty()?db.queryForObject("SELECT COALESCE(MAX(seq),0) FROM admin_audit WHERE target=? AND outcome='ok' AND action_name NOT IN ('lookup','events','task')",Long.class,c.target):0L;
        int modes=other.isEmpty()?0:db.queryForObject("""
            SELECT COUNT(*) FROM admin_modes WHERE user_id=?
            AND started>NOW(6)-INTERVAL 2 HOUR AND touched>NOW(6)-INTERVAL 15 MINUTE
            """,Integer.class,c.target);
        var limits=quota.limits(c.target);
        String version=stamp(c,List.of(state,user.get("security_version"),verified,other,sessions,revision,
                modes,limits,quota.storage(),quota.daily()));
        if (c.action==Action.lookup) {
            c.fields("query");
            var result=new LinkedHashMap<String,Object>();
            result.put("reader",String.format(Locale.ROOT,"%05d",((Number)user.get("reader_number")).longValue()));
            result.put("email",mask(email));
            result.put("verified",verified);
            result.put("created",user.get("created_at"));
            result.put("state",state);
            result.put("sessions",sessions);
            result.put("stamp",version);
            result.put("usage",quota.usage(c.target,limits));
            if (c.supervisor()) {
                result.put("adminModes",modes);
                result.put("defaultStorage",quota.storage());
                result.put("defaultDaily",quota.daily());
            }
            result.put("role",other.get("authority"));
            result.put("accepted",other.get("accepted_at")!=null);
            result.put("expires",other.get(other.get("accepted_at")==null?"invite_until":"valid_until"));
            result.put("history",db.queryForList("SELECT receipt,status,updated FROM admin_cases WHERE user_id=? ORDER BY updated DESC LIMIT 8",c.target));
            return result;
        }
        match(c,version);
        if (!allowed) throw denied();
        switch (c.action) {
            case events -> {
                return db.queryForList("""
                    SELECT detail,occurred_at AS happened FROM account_events
                    WHERE user_id=? AND occurred_at>NOW()-INTERVAL 30 DAY ORDER BY id DESC LIMIT 40
                    """,c.target);
            }
            case forgot -> {
                c.fields("query","stamp");
                if (!verified || !state.equals("active")) throw denied();
                recovery.forgot(email);
                c.transition="reset requested";
            }
            case signout -> {
                if (!state.equals("active")) throw stale();
                db.update("UPDATE users SET security_version=security_version+1 WHERE id=?",c.target);
                c.transition="sessions "+sessions+" -> 0";
                notify(c,"所有设备已退出，请重新登录");
            }
            case freeze,unfreeze,disable,enable -> {
                String next=switch (c.action) {
                    case freeze -> Set.of("active","deleting").contains(state)?"frozen":null;
                    case unfreeze -> state.equals("frozen")?"active":null;
                    case disable -> state.equals("active")?"disabled":null;
                    case enable -> state.equals("disabled")?"active":null;
                    default -> null;
                };
                if (next==null || !db.queryForList("SELECT 1 FROM account_deletions WHERE user_id=? AND started_at IS NOT NULL",c.target).isEmpty())
                    throw stale();
                db.update("UPDATE users SET account_state=? WHERE id=?",next,c.target);
                c.transition=state+" -> "+db.queryForObject("SELECT account_state FROM users WHERE id=?",String.class,c.target);
                openCase(c);
                notify(c,"账户状态变更");
            }
            case openCase -> {
                openCase(c);
                c.transition="case opened";
            }
            case updateCase -> {
                String status=c.get("status");
                if (!Set.of("working","resolved","mistake").contains(status)) throw bad();
                var prior=db.queryForList("""
                    SELECT receipt,status FROM admin_cases WHERE receipt=? AND user_id=?
                    AND status IN ('open','working') FOR UPDATE
                    """,c.get("case"),c.target).stream().findFirst().orElseThrow(AdminController::stale);
                db.update("UPDATE admin_cases SET handler=?,status=?,updated=NOW(6) WHERE receipt=?",
                        c.actor,status,prior.get("receipt"));
                c.transition=prior.get("receipt")+" "+prior.get("status")+" -> "+status;
                notify(c,"安全事件已更新 · "+switch (status) {case "working" -> "处理中"; case "resolved" -> "已解决"; default -> "误报";});
            }
            case grant -> {
                String role=c.get("role");
                if (!state.equals("active") || !verified || !Set.of("security","support").contains(role)) throw denied();
                int days=c.number("days",1,90);
                db.update("DELETE FROM admin_seats WHERE user_id=?",c.target);
                db.update("""
                    INSERT INTO admin_seats(user_id,seat_id,authority,issuer,issuer_seat,invited_version,invite_until,valid_until)
                    VALUES(?,UUID(),?,?,?,?,NOW(6)+INTERVAL 1 DAY,TIMESTAMPADD(DAY,?,NOW(6)))
                    """,c.target,role,c.actor,seat.get("seat_id"),user.get("security_version"),days);
                c.transition="reader -> "+role+" pending "+days+"d";
                String entry=c.ticket.adminLogin?"通过私网管理入口登录":"打开账户与安全";
                notify(c,"收到"+(role.equals("support")?"客服":"安全管理员")+"邀请，有效任期 "+days+" 天。请在 24 小时内"+entry+"，确认身份并绑定验证器");
            }
            case revoke -> {
                c.transition=other.get("authority")+" -> reader";
                db.update("DELETE FROM admin_seats WHERE user_id=? OR (issuer=? AND accepted_at IS NULL)",c.target,c.target);
                notify(c,"管理资格或邀请已撤回，个人阅读不受影响");
            }
            case quota -> {
                int days=c.number("days",1,30);
                int storage=c.number("storage",1,quota.storage()*2);
                int ai=c.number("daily",0,quota.daily()*2);
                db.update("""
                    REPLACE INTO account_quota(user_id,storage_mb,daily_ai,until_at)
                    VALUES(?,?,?,TIMESTAMPADD(DAY,?,NOW(6)))
                    """,c.target,storage,ai,days);
                String next=storage+"MB "+ai+"/day "+days+"d";
                c.transition=limits.get("storage")+"MB "+limits.get("daily")+"/day -> "+next;
                notify(c,"临时额度已更新 · "+next);
            }
            default -> throw denied();
        }
        return done(c);
    }

    private void openCase(Command c) {
        db.update("INSERT INTO admin_cases(receipt,user_id,handler,status) VALUES(?,?,?,'open')",c.receipt,c.target,c.actor);
    }
    static String reason(String category) {
        return switch (category) {
            case "support" -> "读者求助"; case "risk" -> "安全风险"; case "abuse" -> "违规";
            case "appeal" -> "申诉复核"; case "duty" -> "人员交接"; case "capacity" -> "容量调整";
            default -> "故障排查";
        };
    }

    private void notify(Command c,String message) {
        mail.event(c.target,message+" · "+reason(c.reason)+" · 处理编号 "+c.receipt+" · "+appeal,true);
    }
    private static String mask(String email) {
        return email.substring(0,1)+"***"+email.substring(email.indexOf('@'));
    }

    private Object policy(Command c,Map<String,Object> policy) {
        String version=stamp(c,policy);
        if (c.action==Action.overview) {
            var data=new LinkedHashMap<>(policy);
            data.put("stamp",version);
            data.put("storage",quota.storage());
            data.put("daily",quota.daily());
            data.put("bytes",db.queryForObject("SELECT COALESCE(SUM(byte_size),0) FROM document_versions",Long.class));
            data.put("jobs",db.queryForList("SELECT state,COUNT(*) AS total FROM parse_jobs GROUP BY state"));
            data.put("calls",db.queryForObject("SELECT COUNT(*) FROM ai_requests WHERE started>=UTC_DATE() AND finished",Long.class));
            data.put("estimateFen",quota.estimate());
            return data;
        }
        match(c,version);
        String feature=c.get("feature");
        if (!Set.of("registration","parsing").contains(feature)) throw bad();
        boolean next=!yes(policy,feature);
        db.update("UPDATE admin_policy SET "+feature+"=?,revision=revision+1 WHERE singleton=1",next);
        c.transition=feature+" "+(!next)+" -> "+next;
        return done(c);
    }

    private Object invitation(Command c,Map<String,Object> policy) {
        c.fields("address","stamp");
        String email=AccountService.normalizeEmail(c.get("address"));
        if (!email.matches("[a-z0-9][a-z0-9._%+-]{0,63}@[a-z0-9-]+(?:[.][a-z0-9-]+)+")) throw bad();
        var prior=db.queryForList("""
            SELECT id,CASE WHEN state<>'open' THEN state WHEN expires_at<=NOW(6) THEN 'expired'
                WHEN delivered_at IS NULL THEN 'queued' ELSE 'sent' END AS status
            FROM account_mail WHERE email=? AND kind='invite' ORDER BY created_at DESC LIMIT 1 FOR UPDATE
            """,email).stream().findFirst().orElse(Map.of());
        String version=stamp(c,email+prior);
        if (c.action==Action.invitation)
            return Map.of("email",mask(email),"status",prior.getOrDefault("status","none"),"stamp",version);
        match(c,version);
        if (c.action==Action.invite) {
            if (!yes(policy,"registration")) throw denied();
            limits.take("reader-invite:"+email,5,3600);
        }
        int count=db.update("UPDATE account_mail SET state='revoked' WHERE email=? AND kind='invite' AND state='open'",email);
        if (c.action==Action.invite) c.target=mail.queue("invite",email,null,null,null,null,7*1440);
        else if (count==0) throw stale();
        else c.target=(String)prior.get("id");
        c.transition=prior.getOrDefault("status","none")+" -> "+(c.action==Action.invite?"queued":"revoked");
        return done(c);
    }

    private Object task(Command c,Map<String,Object> policy) {
        int task=c.number("job",1,999999999);
        var job=db.queryForList("""
            SELECT p.state,p.attempts,p.updated_at,u.id,u.account_state FROM parse_jobs p
            JOIN document_versions v ON p.version_id=v.id JOIN documents d ON d.id=v.document_id
            JOIN libraries l ON d.library_id=l.id JOIN users u ON u.id=l.owner_id WHERE p.version_id=? FOR UPDATE
            """,task).stream().findFirst().orElseThrow(AdminController::denied);
        c.target=(String)job.get("id");
        if (c.target.equals(c.actor) || !db.queryForList("""
            SELECT 1 FROM admin_seats WHERE user_id=? AND (valid_until IS NULL OR valid_until>NOW(6))
              AND (accepted_at IS NOT NULL OR invite_until>NOW(6))
            """,c.target).isEmpty()) throw denied();
        String version=stamp(c,task+job.toString());
        c.transition="job "+task;
        if (c.action==Action.task) return Map.of("job",task,"state",job.get("state"),"attempts",job.get("attempts"),
                "error","failed".equals(job.get("state"))?"PARSE_FAILED":"","stamp",version);
        match(c,version);
        if (!yes(policy,"parsing") || !"active".equals(job.get("account_state")) || !"failed".equals(job.get("state"))) throw denied();
        db.update("UPDATE parse_jobs SET state='queued',attempts=0,error=NULL,lease_token=NULL,lease_until=NULL,next_attempt_at=NOW(6),updated_at=NOW(6) WHERE version_id=?",task);
        c.transition="job "+task+" failed -> queued";
        return done(c);
    }

    private Object audit(Command c) {
        String sql="SELECT receipt,happened,actor,authority,action_name AS action,target,reason,outcome,transition FROM admin_audit WHERE 1=1";
        if (!c.supervisor()) sql+=" AND authority<>'deployment' AND action_name IN ('events','signout','freeze','unfreeze','enable','disable','openCase','updateCase','enter','recover','leave','leaveAll','accept')";
        var args=new ArrayList<Object>();
        for (String field:List.of("actor","target","receipt","action_name","outcome")) {
            if (c.get(field).isEmpty()) continue;
            sql+=" AND "+field+"=?";
            args.add(c.get(field));
        }
        for (String field:List.of("from","until")) {
            if (c.get(field).isEmpty()) continue;
            if (!c.get(field).matches("[0-9]{4}-[0-9]{2}-[0-9]{2}")) throw bad();
            sql+=field.equals("from")?" AND happened>=?":" AND happened<DATE_ADD(?,INTERVAL 1 DAY)";
            args.add(c.get(field));
        }
        return db.queryForList(sql+" ORDER BY seq DESC LIMIT 50",args.toArray());
    }
}
