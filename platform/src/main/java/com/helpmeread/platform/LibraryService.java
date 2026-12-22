package com.helpmeread.platform;

import java.io.IOException;
import java.util.List;
import java.util.Collections;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.multipart.MultipartFile;
import org.springframework.web.server.ResponseStatusException;

@Service
public class LibraryService {
    private final JdbcTemplate jdbc;
    private final FileStorage storage;
    private final DocumentVersions versions;
    private final AccountQuota quota;
    private final DeletionLedger ledger;

    public LibraryService(JdbcTemplate jdbc, FileStorage storage, DocumentVersions versions,AccountQuota quota, DeletionLedger ledger) {
        this.ledger=ledger;
        this.quota=quota;
        this.jdbc = jdbc;
        this.storage = storage;
        this.versions = versions;
    }

    public Map<String, Object> library(String userId) {
        return jdbc.queryForMap("SELECT l.id,l.name,l.created_at AS createdAt FROM libraries l JOIN users u ON u.id=l.owner_id WHERE u.id=? AND u.account_state='active'", userId);
    }

    String libraryId(String userId) { return (String) library(userId).get("id"); }

    String lockLibrary(String userId) {
        var rows = jdbc.queryForList("""
                SELECT l.id FROM libraries l JOIN users u ON u.id=l.owner_id
                WHERE u.id=? AND u.account_state='active' FOR UPDATE
                """, String.class, userId);
        if (rows.isEmpty()) throw missing();
        return rows.getFirst();
    }

    void addMember(String library, String folder, String document) {
        if (!Boolean.TRUE.equals(jdbc.queryForObject(
                "SELECT EXISTS(SELECT 1 FROM documents WHERE library_id=? AND id=?)", Boolean.class, library, document))) {
            throw missing();
        }
        jdbc.update("""
                INSERT INTO folder_documents(library_id,folder_id,document_id) VALUES (?,?,?)
                ON DUPLICATE KEY UPDATE added_at=added_at
                """, library, folder, document);
    }

