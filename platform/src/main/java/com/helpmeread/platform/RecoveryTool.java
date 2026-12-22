package com.helpmeread.platform;

import java.io.OutputStream;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.security.DigestInputStream;
import java.security.MessageDigest;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.TransactionTemplate;

import static com.helpmeread.platform.DeletionLedger.require;
import static java.nio.charset.StandardCharsets.UTF_8;

/** Run only against a stopped instance. No web server, migrations, mail or scheduled workers. */
final class RecoveryTool {
    private final DeletionLedger ledger;
    private final JdbcTemplate db;
    private final TransactionTemplate tx;

    private static String env(String name) {
        String value = System.getenv(name);
        require(value != null && !value.isBlank(), "Required environment variable: " + name);
        return value;
    }

    private RecoveryTool() {
        var source = new DriverManagerDataSource(env("READER_DB_URL"),
                System.getenv().getOrDefault("READER_DB_USER","reader"),env("READER_DB_PASSWORD"));
        db = new JdbcTemplate(source);
        tx = new TransactionTemplate(new DataSourceTransactionManager(source));
        ledger = new DeletionLedger(db,Path.of(env("READER_STORAGE")),Path.of(env("READER_DELETION_LEDGER")));
    }

    static void run(String[] args) throws Exception {
        require(args.length==2 && Set.of("audit","checkpoint","prepare","approve","init-pre-v26").contains(args[1]),
                "Usage: recovery audit|checkpoint|prepare|approve|init-pre-v26");
        if (args[1].equals("init-pre-v26")) {
            require(Set.of("development","test").contains(env("READER_MODE"))
                    && env("READER_DB_URL").matches("jdbc:mysql://127[.]0[.]0[.]1:[0-9]+/reader_platform([?].*)?"),
                    "First ledger initialization is limited to a local development database");
        }
        new RecoveryTool().execute(args[1]);
    }

    private String digest(Map<String,String> markers) throws Exception {
        var hash = MessageDigest.getInstance("SHA-256");
        hash.update(ledger.deployment.getBytes(UTF_8));
        markers.forEach((name,keys) -> hash.update(("\n"+name+"\n"+keys).getBytes(UTF_8)));
        return HexFormat.of().formatHex(hash.digest());
    }

    // Offline only. A V24/V25 installation never had an account-deletion directory.
    // The operator must also confirm the source version and original storage from the upgrade log.
    private void initializePreV26() throws Exception {
        Path root = Path.of(env("READER_DELETION_LEDGER")).toAbsolutePath().normalize();
        require(ledger.phase().equals("upgrade") && root.equals(ledger.storage.resolveSibling("deletion-ledger"))
                && Files.notExists(root, LinkOption.NOFOLLOW_LINKS)
                && Files.isDirectory(ledger.storage, LinkOption.NOFOLLOW_LINKS)
                && Files.notExists(ledger.storage.resolve(".hmr-id"), LinkOption.NOFOLLOW_LINKS),
                "Expected unbound original storage and no prior ledger");
        // Reject a gap between V26 and V29. Timestamps have second precision and include migration time.
        require(Boolean.TRUE.equals(db.queryForObject("""
                SELECT COUNT(DISTINCT version)=4 AND COUNT(*)=4 AND MIN(success)=1
                    AND MAX(installed_rank)-MIN(installed_rank)=3
                    AND TIMESTAMPDIFF(SECOND,MIN(installed_on),MAX(installed_on)) <= 2 + SUM(execution_time)/1000
                FROM flyway_schema_history WHERE version IN ('26','27','28','29')
                """,Boolean.class)), "Check the original V26-V29 upgrade history");
        require(Boolean.TRUE.equals(db.queryForObject("""
                SELECT last_number > 0 AND last_number=(SELECT COUNT(*) FROM users)
                    AND NOT EXISTS (SELECT 1 FROM users WHERE email_verified_at IS NOT NULL OR account_state<>'active')
                    AND NOT EXISTS (SELECT 1 FROM account_events)
                    AND NOT EXISTS (SELECT 1 FROM account_mail)
                    AND NOT EXISTS (SELECT 1 FROM account_deletions)
                    AND NOT EXISTS (SELECT 1 FROM deletion_files)
                    AND NOT EXISTS (SELECT 1 FROM deletion_records)
                    AND NOT EXISTS (SELECT 1 FROM file_cleanup)
                FROM reader_number_sequence WHERE singleton=1
                """,Boolean.class)), "Account or deletion history requires offline reconciliation");
        audit();
        Files.createDirectory(root);
        ledger.start();
        System.out.println("First local deletion ledger initialized and verified.");
    }

