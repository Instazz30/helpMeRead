package com.helpmeread.platform;

import java.time.Instant;
import java.util.List;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;
import tools.jackson.databind.ObjectMapper;

@Service
public class ReadingProgressService {
    public record Progress(String accountId, long revision, ReaderService.ReadingPoint position, boolean exact,
                           Instant updatedAt, String clientId, long sequence, boolean currentVersion) {}
    private record Stored(ReaderService.ReadingPoint position, long revision, Instant updatedAt, String clientId, long sequence) {}
    private final JdbcTemplate jdbc;
    private final LibraryService libraries;
    private final ReaderService reader;
    private final ObjectMapper json;

    public ReadingProgressService(JdbcTemplate jdbc, LibraryService libraries, ReaderService reader, ObjectMapper json) {
        this.jdbc = jdbc; this.libraries = libraries; this.reader = reader; this.json = json;
    }

    private String account(String userId) {
        return jdbc.queryForObject("SELECT id FROM users WHERE id=? AND account_state='active'", String.class, userId);
    }

    private List<Stored> stored(String user, String document) {
        return jdbc.query("SELECT * FROM reading_positions WHERE user_id=? AND document_id=?", (rs, n) ->
                new Stored(json.readValue(rs.getString("position"), ReaderService.ReadingPoint.class), rs.getLong("revision"),
                        rs.getTimestamp("updated_at").toInstant(), rs.getString("client_id"), rs.getLong("client_sequence")), user, document);
    }

    private void touch(String user, String document) {
        jdbc.update("""
                INSERT INTO reading_activity(user_id,document_id) VALUES (?,?)
                ON DUPLICATE KEY UPDATE last_read_at=CURRENT_TIMESTAMP(6)
                """, user, document);
    }

    @Transactional
    public void visit(SessionAccess.Ticket ticket, String document, long parse) {
        String userId = ticket.writer();
        libraries.lockLibrary(userId);
        var doc = libraries.document(userId, document);
        var location = reader.readingLocation(userId, document, null, parse);
        if (location.version() != ((Number) doc.get("currentVersionId")).longValue()) throw conflict();
        touch(account(userId), document);
    }

    @Transactional(readOnly=true)
    public Progress read(String userId, String document, Long targetParse) {
        var doc = libraries.document(userId, document);
        String user = account(userId);
        var values = stored(user, document);
        var value = values.isEmpty() ? null : values.getFirst();
        var location = reader.readingLocation(userId, document, value == null ? null : value.position(), targetParse);
        return new Progress(user, value == null ? 0 : value.revision(), location.position(), location.exact(),
                value == null ? null : value.updatedAt(), value == null ? null : value.clientId(), value == null ? 0 : value.sequence(),
                targetParse == null || location.version() == ((Number) doc.get("currentVersionId")).longValue());
    }

    @Transactional
    public Progress save(SessionAccess.Ticket ticket, String document, ReadingProgressController.Write input) {
        String userId = ticket.writer();
        libraries.lockLibrary(userId);
        var doc = libraries.document(userId, document);
        var location = reader.readingLocation(userId, document, input.position(), null);
        // Inspecting an old citation must not replace the current document's resume point.
        if (location.version() != ((Number) doc.get("currentVersionId")).longValue()) throw conflict();
        String user = account(userId);
        var values = stored(user, document);
        if (values.isEmpty()) {
            if (input.revision() != 0) throw conflict();
            jdbc.update("INSERT INTO reading_positions(user_id,document_id,parse_id,position,revision,client_id,client_sequence) VALUES (?,?,?,?,1,?,?)",
                    user, document, input.position().parse_id(), json.writeValueAsString(input.position()), input.clientId(), input.sequence());
        } else {
            var current = values.getFirst();
            boolean sameClient = input.clientId().equals(current.clientId());
            if (sameClient && input.sequence() == current.sequence() && input.position().equals(current.position()))
                return new Progress(user, current.revision(), current.position(), true, current.updatedAt(), current.clientId(), current.sequence(), true);
            if (input.revision() > current.revision() || (sameClient && input.sequence() <= current.sequence())
                    || (!sameClient && input.revision() != current.revision())) throw conflict();
            jdbc.update("UPDATE reading_positions SET parse_id=?,position=?,revision=revision+1,client_id=?,client_sequence=?,updated_at=CURRENT_TIMESTAMP(6) WHERE user_id=? AND document_id=?",
                    input.position().parse_id(), json.writeValueAsString(input.position()), input.clientId(), input.sequence(), user, document);
        }
        touch(user, document);
        var saved = stored(user, document).getFirst();
        return new Progress(user, saved.revision(), saved.position(), true, saved.updatedAt(), saved.clientId(), saved.sequence(), true);
    }

    private static ResponseStatusException conflict() {
        return new ResponseStatusException(HttpStatus.CONFLICT, "阅读进度已更新，请读取最新状态后继续同步。");
    }
}
