package com.helpmeread.platform;

import java.util.Map;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;

@Service
public class AccountRecovery {
    private final JdbcTemplate db;
    private final AdminFactors factors;
    private final AccountService accounts;
    private final SessionAccess access;
    private final SecurityMail mail;
    private final AccountLimits limits;
    private final PasswordEncoder passwords;
    private final boolean selfSignup;

    public boolean selfSignupEnabled() { return selfSignup; }

    AccountRecovery(AdminFactors factors,JdbcTemplate db,AccountService accounts,SessionAccess access,SecurityMail mail,
                    AccountLimits limits,PasswordEncoder passwords,
                    @org.springframework.beans.factory.annotation.Value("${READER_SELF_SIGNUP:false}") boolean selfSignup) {
        this.selfSignup=selfSignup;
        this.factors=factors; this.db=db; this.accounts=accounts; this.access=access; this.mail=mail; this.limits=limits; this.passwords=passwords;
    }

    private static ResponseStatusException invalid() {
        return new ResponseStatusException(BAD_REQUEST,"凭证无效或已过期，请重新申请。");
    }

    private Map<String,Object> open(String kind,String id) {
        if (id==null) throw invalid();
        return db.queryForList("""
            SELECT * FROM account_mail WHERE id=? AND kind=? AND state='open' AND expires_at>NOW(6)
            AND delivered_at IS NOT NULL AND failures<5 FOR UPDATE
            """,id,kind).stream().findFirst().orElseThrow(AccountRecovery::invalid);
    }

    private void consume(Object id) {
        if (db.update("UPDATE account_mail SET state='used' WHERE id=? AND state='open' AND expires_at>NOW(6)",id)!=1)
            throw invalid();
    }

    private void revoke(String uid) {
        db.update("UPDATE account_mail FORCE INDEX(owner) SET state='revoked' WHERE user_id=? AND kind IN ('reset','verify') AND state='open'",uid);
    }

    private void requireRegistration() {
        if (!db.queryForObject("SELECT registration FROM admin_policy WHERE singleton=1 FOR SHARE",Boolean.class))
            throw new ResponseStatusException(FORBIDDEN,"注册已暂停。");
    }

    @Transactional
    public Map<String,String> signup(String email,String source) {
        if (!selfSignup) throw new ResponseStatusException(FORBIDDEN,"未开放自助注册。");
        requireRegistration();
        if (!email.matches("[a-z0-9._%+'-]+@[a-z0-9.-]+[.][a-z0-9-]+"))
            throw new ResponseStatusException(BAD_REQUEST,"请填写有效的邮箱。");
        limits.take("signup:ip:"+source,12,3600);
        limits.sending(email);
        limits.take("signup:hour",60,3600);
        limits.take("signup:day",200,86400);
        // Do not disclose account existence before proof of ownership.
        db.update("""
            UPDATE account_mail FORCE INDEX(recipient) SET state='revoked'
            WHERE email=? AND kind='join' AND invitation IS NULL AND state<>'revoked'
            """,email);
        String id=mail.queue("join",email,null,null,null,null,10);
        return Map.of("id",id,"token",mail.token("signup",id));
    }

    @Transactional
    public String invite(String token, boolean send) {
        requireRegistration();
        var invitation=open("invite",mail.tokenId("invite",token));
        String email=(String)invitation.get("email");
        if (!send) return email.substring(0,1)+"***"+email.substring(email.indexOf('@'));
        limits.sending(email);
        String id=(String)invitation.get("id");
        db.update("UPDATE account_mail FORCE INDEX(recipient) SET state='revoked' WHERE email=? AND kind='join' AND invitation=? AND state<>'revoked'",email,id);
        return mail.queue("join",email,null,null,id,null,10);
    }

    // Return an ordinary failure result so the failed attempt is committed.
    private boolean check(Map<String,Object> row,String value) {
        String id=(String)row.get("id");
        if (SecurityMail.equal(mail.code((String)row.get("kind"),id),value)) return true;
        db.update("UPDATE account_mail SET failures=failures+1 WHERE id=?",id);
        return false;
    }

    @Transactional
    public String prove(String token, String id, String code) {
        requireRegistration();
        boolean signup=selfSignup && id.equals(mail.tokenId("signup",token));
        Object invitation=signup ? null : open("invite",mail.tokenId("invite",token)).get("id");
        var row=open("join",id);
        if (!id.equals(row.get("id")) || !java.util.Objects.equals(invitation,row.get("invitation"))) throw invalid();
        if (!check(row,code)) return null;
        consume(id);
        return mail.token("proof",id);
    }

