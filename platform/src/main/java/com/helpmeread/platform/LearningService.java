package com.helpmeread.platform;

import java.util.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowCallbackHandler;
import org.springframework.stereotype.Service;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.ObjectMapper;
import com.helpmeread.platform.ReaderService.Mark;
import com.helpmeread.platform.ReaderService.Note;
import com.helpmeread.platform.ReaderService.Part;

@Service
public class LearningService {
    private final JdbcTemplate jdbc;
    private final ObjectMapper json;

    public LearningService(JdbcTemplate jdbc, ObjectMapper json) {
        this.jdbc = jdbc;
        this.json = json;
    }

    // Keep each turn once, including turns still visible in a branch after its parent was deleted.
    private static final String CHATS = """
            SELECT d.id AS documentId, d.name, v.id AS versionId, v.version_no AS edition,
                   v.id<>d.current_version_id AS historical, a.created_at AS createdAt,
                   a.id AS answerId, a.question AS label,
                   CASE WHEN a.thread_id>=0 THEN a.thread_id ELSE (
                       SELECT MIN(t.id) FROM reader_thread_history h JOIN reader_threads t ON t.id=h.thread_id
                       WHERE h.answer_id=a.id AND t.version_id=v.id) END AS threadId,
                   CASE WHEN LOCATE(LOWER(?), LOWER(a.question)) THEN 1
                        WHEN LOCATE(LOWER(?), LOWER(a.body)) THEN 2 ELSE 0 END AS hit
            FROM documents d JOIN document_versions v ON v.document_id=d.id
            JOIN reader_parses p ON p.version_id=v.id JOIN reader_answers a ON a.parse_id=p.id
            WHERE d.library_id=? AND a.question IS NOT NULL AND a.body IS NOT NULL
            """;
    private static final String TODOS = """
            SELECT d.id AS documentId, d.name, t.id AS todoId, t.text AS label, t.completed,
                   t.created_at AS createdAt, t.quoted_text AS quote,
                   CASE WHEN LOCATE(LOWER(?), LOWER(t.text)) THEN 1
                        WHEN LOCATE(LOWER(?), LOWER(t.quoted_text)) THEN 2 ELSE 0 END AS hit
            FROM documents d JOIN document_todos t ON t.document_id=d.id WHERE d.library_id=?
            """;

    public List<?> list(String library, String view, String document, String query, int offset) {
        if (view.equals("notes")) return notes(library, document, query.toLowerCase(Locale.ROOT), offset);
        boolean chats = view.equals("chats");
        String sql = "WITH items AS (" + (chats ? CHATS : TODOS);
        String visible = chats ? "threadId IS NOT NULL" : "TRUE";
        if (document == null) {
            sql += ") SELECT documentId, name, COUNT(*) AS total, SUM(hit>0) AS matched FROM items WHERE "
                    + visible + " GROUP BY documentId, name HAVING matched>0"
                    + " ORDER BY MAX(createdAt) DESC, documentId LIMIT 100 OFFSET ?";
            return jdbc.queryForList(sql, query, query, library, offset);
        }
        sql += " AND d.id=?) SELECT * FROM items WHERE hit>0 AND " + visible + " ORDER BY "
                + (chats ? "answerId DESC" : "completed, createdAt DESC, todoId") + " LIMIT 100 OFFSET ?";
        return jdbc.queryForList(sql, query, query, library, document, offset);
    }

    private record Entry(String key, String note, List<Part> parts) {}
    private record Annotation(String documentId, long versionId, int edition, boolean historical, String mark,
                              String label, String quote) {}
    private static final class Summary {
        public final String documentId, name;
        public int total, matched;
        Summary(String id, String name) { this.documentId = id; this.name = name; }
    }

