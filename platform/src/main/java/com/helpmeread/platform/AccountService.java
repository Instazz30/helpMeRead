package com.helpmeread.platform;

import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

@Service
public class AccountService {
    private final JdbcTemplate jdbc;
    private final PasswordEncoder passwords;
    private final SecurityMail mail;
    private final AccountLimits limits;
    private final SessionAccess access;

    public AccountService(JdbcTemplate jdbc, PasswordEncoder passwords, SecurityMail mail, AccountLimits limits, SessionAccess access) {
        this.access = access;
        this.jdbc = jdbc;
        this.passwords = passwords;
        this.mail=mail;
        this.limits=limits;
    }

    static String normalizeEmail(String email) {
        return email.trim().toLowerCase(Locale.ROOT);
    }

    @Transactional
    public Map<String, Object> register(String email, String password, String displayName) {
        String id = UUID.randomUUID().toString();
        String name = displayName.strip();
        if (name.isEmpty() || !email.chars().allMatch(c -> c < 128)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "请填写有效的邮箱和名称。");
        }
        AccountLimits.password(password);
        String hash = passwords.encode(password);
        jdbc.update("UPDATE reader_number_sequence SET last_number=last_number+1 WHERE singleton=1");
        jdbc.update("""
                INSERT INTO users(id,email,password_hash,display_name,reader_number,email_verified_at)
                SELECT ?,?,?,?,last_number,NOW(6) FROM reader_number_sequence WHERE singleton=1
                """, id, normalizeEmail(email), hash, name);
        jdbc.update("INSERT INTO libraries(id,owner_id,name) VALUES (?,?,?)",
                UUID.randomUUID().toString(), id, "我的资料库");
        return account(id);
    }

    public Map<String, Object> account(String userId) {
        return jdbc.queryForObject("""
                SELECT id, email, display_name, reader_number, email_verified_at, created_at FROM users WHERE id=?
                """, (rs, row) -> Map.of("id", rs.getString("id"), "email", rs.getString("email"),
                "displayName", rs.getString("display_name"), "createdAt", rs.getTimestamp("created_at").toInstant(),
                "emailVerified", rs.getTimestamp("email_verified_at")!=null, "readerId", String.format(Locale.ROOT, "%05d", rs.getLong("reader_number"))), userId);
    }

    @Transactional
    public int revokeOthers(SessionAccess.Ticket ticket) {
        access.lockForCommit(ticket);
        int count = jdbc.update("DELETE FROM SPRING_SESSION WHERE PRINCIPAL_NAME=? AND SESSION_ID<>?",
                ticket.userId, ticket.sessionId);
        if (count>0) mail.event(ticket.userId,"退出了其他 "+count+" 个登录",true);
        return count;
    }

    @Transactional
    public void revokeDevice(SessionAccess.Ticket ticket, String target) {
        access.lockForCommit(ticket);
        jdbc.update("DELETE FROM SPRING_SESSION WHERE PRINCIPAL_NAME=? AND SESSION_ID=? AND SESSION_ID<>?",
                ticket.userId, target, ticket.sessionId);
        mail.event(ticket.userId,"退出了指定设备",true);
    }

    public void confirmPassword(String userId, String password) {
        limits.take("password:"+userId,5,300);
        String hash = jdbc.queryForObject("SELECT password_hash FROM users WHERE id=?", String.class, userId);
        if (!passwords.matches(password, hash)) {
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "密码不正确。");
        }
        limits.clear("password:"+userId);
    }

}