    public List<Map<String, Object>> documents(String userId, String folder, String query, int offset, String view, int limit) {
        String from = """
                FROM documents d JOIN libraries l ON l.id=d.library_id
                LEFT JOIN document_favorites f ON f.document_id=d.id
                LEFT JOIN parse_jobs j ON j.version_id=d.current_version_id
                LEFT JOIN reading_activity a ON a.document_id=d.id AND a.user_id=l.owner_id
                LEFT JOIN reading_positions rp ON rp.document_id=d.id AND rp.user_id=l.owner_id
                LEFT JOIN reader_parses p ON p.id=rp.parse_id
                """;
        var args = new ArrayList<Object>();
        String library = libraryId(userId);
        args.add(library);
        boolean recent = view.equals("recent");
        if (recent) {
            from += """
                    JOIN users uploader ON uploader.id=l.owner_id
                    LEFT JOIN document_versions cv ON cv.id=d.current_version_id
                    LEFT JOIN document_home_info info ON info.parse_id=cv.ready_parse_id
                    """;
        }
        from += " WHERE d.library_id=?";
        if (folder != null) {
            from += " AND EXISTS(SELECT 1 FROM folder_documents m WHERE m.library_id=d.library_id AND m.document_id=d.id AND m.folder_id=?)";
            args.add(folder);
        }
        if (recent) from += " AND a.last_read_at IS NOT NULL";
        if (view.equals("favorites")) from += " AND f.document_id IS NOT NULL";
        from += "\n";
        boolean indexed = false;
        if (query != null && !query.isBlank() && indexedQuery(query)) {
            var probe = new ArrayList<>(args);
            probe.add(query);
            probe.add(query);
            indexed = Boolean.TRUE.equals(jdbc.queryForObject("SELECT EXISTS(SELECT 1 " + from + """
                     AND EXISTS (
                        SELECT 1 FROM document_versions sv JOIN reader_paragraphs bp ON bp.parse_id=sv.ready_parse_id
                        WHERE sv.id=d.current_version_id AND MATCH(bp.body) AGAINST (? IN NATURAL LANGUAGE MODE)>0
                        AND LOCATE(LOWER(?),LOWER(bp.body))>0))
                    """, Boolean.class, probe.toArray()));
        }
        String sql = """
                SELECT d.id,d.name,d.format,d.byte_size AS byteSize,d.folder_id AS folderId,d.revision,
                d.created_at AS createdAt,d.current_version_id AS currentVersionId,j.state AS parseState,j.error AS parseError,
                a.last_read_at AS lastReadAt,p.version_id AS readingVersionId,
                f.document_id IS NOT NULL AS favorite,
                CASE WHEN rp.document_id IS NULL THEN NULL ELSE
                    ROUND(100 * LEAST(1,GREATEST(0,
                        (CAST(rp.position->>'$.page_no' AS DECIMAL(18,8)) - 1
                         + CAST(rp.position->>'$.page_fraction' AS DECIMAL(18,8))) / GREATEST(1,JSON_LENGTH(p.pages))
                    ))) END AS readingPercent
                """ + (recent ? """
                ,uploader.display_name AS uploaderName,info.summary,info.article_category AS articleCategory,
                (cv.ready_parse_id IS NOT NULL AND (info.parse_id IS NULL OR info.retry_at IS NOT NULL)) AS homeInfoPending
                """ : "") + from;
        if (query != null && !query.isBlank()) {
            sql += """
                    AND (LOCATE(LOWER(?),LOWER(d.name))>0 OR EXISTS (
                        SELECT 1 FROM document_versions sv JOIN reader_paragraphs bp ON bp.parse_id=sv.ready_parse_id
                        WHERE sv.id=d.current_version_id AND LOCATE(LOWER(?),LOWER(bp.body))>0
                    """;
            args.add(query);args.add(query);
            if(indexed) { sql+=" AND MATCH(bp.body) AGAINST (? IN NATURAL LANGUAGE MODE)>0";args.add(query); }
            sql+="))";
        }
        sql += switch (view) {
            case "recent" -> " ORDER BY a.last_read_at DESC,d.id DESC";
            case "favorites" -> " ORDER BY f.saved_at DESC,d.id DESC";
            default -> " ORDER BY d.created_at DESC,d.id DESC";
        };
        sql += " LIMIT ? OFFSET ?";
        args.add(limit);
        args.add(offset);
        var rows = jdbc.queryForList(sql, args.toArray());
        if (rows.isEmpty()) return rows;
        // Resolve all memberships for this page in one query, without duplicating search results.
        var ids = new ArrayList<Object>();
        ids.add(library);
        rows.forEach(row -> ids.add(row.get("id")));
        var memberships = new HashMap<String, LinkedHashMap<String,String>>();
        jdbc.query("""
                SELECT m.document_id, f.id, f.name FROM folder_documents m
                JOIN folders f ON f.library_id=m.library_id AND f.id=m.folder_id
                WHERE m.library_id=? AND m.document_id IN (
                """ + String.join(",", Collections.nCopies(rows.size(), "?")) + ") ORDER BY m.added_at,f.id",
                rs -> { memberships.computeIfAbsent(rs.getString(1), key -> new LinkedHashMap<>())
                        .put(rs.getString(2), rs.getString(3)); }, ids.toArray());
        for (var row : rows) {
            var assigned = memberships.get((String) row.get("id"));
            row.put("folderIds", assigned == null ? List.of() : List.copyOf(assigned.keySet()));
            if (recent) row.put("folderName", assigned == null ? null : String.join("、", assigned.values()));
            if (row.get("lastReadAt") instanceof java.sql.Timestamp time) row.put("lastReadAt", time.toInstant());
            row.put("_bodyIndexed",indexed);
        }
        return rows;
    }

    static boolean indexedQuery(String query) { return query.codePoints().filter(Character::isLetterOrDigit).count()>=2; }

