package com.helpmeread.platform;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.Collections;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

@Service
public class FolderService {
    public record Folder(String id, String name, boolean starred) {}
    public record PreviewDocument(String id, String title, String format) {}
    public record FolderPreview(String folderId, long total, List<PreviewDocument> recent) {}
    private record PreviewRow(String folderId, long total, PreviewDocument document) {}
    private final JdbcTemplate jdbc;
    private final LibraryService libraries;

    public FolderService(JdbcTemplate jdbc, LibraryService libraries) {
        this.jdbc = jdbc;
        this.libraries = libraries;
    }

    @Transactional
    public Map<String, Object> createFolder(SessionAccess.Ticket ticket, String name, String document) {
        String userId = ticket.writer();
        String id = UUID.randomUUID().toString();
        String library = libraries.lockLibrary(userId);
        jdbc.update("INSERT INTO folders(id,library_id,name) VALUES (?,?,?)", id, library, LibraryService.validName(name));
        if (document != null) libraries.addMember(library, id, document);
        return Map.of("id", id, "name", name.strip(), "starred", false);
    }

    @Transactional
    public void addMembers(SessionAccess.Ticket ticket, String folder, List<String> documents) {
        String userId = ticket.writer();
        String library = libraries.lockLibrary(userId);
        requireFolder(library, folder);
        List<String> ids = documents.stream().distinct().toList();
        String placeholders = String.join(",", Collections.nCopies(ids.size(), "?"));
        var params = new ArrayList<>(ids);
        params.add(library);
        int count = jdbc.queryForObject("SELECT COUNT(*) FROM documents WHERE id IN (" + placeholders +
                ") AND library_id=?", Integer.class, params.toArray());
        if (count != ids.size()) throw LibraryService.missing();
        params.add(0, folder);
        jdbc.update("""
                INSERT INTO folder_documents(library_id,folder_id,document_id)
                SELECT library_id,?,id FROM documents WHERE id IN (
                """ + placeholders + ") AND library_id=? ON DUPLICATE KEY UPDATE added_at=added_at", params.toArray());
    }

    @Transactional
    public void removeMember(SessionAccess.Ticket ticket, String folder, String document) {
        String userId = ticket.writer();
        String library = libraries.lockLibrary(userId);
        requireFolder(library, folder);
        if (jdbc.update("DELETE FROM folder_documents WHERE library_id=? AND folder_id=? AND document_id=?",
                library, folder, document) == 0) throw LibraryService.missing();
        jdbc.update("UPDATE documents SET folder_id=NULL,revision=revision+1 WHERE library_id=? AND id=? AND folder_id=?",
                library, document, folder);
    }

    @Transactional
    public void deleteFolder(SessionAccess.Ticket ticket, String id, boolean keepDocuments) {
        String userId = ticket.writer();
        String library = libraries.lockLibrary(userId);
        requireFolder(library, id);
        if (!keepDocuments && Boolean.TRUE.equals(jdbc.queryForObject(
                "SELECT EXISTS(SELECT 1 FROM folder_documents WHERE library_id=? AND folder_id=?)", Boolean.class, library, id))) {
            throw new ResponseStatusException(HttpStatus.CONFLICT, "请确认删除文件夹并保留文档。");
        }
        jdbc.update("UPDATE documents SET folder_id=NULL,revision=revision+1 WHERE library_id=? AND folder_id=?", library, id);
        jdbc.update("DELETE FROM folders WHERE id=? AND library_id=?", id, library);
    }

    public List<Folder> folders(String userId) {
        return jdbc.query("""
                SELECT id,name,starred FROM folders WHERE library_id=?
                ORDER BY pinned_at DESC,created_at,id
                """,
                (rs, n) -> new Folder(rs.getString("id"), rs.getString("name"), rs.getBoolean("starred")), libraries.libraryId(userId));
    }

    public List<FolderPreview> previews(String userId) {
        var rows = jdbc.query("""
                SELECT folder_id,id,name,format,total
                FROM (
                    SELECT f.folder_id,d.id,d.name,d.format,
                           COUNT(*) OVER (PARTITION BY f.folder_id) AS total,
                           ROW_NUMBER() OVER (
                               PARTITION BY f.folder_id ORDER BY a.last_read_at DESC,f.added_at DESC,d.id DESC
                           ) AS position_in_folder
                    FROM folder_documents f
                    JOIN documents d ON d.id=f.document_id AND d.library_id=f.library_id
                    JOIN libraries l ON l.id=f.library_id
                    LEFT JOIN reading_activity a ON a.document_id=d.id AND a.user_id=l.owner_id
                    WHERE f.library_id=?
                ) ranked
                WHERE position_in_folder<=3
                ORDER BY folder_id,position_in_folder
                """, (rs, n) -> new PreviewRow(rs.getString("folder_id"), rs.getLong("total"),
                new PreviewDocument(rs.getString("id"), rs.getString("name"), rs.getString("format"))),
                libraries.libraryId(userId));
        var previews = new LinkedHashMap<String, FolderPreview>();
        for (var row : rows) {
            var preview = previews.computeIfAbsent(row.folderId(), id -> new FolderPreview(id, row.total(), new ArrayList<>()));
            preview.recent().add(row.document());
        }
        return List.copyOf(previews.values());
    }

    @Transactional
    public Folder renameFolder(SessionAccess.Ticket ticket, String id, String name) {
        String userId = ticket.writer();
        String library = libraries.lockLibrary(userId);
        Folder folder = requireFolder(library, id);
        String cleaned = LibraryService.validName(name);
        try {
            jdbc.update("UPDATE folders SET name=? WHERE id=? AND library_id=?", cleaned, id, library);
        } catch (DuplicateKeyException error) {
            throw duplicateName();
        }
        return new Folder(id, cleaned, folder.starred());
    }

    @Transactional
    public Folder starFolder(SessionAccess.Ticket ticket, String id, boolean starred) {
        String userId = ticket.writer();
        String library = libraries.lockLibrary(userId);
        Folder folder = requireFolder(library, id);
        jdbc.update("""
                UPDATE folders SET starred=?,
                    pinned_at=IF(?, COALESCE(pinned_at, CURRENT_TIMESTAMP(6)), NULL)
                WHERE id=? AND library_id=?
                """, starred, starred, id, library);
        return new Folder(id, folder.name(), starred);
    }

    private Folder requireFolder(String library, String id) {
        return jdbc.query("SELECT name,starred FROM folders WHERE library_id=? AND id=?",
                (rs, n) -> new Folder(id, rs.getString("name"), rs.getBoolean("starred")), library, id)
                .stream().findFirst().orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "找不到该文件夹。"));
    }

    private static ResponseStatusException duplicateName() {
        return new ResponseStatusException(HttpStatus.CONFLICT, "已有同名文件夹，请换一个名称。");
    }
}
