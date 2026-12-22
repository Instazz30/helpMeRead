import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.HexFormat;
import java.util.UUID;
import org.flywaydb.core.Flyway;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.security.crypto.password.Pbkdf2PasswordEncoder;

/** Seed an old user and document, then let the real migrations produce the V24 snapshot. */
class PreLedgerFixture {
    public static void main(String[] args) throws Exception {
        var source = new DriverManagerDataSource(System.getenv("READER_DB_URL"), "reader", System.getenv("READER_DB_PASSWORD"));
        var db = new JdbcTemplate(source);
        Flyway.configure().dataSource(source).target("1").load().migrate();
        String user = UUID.randomUUID().toString(), library = UUID.randomUUID().toString();
        String key = UUID.randomUUID().toString();
        byte[] data = "# Legacy document".getBytes(java.nio.charset.StandardCharsets.UTF_8);
        Files.write(Path.of(System.getenv("READER_STORAGE"),key), data);
        var hash = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(data));
        var encoder = Pbkdf2PasswordEncoder.defaultsForSpringSecurity_v5_8();
        db.update("INSERT INTO users(id,email,password_hash,display_name) VALUES(?,'legacy@example.invalid',?,'Test')",
                user, encoder.encode(new String(System.in.readAllBytes(),java.nio.charset.StandardCharsets.UTF_8)));
        db.update("INSERT INTO libraries(id,owner_id,name) VALUES(?,?,'Library')", library, user);
        db.update("""
                INSERT INTO documents(id,library_id,name,format,byte_size,sha256,object_key)
                VALUES(UUID(),?,'legacy.md','md',?,?,?)
                """,library,data.length,hash,key);
        Flyway.configure().dataSource(source).target("24").load().migrate();
    }
}
