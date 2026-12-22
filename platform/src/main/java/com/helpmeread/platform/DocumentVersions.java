package com.helpmeread.platform;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.support.GeneratedKeyHolder;
import org.springframework.stereotype.Component;

@Component
public class DocumentVersions {
    private final JdbcTemplate jdbc;

    public DocumentVersions(JdbcTemplate jdbc) { this.jdbc = jdbc; }

    public record Version(long id, String documentId, String name, String format,
                          String objectKey, String sha256, long byteSize) {}

    public long create(String documentId, FileStorage.StoredFile file) {
        // Callers hold the document row lock, or have just created it in this transaction.
        long next = jdbc.queryForObject("SELECT COALESCE(MAX(version_no),0)+1 FROM document_versions WHERE document_id=?", Long.class, documentId);
        var key = new GeneratedKeyHolder();
        jdbc.update(connection -> {
            var statement = connection.prepareStatement("""
                    INSERT INTO document_versions(document_id,version_no,file_name,format,object_key,sha256,byte_size)
                    VALUES (?,?,?,?,?,?,?)
                    """, java.sql.Statement.RETURN_GENERATED_KEYS);
            statement.setString(1, documentId);
            statement.setLong(2, next);
            statement.setString(3, file.name());
            statement.setString(4, file.format());
            statement.setString(5, file.key());
            statement.setString(6, file.sha256());
            statement.setLong(7, file.size());
            return statement;
        }, key);
        long id = key.getKey().longValue();
        jdbc.update("UPDATE documents SET current_version_id=? WHERE id=?", id, documentId);
        jdbc.update("INSERT INTO parse_jobs(version_id) VALUES (?)", id);
        return id;
    }

    public Version get(String documentId, Long versionId, String sha256) {
        String condition;
        Object value;
        if (versionId != null) {
            condition = "v.id=?";
            value = versionId;
        } else if (sha256 != null) {
            condition = "v.sha256=?";
            value = sha256;
        } else {
            condition = "v.id=d.current_version_id AND d.id=?";
            value = documentId;
        }
        return jdbc.query("""
                SELECT v.* FROM document_versions v JOIN documents d ON d.id=v.document_id
                WHERE v.document_id=?
                """ + " AND " + condition + " ORDER BY v.id DESC LIMIT 1", (rs, n) ->
                new Version(rs.getLong("id"), rs.getString("document_id"), rs.getString("file_name"),
                        rs.getString("format"), rs.getString("object_key"), rs.getString("sha256"), rs.getLong("byte_size")),
                documentId, value).stream().findFirst().orElseThrow(LibraryService::missing);
    }
}