    private void execute(String action) throws Exception {
        if (action.equals("init-pre-v26")) {
            initializePreV26();
            return;
        }
        if (action.equals("audit")) {
            ledger.verify(false);
            audit();
            return;
        }
        if (action.equals("checkpoint")) {
            require(ledger.phase().equals("ready"), "Checkpoint requires a reconciled database");
            var markers = ledger.verify(false);
            require(db.queryForList("SELECT 1 FROM deletion_records WHERE NOT published LIMIT 1").isEmpty(),
                    "Wait for pending ledger writes");
            System.out.println("checkpoint=" + digest(markers));
            return;
        }
        boolean preparing = action.equals("prepare");
        if (preparing) {
            // A failed verification must leave a durable boot interlock.
            require(Set.of("ready","hold").contains(ledger.phase()), "Expected a V29 snapshot or interrupted preparation");
            db.update("UPDATE recovery_state SET phase='hold',checkpoint_hash=NULL WHERE singleton=1");
        } else {
            require(ledger.phase().equals("review"), "Prepare this restore before approving it");
        }
        var entries = ledger.verify(preparing);
        String hash = digest(entries);
        require(hash.equals(env("READER_RECOVERY_CHECKPOINT")), "Ledger does not match the independently retained checkpoint");
        if (preparing) {
            tx.executeWithoutResult(status -> {
                sanitize();
                entries.forEach(this::replay);
                // V27 triggers can enqueue notices while freezing unconfirmed requests.
                db.update("UPDATE account_mail SET state='revoked' WHERE state='open'");
                require(db.update("""
                        UPDATE recovery_state SET phase='review',checkpoint_hash=?
                        WHERE singleton=1 AND phase='hold'
                        """,hash)==1, "Recovery phase changed");
            });
            System.out.println("Recovery held for review. Check security changes since backup and run audit.");
            return;
        }
        require(env("READER_RECOVERY_REVIEWED").equals("yes"), "Review post-backup security changes first");
        audit();
        tx.executeWithoutResult(status -> {
            db.update("UPDATE account_mail SET state='revoked' WHERE kind='notice' AND state='open'");
            require(db.queryForList("""
                    SELECT 1 FROM SPRING_SESSION UNION ALL SELECT 1 FROM admin_seats
                    UNION ALL SELECT 1 FROM account_mail WHERE state='open'
                    UNION ALL SELECT 1 FROM admin_policy WHERE registration OR parsing
                    LIMIT 1
                    """).isEmpty(), "Unexpected credentials or enabled services during review");
            require(db.update("""
                    UPDATE recovery_state SET phase='ready'
                    WHERE singleton=1 AND phase='review' AND checkpoint_hash=?
                    """,hash)==1, "Checkpoint changed during review");
        });
        System.out.println("Restore approved. Registration and parsing remain paused. Reissue administrator seats offline.");
    }

    private void sanitize() {
        db.update("DELETE FROM SPRING_SESSION");
        db.update("DELETE FROM admin_modes");
        db.update("DELETE FROM admin_seats");
        db.update("DELETE FROM account_quota");
        db.update("UPDATE admin_policy SET registration=FALSE,parsing=FALSE,revision=revision+1");
        // A later cancellation may be missing from the snapshot. Never run an unconfirmed request.
        for (String id : db.queryForList("SELECT user_id FROM account_deletions WHERE started_at IS NULL",String.class)) {
            db.update("UPDATE users SET account_state='frozen' WHERE account_state='deleting' AND id=?",id);
        }
    }

