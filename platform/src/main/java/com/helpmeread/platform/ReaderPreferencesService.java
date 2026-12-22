package com.helpmeread.platform;

import java.time.Instant;
import java.util.Set;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

@Service
public class ReaderPreferencesService {
    public record Settings(String accountId, long revision, String theme, int fontSize, String width,
                           Instant updatedAt, String clientId, long sequence) {}
    private final JdbcTemplate jdbc;

    public ReaderPreferencesService(JdbcTemplate jdbc) { this.jdbc = jdbc; }

    private String account(String userId, boolean lock) {
        return jdbc.queryForObject("SELECT id FROM users WHERE id=? AND account_state='active'" + (lock ? " FOR UPDATE" : ""), String.class, userId);
    }

    private Settings settings(String user) {
        return jdbc.query("SELECT * FROM reader_preferences WHERE user_id=?", (rs, n) -> new Settings(user,
                rs.getLong("revision"), rs.getString("theme"), rs.getInt("font_size"), rs.getString("reading_width"),
                rs.getTimestamp("updated_at").toInstant(), rs.getString("client_id"), rs.getLong("client_sequence")), user)
                .stream().findFirst().orElse(new Settings(user, 0, "system", 17, "standard", null, null, 0));
    }

    @Transactional(readOnly=true)
    public Settings read(String userId) { return settings(account(userId, false)); }

    @Transactional
    public Settings save(SessionAccess.Ticket ticket, ReaderPreferencesController.Patch input) {
        String userId = ticket.writer();
        if ((input.theme() == null && input.fontSize() == null && input.width() == null)
                || (input.fontSize() != null && !Set.of(15, 17, 19, 21).contains(input.fontSize())))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "请选择有效的阅读设置。");
        String user = account(userId, true);
        if (!user.equals(input.accountId())) throw new ResponseStatusException(HttpStatus.FORBIDDEN, "登录账号已变化，请重新打开阅读器。");
        var current = settings(user);
        String theme = input.theme() == null ? current.theme() : input.theme();
        int size = input.fontSize() == null ? current.fontSize() : input.fontSize();
        String width = input.width() == null ? current.width() : input.width();
        boolean sameClient = input.clientId().equals(current.clientId());
        if (sameClient && input.sequence() == current.sequence() && theme.equals(current.theme())
                && size == current.fontSize() && width.equals(current.width())) return current;
        if (input.revision() > current.revision() || (sameClient && input.sequence() <= current.sequence())
                || (!sameClient && input.revision() != current.revision()))
            throw new ResponseStatusException(HttpStatus.CONFLICT, "其他设备已更新阅读设置，请读取最新设置后重试。");
        jdbc.update("""
                INSERT INTO reader_preferences(user_id,theme,font_size,reading_width,revision,client_id,client_sequence)
                VALUES (?,?,?,?,1,?,?) ON DUPLICATE KEY UPDATE theme=?,font_size=?,reading_width=?,
                revision=revision+1,client_id=?,client_sequence=?,updated_at=CURRENT_TIMESTAMP(6)
                """, user, theme, size, width, input.clientId(), input.sequence(), theme, size, width, input.clientId(), input.sequence());
        return settings(user);
    }
}
