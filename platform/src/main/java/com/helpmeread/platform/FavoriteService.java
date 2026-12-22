package com.helpmeread.platform;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class FavoriteService {
    public record Favorite(boolean saved) {}

    private final JdbcTemplate jdbc;
    private final LibraryService libraries;

    public FavoriteService(JdbcTemplate jdbc, LibraryService libraries) {
        this.jdbc = jdbc;
        this.libraries = libraries;
    }

    public Favorite get(String userId, String document) {
        return jdbc.query("""
                SELECT f.document_id IS NOT NULL AS saved FROM documents d
                LEFT JOIN document_favorites f ON f.document_id=d.id AND f.library_id=d.library_id
                WHERE d.library_id=? AND d.id=?
                """, (rs, n) -> new Favorite(rs.getBoolean("saved")), libraries.libraryId(userId), document)
                .stream().findFirst().orElseThrow(LibraryService::missing);
    }

    @Transactional
    public Favorite set(SessionAccess.Ticket ticket, String document, boolean saved) {
        String userId = ticket.writer();
        String library = libraries.lockLibrary(userId);
        libraries.document(userId, document);
        if (saved) {
            jdbc.update("""
                    INSERT INTO document_favorites(document_id,library_id) VALUES (?,?)
                    ON DUPLICATE KEY UPDATE saved_at=saved_at
                    """, document, library);
        } else {
            jdbc.update("DELETE FROM document_favorites WHERE library_id=? AND document_id=?", library, document);
        }
        return new Favorite(saved);
    }
}