    @Transactional
    public String register(String token,String proof,String name,String password) {
        requireRegistration();
        String id=mail.tokenId("proof",proof);
        if (id==null) throw invalid();
        boolean signup=selfSignup && id.equals(mail.tokenId("signup",token));
        var invitation=signup ? null : open("invite",mail.tokenId("invite",token));
        var challenge=db.queryForList("""
                SELECT email,invitation FROM account_mail WHERE id=? AND kind='join'
                AND state='used' AND expires_at>NOW(6) FOR UPDATE
                """,id).stream().findFirst().orElseThrow(AccountRecovery::invalid);
        String email=(String)challenge.get("email");
        if (signup ? challenge.get("invitation")!=null :
                !invitation.get("id").equals(challenge.get("invitation")) || !invitation.get("email").equals(email))
            throw invalid();
        if (db.update("UPDATE account_mail SET state='revoked' WHERE id=? AND state='used' AND expires_at>NOW(6)",id)!=1)
            throw invalid();
        if (!db.queryForList("SELECT id FROM users WHERE email=?",email).isEmpty())
            throw new ResponseStatusException(CONFLICT,"此邮箱已有关联账户，请登录或使用找回密码。");
        if (!signup) consume(invitation.get("id"));
        var user=accounts.register(email,password,name);
        mail.event((String)user.get("id"),"完成邮箱验证并创建账户",false);
        return email;
    }

    private Map<String,Object> lock(SessionAccess.Ticket ticket) {
        var user=db.queryForMap("SELECT * FROM users WHERE id=? FOR UPDATE",ticket.userId);
        access.lockForCommit(ticket);
        return user;
    }

    @Transactional
    public String verifyStart(SessionAccess.Ticket ticket,String email,String password) {
        var user=lock(ticket);
        if (user.get("email_verified_at")!=null) throw invalid();
        accounts.confirmPassword(ticket.userId,password);
        limits.take("verification:"+ticket.userId,5,3600);
        limits.sending(email);
        revoke(ticket.userId);
        return mail.queue("verify",email,ticket.userId,ticket.version,null,null,10);
    }

    @Transactional
    public boolean verify(SessionAccess.Ticket ticket,String id,String code,String password) {
        var user=lock(ticket);
        var row=open("verify",id);
        if (user.get("email_verified_at")!=null || !ticket.userId.equals(row.get("user_id"))
                || !Long.valueOf(ticket.version).equals(row.get("version"))) throw invalid();
        accounts.confirmPassword(ticket.userId,password);
        if (!check(row,code)) return false;
        if (!db.queryForList("SELECT id FROM users WHERE email=? AND id<>?",row.get("email"),ticket.userId).isEmpty())
            throw new ResponseStatusException(CONFLICT,"暂时无法使用该地址，请换一个邮箱。");
        consume(id);
        db.update("UPDATE users SET email=?,email_verified_at=NOW(6),security_version=security_version+1 WHERE id=?",
                row.get("email"),ticket.userId);
        revoke(ticket.userId);
        mail.event(ticket.userId,"登录邮箱已验证，所有旧登录已退出",true);
        return true;
    }

    @Transactional
    public void forgot(String email) {
        limits.sending(email);
        var users=db.queryForList("""
            SELECT id,security_version FROM users WHERE email=? AND email_verified_at IS NOT NULL
            AND account_state='active' FOR UPDATE
            """,email);
        if (users.isEmpty()) return;
        var user=users.getFirst();
        String uid=(String)user.get("id");
        revoke(uid);
        mail.queue("reset",email,uid,(Long)user.get("security_version"),null,null,15);
    }

    @Transactional
    public void reset(String token,String password,String code) {
        AccountLimits.password(password);
        String id=mail.tokenId("reset",token);
        if (id==null) throw invalid();
        String uid=db.queryForList("SELECT user_id FROM account_mail WHERE id=? AND kind='reset'",String.class,id)
                .stream().findFirst().orElseThrow(AccountRecovery::invalid);
        var user=db.queryForList("SELECT * FROM users WHERE id=? AND account_state='active' FOR UPDATE",uid)
                .stream().findFirst().orElseThrow(AccountRecovery::invalid);
        var row=open("reset",id);
        if (user.get("email_verified_at")==null || !row.get("email").equals(user.get("email"))
                || !row.get("version").equals(user.get("security_version"))) throw invalid();
        factors.passwordChange(uid,code);
        consume(id);
        replace(uid,password,"已通过邮箱重置密码，所有设备已退出");
    }

    private void replace(String uid,String password,String detail) {
        db.update("UPDATE users SET password_hash=? WHERE id=?",passwords.encode(password),uid);
        revoke(uid);
        mail.event(uid,detail,true);
    }

    @Transactional
    public void change(SessionAccess.Ticket ticket,String old,String password,String code) {
        AccountLimits.password(password);
        lock(ticket);
        accounts.confirmPassword(ticket.userId,old);
        if (old.equals(password)) throw new ResponseStatusException(BAD_REQUEST,"新密码需要与当前密码不同。");
        factors.passwordChange(ticket.userId,code);
        replace(ticket.userId,password,"已修改密码，其他设备已退出");
    }
}