    private void replay(String marker, String contents) {
        ledger.importRecord(marker,contents);
        String id = marker.substring(0,36);
        var keys = new HashSet<>(contents.lines().toList());
        if (marker.endsWith(".document")) {
            var versions = db.queryForList("SELECT object_key FROM document_versions WHERE document_id=?",String.class,id);
            require(keys.containsAll(versions), "Document history conflicts with marker");
            db.update("DELETE FROM documents WHERE id=?",id);
        } else if (!db.queryForList("SELECT id FROM users WHERE id=? FOR UPDATE",id).isEmpty()) {
            db.update("UPDATE users SET account_state='deleting' WHERE id=?",id);
            db.update("""
                    INSERT INTO account_deletions(user_id,receipt,due_at,started_at) VALUES(?,?,NOW(6),NOW(6))
                    ON DUPLICATE KEY UPDATE due_at=NOW(6),paused_at=NULL,retry_at=NOW(6),
                        started_at=COALESCE(started_at,NOW(6))
                    """, id,UUID.randomUUID().toString());
            // A snapshot may have been taken halfway through an account cleanup.
            // Rebuild its full list, including files already absent at the time of the dump.
            db.update("""
                    INSERT INTO deletion_files(receipt,object_key)
                    SELECT DISTINCT a.receipt,v.object_key FROM account_deletions a
                    JOIN libraries l ON l.owner_id=a.user_id JOIN documents d ON d.library_id=l.id
                    JOIN document_versions v ON v.document_id=d.id WHERE a.user_id=?
                    ON DUPLICATE KEY UPDATE object_key=deletion_files.object_key
                    """,id);
            keys.removeAll(db.queryForList("""
                    SELECT v.object_key FROM document_versions v JOIN documents d ON d.id=v.document_id
                    JOIN libraries l ON l.id=d.library_id WHERE l.owner_id=?
                    """,String.class,id));
        }
        ledger.enqueue(marker,keys);
    }

    private void audit() throws Exception {
        var hash = MessageDigest.getInstance("SHA-256");
        var referenced = new HashSet<String>();
        var pending = new HashSet<>(db.queryForList("""
                SELECT object_key FROM file_cleanup UNION SELECT object_key FROM deletion_files
                """,String.class));
        int damaged = db.queryForObject("""
                SELECT COUNT(*) FROM documents d LEFT JOIN document_versions v
                ON v.document_id=d.id AND v.id=d.current_version_id AND v.object_key=d.object_key
                AND v.sha256=d.sha256 AND v.byte_size=d.byte_size WHERE v.id IS NULL
                """,Integer.class);
        for (var row : db.queryForList("""
                SELECT v.object_key,v.sha256,v.byte_size,EXISTS(
                    SELECT 1 FROM deletion_records WHERE marker=CONCAT(l.owner_id,'.deleted')) AS retired
                FROM document_versions v JOIN documents d ON d.id=v.document_id JOIN libraries l ON d.library_id=l.id
                """)) {
            String key = DeletionLedger.uuid((String)row.get("object_key"));
            referenced.add(key);
            if (((Number)row.get("retired")).intValue()!=0) continue;
            if (pending.contains(key)) damaged++;
            Path file = ledger.storage.resolve(key);
            if (!Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS) || Files.size(file)!=((Number)row.get("byte_size")).longValue()) {
                damaged++;
                continue;
            }
            hash.reset();
            try (var input = new DigestInputStream(Files.newInputStream(file),hash)) {
                input.transferTo(OutputStream.nullOutputStream());
            }
            if (!HexFormat.of().formatHex(hash.digest()).equals(row.get("sha256"))) damaged++;
        }
        int residual = 0;
        try (var files = Files.newDirectoryStream(ledger.storage)) {
            for (Path path : files) {
                String key = path.getFileName().toString();
                if (!key.equals(".hmr-id") && !referenced.contains(key) && !pending.contains(key)) residual++;
            }
        }
        System.out.printf("referenced=%d pending=%d residual=%d damaged=%d%n",
                referenced.size(),pending.size(),residual,damaged);
        require(damaged==0 && residual==0, "Inspect file discrepancies offline. No unreferenced file was deleted");
    }
}
