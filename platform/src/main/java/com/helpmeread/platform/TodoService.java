package com.helpmeread.platform;

import java.time.Instant;
import java.util.List;
import java.util.UUID;
import java.util.Map;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.ObjectMapper;

@Service
public class TodoService {
    public record Todo(String id, String text, boolean completed, long revision, Instant createdAt, String quotedText, Long parseId) {}
    private static final RowMapper<Todo> ROW = (rs, n) -> new Todo(rs.getString("id"), rs.getString("text"),
            rs.getBoolean("completed"), rs.getLong("revision"), rs.getTimestamp("created_at").toInstant(),
            rs.getString("quoted_text"), rs.getObject("parse_id", Long.class));
    private final JdbcTemplate jdbc;
    private final LibraryService libraries;
    private final ReaderService reader;
    private final ObjectMapper json;

    public TodoService(JdbcTemplate jdbc, LibraryService libraries, ReaderService reader, ObjectMapper json) {
        this.jdbc = jdbc;
        this.libraries = libraries;
        this.reader = reader;
        this.json = json;
    }

    public List<Todo> list(String userId, String document) {
        libraries.document(userId, document);
        return jdbc.query("SELECT * FROM document_todos WHERE document_id=? ORDER BY completed,created_at DESC,id", ROW, document);
    }

    private void authorizeWrite(String userId, String document) {
        libraries.lockLibrary(userId);
        libraries.document(userId, document);
    }

    private Todo todo(String document, String id) {
        return jdbc.query("SELECT * FROM document_todos WHERE document_id=? AND id=?", ROW, document, id)
                .stream().findFirst().orElseThrow(LibraryService::missing);
    }

    @Transactional
    public Todo create(SessionAccess.Ticket ticket, String document, String text, ReaderService.Question source) {
        String userId = ticket.writer();
        authorizeWrite(userId, document);
        String id = UUID.randomUUID().toString();
        String value = text.strip();
        if (value.isBlank()) throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "请输入待办内容。");
        var selected = source == null ? null : reader.todoSelection(userId, document, source);
        jdbc.update("INSERT INTO document_todos(id,document_id,text,parse_id,parts,quoted_text) VALUES (?,?,?,?,?,?)",
                id, document, value, source == null ? null : source.parse_id(),
                selected == null ? null : json.writeValueAsString(selected.parts()), selected == null ? null : selected.quote());
        return todo(document, id);
    }

    @Transactional(readOnly=true)
    public Map<String, Object> source(String userId, String document, String id, Long targetParse) {
        libraries.document(userId, document);
        var todo = todo(document, id);
        if (todo.parseId() == null) throw LibraryService.missing();
        var parts = json.readValue(jdbc.queryForObject("SELECT parts FROM document_todos WHERE document_id=? AND id=?", String.class, document, id),
                new TypeReference<List<ReaderService.Part>>() {});
        return reader.sourceLocation(userId, document, todo.parseId(), parts, todo.quotedText(), targetParse, "todo/" + id);
    }

    @Transactional
    public Todo complete(SessionAccess.Ticket ticket, String document, String id, boolean completed, long revision) {
        String userId = ticket.writer();
        authorizeWrite(userId, document);
        todo(document, id);
        if (jdbc.update("UPDATE document_todos SET completed=?,revision=revision+1 WHERE document_id=? AND id=? AND revision=?",
                completed, document, id, revision) == 0) throw conflict();
        return todo(document, id);
    }

    @Transactional
    public void delete(SessionAccess.Ticket ticket, String document, String id, long revision) {
        String userId = ticket.writer();
        authorizeWrite(userId, document);
        todo(document, id);
        if (jdbc.update("DELETE FROM document_todos WHERE document_id=? AND id=? AND revision=?", document, id, revision) == 0) throw conflict();
    }

    private static ResponseStatusException conflict() {
        return new ResponseStatusException(HttpStatus.CONFLICT, "待办已在其他设备更新，请刷新后重试。");
    }
}