    // Mirror markerEntries in the reader. A continuous stroke can span multiple runs or pages.
    private List<Entry> entries(String marks, String notes) {
        List<Entry> entries = new ArrayList<>();
        Mark last = null;
        for (Mark mark : json.readValue(marks, new TypeReference<List<Mark>>() {})) {
            if (last == null || last.stroke() == null || last.stroke().isEmpty() || !last.stroke().equals(mark.stroke())
                    || !last.color().equals(mark.color()) || (last.page_no() == mark.page_no()
                    && last.item_no() == mark.item_no() && last.end16() != mark.start16())) {
                String key = mark.page_no()+":"+mark.item_no()+":"+mark.start16()+":"+mark.end16();
                entries.add(new Entry(key, null, new ArrayList<>()));
            }
            entries.getLast().parts.add(new Part(mark.page_no(), mark.item_no(), mark.start16(), mark.end16()));
            last = mark;
        }
        if (notes != null) {
            for (Note note : json.readValue(notes, new TypeReference<List<Note>>() {}))
                entries.add(new Entry("note:" + note.id(), note.text(), note.parts()));
        }
        return entries;
    }

    // Only fetch the marked runs, never the entire text of every document in a library.
    private Map<String, String> runs(long parse, List<Entry> entries) {
        Set<String> paths = new HashSet<>();
        for (Entry entry : entries) for (Part part : entry.parts) paths.add(path(part));
        Map<String, String> runs = new HashMap<>();
        jdbc.query("""
                SELECT r.run_path, JSON_UNQUOTE(JSON_EXTRACT(p.pages,r.run_path))
                FROM reader_parses p JOIN JSON_TABLE(?, '$[*]' COLUMNS(run_path VARCHAR(64) PATH '$')) r
                WHERE p.id=?
                """, (RowCallbackHandler) rs -> runs.put(rs.getString(1), rs.getString(2)),
                json.writeValueAsString(paths), parse);
        return runs;
    }

    private static String path(Part part) { return "$[" + (part.page_no()-1) + "][" + part.item_no() + "]"; }

    private static String quote(Entry entry, Map<String, String> runs, boolean pdf) {
        var text = new StringBuilder();
        int page = 0;
        for (Part part : entry.parts) {
            if (!pdf && page != 0 && page != part.page_no()) text.append('\n');
            text.append(runs.get(path(part)), part.start16(), part.end16());
            page = part.page_no();
        }
        return text.toString();
    }

    private List<?> notes(String library, String document, String query, int offset) {
        var groups = new LinkedHashMap<String, Summary>();
        var rows = new ArrayList<Annotation>();
        String sql = """
                SELECT d.id, d.name, v.id AS versionId, v.version_no, v.id<>d.current_version_id AS historical,
                       v.format, h.parse_id, h.marks, h.notes
                FROM documents d JOIN document_versions v ON v.document_id=d.id
                JOIN reader_highlights h ON h.parse_id=v.ready_parse_id
                WHERE d.library_id=? AND (JSON_LENGTH(h.marks)>0 OR JSON_LENGTH(h.notes)>0)
                """ + (document == null ? "" : " AND d.id=?") + " ORDER BY v.id DESC";
        jdbc.query(sql, (RowCallbackHandler) rs -> {
            if (rows.size() == 100) return;
            String id = rs.getString("id"), name = rs.getString("name");
            Summary group = groups.computeIfAbsent(id, key -> new Summary(key, name));
            var entries = entries(rs.getString("marks"), rs.getString("notes"));
            group.total += entries.size();
            if (document == null && query.isEmpty()) {
                group.matched = group.total;
                return;
            }
            if (document != null) entries.sort(Comparator.comparing(e -> e.parts.getFirst(),
                    Comparator.comparingInt(Part::page_no).thenComparingInt(Part::item_no).thenComparingInt(Part::start16)));
            var runs = runs(rs.getLong("parse_id"), entries);
            boolean pdf = "pdf".equals(rs.getString("format"));
            for (var entry : entries) {
                String quote = quote(entry, runs, pdf);
                if (!query.isEmpty() && !quote.toLowerCase(Locale.ROOT).contains(query)
                        && (entry.note == null || !entry.note.toLowerCase(Locale.ROOT).contains(query))) continue;
                group.matched++;
                if (document == null || group.matched <= offset) continue;
                rows.add(new Annotation(id, rs.getLong("versionId"), rs.getInt("version_no"), rs.getBoolean("historical"),
                        entry.key, entry.note, quote));
                if (rows.size() == 100) break;
            }
        }, document == null ? new Object[]{library} : new Object[]{library, document});
        return document == null ? groups.values().stream().filter(g -> g.matched > 0).skip(offset).limit(100).toList() : rows;
    }
}
