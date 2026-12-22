package db.migration;

import java.sql.SQLException;
import org.flywaydb.core.api.migration.BaseJavaMigration;
import org.flywaydb.core.api.migration.Context;

/** Preserve folder identities and both memberships. Keep the legacy tables intact. */
public class V23__import_favorite_folders extends BaseJavaMigration {
    @Override
    public void migrate(Context context) throws SQLException {
        var connection = context.getConnection();
        try (var query = connection.createStatement();
             var rows = query.executeQuery("SELECT id,library_id,name FROM favorite_folders ORDER BY created_at,id");
             var insert = connection.prepareStatement("""
                 INSERT INTO folders(id,library_id,name,created_at,starred,pinned_at)
                 SELECT id,library_id,?,created_at,starred,pinned_at FROM favorite_folders WHERE id=?
                 """);
             var taken = connection.prepareStatement("""
                 SELECT EXISTS(SELECT 1 FROM folders WHERE library_id=? AND name=?)
                     OR EXISTS(SELECT 1 FROM favorite_folders WHERE library_id=? AND name=? AND id<>?)
                 """)) {
            while (rows.next()) {
                String id = rows.getString(1), library = rows.getString(2), original = rows.getString(3);
                taken.setString(1, library);
                taken.setString(3, library);
                taken.setString(5, id);
                String name = original;
                for (int n = 1; ; n++) {
                    taken.setString(2, name);
                    taken.setString(4, name);
                    try (var result = taken.executeQuery()) {
                        result.next();
                        if (!result.getBoolean(1)) break;
                    }
                    String suffix = n == 1 ? "（收藏）" : "（收藏" + n + "）";
                    int end = Math.min(original.codePointCount(0, original.length()), 100 - suffix.length());
                    name = original.substring(0, original.offsetByCodePoints(0, end)) + suffix;
                }
                insert.setString(1, name);
                insert.setString(2, id);
                insert.executeUpdate();
            }
        }
        try (var sql = connection.createStatement()) {
            sql.executeUpdate("""
                INSERT INTO folder_documents(library_id,folder_id,document_id,added_at)
                SELECT library_id,folder_id,id,created_at FROM documents WHERE folder_id IS NOT NULL
                UNION ALL
                SELECT library_id,folder_id,document_id,saved_at FROM document_favorites WHERE folder_id IS NOT NULL
                """);
        }
    }
}