    public Map<String, Object> document(String userId, String id) {
        return jdbc.query("SELECT * FROM documents WHERE id=? AND library_id=?", (rs, n) -> {
            Map<String, Object> row = new HashMap<>();
            row.put("id", rs.getString("id"));
            row.put("name", rs.getString("name"));
            row.put("format", rs.getString("format"));
            row.put("objectKey", rs.getString("object_key"));
            row.put("sha256", rs.getString("sha256"));
            row.put("byteSize", rs.getLong("byte_size"));
            row.put("revision", rs.getLong("revision"));
            row.put("currentVersionId", rs.getLong("current_version_id"));
            row.put("folderId", rs.getString("folder_id"));
            return row;
        }, id, libraryId(userId)).stream().findFirst().orElseThrow(LibraryService::missing);
    }

    private void checkFolder(String library, String folder) {
        if (folder != null && jdbc.queryForObject("SELECT COUNT(*) FROM folders WHERE library_id=? AND id=?", Integer.class, library, folder) == 0) {
            throw missing();
        }
    }

    @Transactional(rollbackFor=IOException.class)
    public Map<String, Object> upload(SessionAccess.Ticket ticket, MultipartFile file, String folder,String key) throws IOException {
        String userId = ticket.writer();
        String library = lockLibrary(userId);
        checkFolder(library, folder);
        if (key!=null) {
            if (!key.matches("[a-f0-9-]{36}")) throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"请求编号无效。");
            if (!jdbc.queryForList("SELECT id FROM documents WHERE library_id=? AND upload_id=?",library,key).isEmpty())
                throw new ResponseStatusException(HttpStatus.CONFLICT,"文件已上传，请刷新资料库。");
        }
        quota.checkStorage(userId,file.getSize());
        FileStorage.StoredFile stored = storage.store(file);
        String id = UUID.randomUUID().toString();
        jdbc.update("INSERT INTO documents(id,library_id,folder_id,name,format,byte_size,sha256,object_key,upload_id) VALUES (?,?,?,?,?,?,?,?,?)",
                id, library, folder, stored.name(), stored.format(), stored.size(), stored.sha256(), stored.key(),key);
        if (folder != null) addMember(library, folder, id);
        versions.create(id, stored);
        return Map.of("id", id, "name", stored.name(), "format", stored.format(), "byteSize", stored.size(), "sha256", stored.sha256(), "revision", 1);
    }

    @Transactional
    public Map<String, Object> update(SessionAccess.Ticket ticket, String id, String name, String folder, long revision) {
        String userId = ticket.writer();
        String library = lockLibrary(userId);
        String previous = (String) document(userId, id).get("folderId");
        checkFolder(library, folder);
        int changed = jdbc.update("UPDATE documents SET name=?,folder_id=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP(6) WHERE id=? AND library_id=? AND revision=?",
                validName(name), folder, id, library, revision);
        if (changed == 0) throw new ResponseStatusException(HttpStatus.CONFLICT, "文档已在其他设备修改，请刷新后重试。");
        // Legacy PATCH moves the original location only, never other memberships.
        if (!java.util.Objects.equals(previous, folder)) {
            if (previous != null) jdbc.update("DELETE FROM folder_documents WHERE library_id=? AND folder_id=? AND document_id=?",
                    library, previous, id);
            if (folder != null) addMember(library, folder, id);
        }
        return document(userId, id);
    }

    @Transactional
    public void delete(SessionAccess.Ticket ticket, String id, long revision) {
        String userId = ticket.writer();
        String library = lockLibrary(userId);
        document(userId, id);
        var keys = jdbc.queryForList("SELECT DISTINCT object_key FROM document_versions WHERE document_id=? ORDER BY object_key", String.class, id);
        if (jdbc.update("DELETE FROM documents WHERE id=? AND library_id=? AND revision=?", id, library, revision) == 0) {
            throw new ResponseStatusException(HttpStatus.CONFLICT, "文档已在其他设备修改，请刷新后重试。");
        }
        ledger.recordDocument(id,keys);
    }

    static String validName(String name) {
        String cleaned = name.strip();
        if (cleaned.isEmpty() || cleaned.chars().anyMatch(Character::isISOControl)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "名称无效。");
        }
        return cleaned;
    }

    static ResponseStatusException missing() {
        return new ResponseStatusException(HttpStatus.NOT_FOUND, "找不到该资料。");
    }
}
