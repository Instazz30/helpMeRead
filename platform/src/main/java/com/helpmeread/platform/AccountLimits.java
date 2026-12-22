package com.helpmeread.platform;

import java.util.Locale;
import java.util.Set;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

@Service
public class AccountLimits {
    private final JdbcTemplate db;
    private final SecurityMail mail;
    AccountLimits(JdbcTemplate db, SecurityMail mail) { this.db=db; this.mail=mail; }

    public static void password(String value) {
        if (value==null || !value.matches("[A-Za-z0-9]{8,14}")
                || !value.matches(".*[A-Za-z].*") || !value.matches(".*[0-9].*"))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"新密码须为 8～14 位，仅限英文字母和数字，且两者都要有。");
        String simple=value.strip().toLowerCase(Locale.ROOT);
        if (simple.matches("(?s)(.{1,8})\\1+|(?:password|qwerty|letmein|admin|helpmeread|iloveyou)[0-9!@#._-]*")
                || "012345678901234567890123456789abcdefghijklmnopqrstuvwxyz".contains(simple)
                || Set.of("correct horse battery staple","1234567890qwerty","qwertyuiopasdfghjkl").contains(simple))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"密码过于常见，请换用不易猜到的长口令。");
    }

    // Rate limits survive rejected credential transactions and apply to all instances.
    @Transactional(propagation=Propagation.REQUIRES_NEW, noRollbackFor=ResponseStatusException.class)
    public void take(String key, int max, int seconds) {
        var row=increment(key,seconds);
        if (((Number)row.get("attempts")).intValue()>max)
            throw new ResponseStatusException(HttpStatus.TOO_MANY_REQUESTS,"操作频繁，请在 "+row.get("wait_seconds")+" 秒后重试。");
    }

    // The alert counter has its own namespace and never locks out a user.
    @Transactional(propagation=Propagation.REQUIRES_NEW)
    public boolean alertThreshold(String group,String actor) {
        var row=increment("admin-alert:"+group+":"+actor,300);
        return ((Number)row.get("attempts")).intValue()==5;
    }

    private java.util.Map<String,Object> increment(String key,int seconds) {
        String bucket=mail.sign("limit",key);
        db.update("""
            INSERT INTO security_limits VALUES(?,1,TIMESTAMPADD(SECOND,?,NOW(6)))
            ON DUPLICATE KEY UPDATE attempts=IF(until_at<=NOW(6),1,attempts+1),
              until_at=IF(until_at<=NOW(6),TIMESTAMPADD(SECOND,?,NOW(6)),until_at)
            """,bucket,seconds,seconds);
        return db.queryForMap("SELECT attempts,TIMESTAMPDIFF(SECOND,NOW(6),until_at)+1 AS wait_seconds FROM security_limits WHERE bucket=?",bucket);
    }
    public void clear(String key) {
        db.update("DELETE FROM security_limits WHERE bucket=?",mail.sign("limit",key));
    }
    public void sending(String email) {
        take("cooldown:"+email,1,60);
        take("hour:"+email,5,3600);
    }
}
