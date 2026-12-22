package com.helpmeread.platform;

import java.io.IOException;
import java.nio.channels.FileChannel;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.util.Collection;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.UUID;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

/** Independent, immutable deletion receipts. A normal boot never replays an unknown receipt. */
final class DeletionLedger {
    private static final String ID = ".hmr-id";
    private static final String ACCOUNT = ".deleted";
    private static final String DOCUMENT = ".document";
    private static final org.slf4j.Logger log = LoggerFactory.getLogger(DeletionLedger.class);
    final JdbcTemplate db;
    final Path storage;
    private final Path root;
    final String deployment;

    DeletionLedger(JdbcTemplate db, Path storage, Path root) {
        this.db = db;
        this.storage = storage.toAbsolutePath().normalize();
        this.root = root.toAbsolutePath().normalize();
        require(!this.storage.startsWith(this.root) && !this.root.startsWith(this.storage), "Separate ledger and file directories required");
        deployment = db.queryForObject("SELECT deployment FROM recovery_state WHERE singleton=1", String.class);
    }

    static void require(boolean condition, String message) {
        if (!condition) throw new IllegalStateException(message);
    }

    String phase() {
        return db.queryForObject("SELECT phase FROM recovery_state WHERE singleton=1", String.class);
    }

    static String uuid(String value) {
        require(UUID.fromString(value).toString().equals(value), "Invalid receipt identifier");
        return value;
    }

    private static String read(Path file) throws IOException {
        require(Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS), "Missing ledger or file identity, or invalid marker");
        return Files.readString(file);
    }

    private static void persist(Path file, String contents) throws IOException {
        if (Files.notExists(file, LinkOption.NOFOLLOW_LINKS)) {
            Path tmp = Files.createTempFile(file.getParent(), ".pending-", ".tmp");
            try {
                Files.writeString(tmp, contents);
                try (var channel = FileChannel.open(tmp, StandardOpenOption.WRITE)) { channel.force(true); }
                Files.move(tmp, file, StandardCopyOption.ATOMIC_MOVE);
                try (var directory = FileChannel.open(file.getParent(), StandardOpenOption.READ)) { directory.force(true); }
            } finally { Files.deleteIfExists(tmp); }
        }
        require(read(file).equals(contents), "Conflicting deletion marker or mount");
    }

    void mounts() throws IOException {
        require(read(root.resolve(ID)).equals(deployment) && read(storage.resolve(ID)).equals(deployment)
                && !Files.isSameFile(storage, root), "Wrong ledger or file storage");
    }

    void start() throws IOException {
        String phase = phase();
        if (phase.equals("fresh") || phase.equals("upgrade")) {
            if (phase.equals("fresh")) {
                Files.createDirectories(root);
                Files.createDirectories(storage);
            }
            require(Files.isDirectory(root) && Files.isDirectory(storage), "Mount the original deletion ledger and storage before upgrading");
            var legacy = readMarkers();
            for (var entry : legacy.entrySet()) {
                require(phase.equals("upgrade") && entry.getKey().endsWith(ACCOUNT) && entry.getValue().isEmpty(),
                        "Unexpected markers during initialization");
                String user = entry.getKey().substring(0,36);
                require(db.queryForList("""
                        SELECT id FROM users WHERE id=? AND NOT EXISTS
                        (SELECT 1 FROM account_deletions WHERE user_id=? AND started_at IS NOT NULL)
                        """, user, user).isEmpty(), "Legacy backup conflicts with current ledger. Reconcile offline");
            }
            persist(root.resolve(ID), deployment);
            persist(storage.resolve(ID), deployment);
            mounts();
            legacy.forEach(this::importRecord);
            db.update("UPDATE recovery_state SET phase='ready' WHERE singleton=1 AND phase=?", phase);
        }
        require(phase().equals("ready"), "Restore on hold. Reconcile and approve offline");
        verify(false);
    }

    private Map<String,String> readMarkers() throws IOException {
        var files = new TreeMap<String,String>();
        try (var entries = Files.newDirectoryStream(root)) {
            for (Path path : entries) {
                String name = path.getFileName().toString();
                if (name.equals(ID) || name.matches("\\.pending-[0-9]+\\.tmp")) continue;
                require(name.length()>36 && (name.substring(36).equals(ACCOUNT) || name.substring(36).equals(DOCUMENT)),
                        "Unexpected entry in deletion ledger");
                uuid(name.substring(0,36));
                String keys = read(path);
                require(!keys.isEmpty() || name.endsWith(ACCOUNT), "Missing document keys");
                keys.lines().forEach(DeletionLedger::uuid);
                files.put(name,keys);
            }
        }
        return files;
    }

    Map<String,String> verify(boolean restoring) throws IOException {
        mounts();
        var disk = readMarkers();
        var unknown = new java.util.HashSet<>(disk.keySet());
        db.query("SELECT marker,object_keys,published FROM deletion_records", rs -> {
            String name = rs.getString(1);
            if (unknown.remove(name)) require(rs.getString(2).equals(disk.get(name)), "Ledger contents disagree with database");
            else require(!rs.getBoolean(3) && !restoring, "Missing deletion marker");
        });
        require(restoring || unknown.isEmpty(), "Database is behind deletion ledger. Use offline recovery");
        if (!restoring) {
            require(db.queryForList("""
                    SELECT 1 FROM deletion_records r JOIN documents d ON r.marker=CONCAT(d.id,'.document')
                    UNION ALL SELECT 1 FROM deletion_records r JOIN users u ON r.marker=CONCAT(u.id,'.deleted')
                    LEFT JOIN account_deletions a ON a.user_id=u.id
                    WHERE u.account_state<>'deleting' OR a.started_at IS NULL LIMIT 1
                    """).isEmpty(), "Deleted resource still active. Reconcile offline");
        }
        return disk;
    }

    void importRecord(String name, String keys) {
        db.update("""
                INSERT INTO deletion_records(marker,object_keys,published) VALUES(?,?,TRUE)
                ON DUPLICATE KEY UPDATE published=TRUE
                """, name, keys);
    }

    void enqueue(String marker, Collection<String> keys) {
        for (String key : keys) {
            db.update("INSERT INTO file_cleanup(object_key,marker) VALUES(?,?) ON DUPLICATE KEY UPDATE retry_at=NOW(6)",
                    uuid(key),marker);
        }
    }

    void recordDocument(String id, List<String> keys) {
        require(!keys.isEmpty(), "Document has no versions");
        String marker = uuid(id) + DOCUMENT;
        String contents = String.join("\n", keys);
        db.update("INSERT INTO deletion_records(marker,object_keys) VALUES(?,?)",marker,contents);
        enqueue(marker,keys);
        // Never record a rolled-back deletion. A crash here leaves a durable outbox row.
        TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
            @Override public void afterCommit() {
                try { write(marker,contents); }
                catch (Exception failure) { log.error("Deletion ledger write pending, check storage"); }
            }
        });
    }

    void recordAccount(String uid, String receipt) {
        var keys = db.queryForList("SELECT object_key FROM deletion_files WHERE receipt=? ORDER BY object_key", String.class,receipt);
        db.update("""
                INSERT INTO deletion_records(marker,object_keys) VALUES(?,?)
                ON DUPLICATE KEY UPDATE marker=marker
                """, uuid(uid)+ACCOUNT,String.join("\n",keys));
    }

    private synchronized void write(String marker,String contents) throws IOException {
        mounts();
        uuid(marker.substring(0,36));
        require(List.of(ACCOUNT,DOCUMENT).contains(marker.substring(36)), "Invalid marker");
        persist(root.resolve(marker), contents);
    }

    void publish(String marker) throws IOException {
        String contents = db.queryForObject("SELECT object_keys FROM deletion_records WHERE marker=?",String.class,marker);
        write(marker,contents);
        db.update("UPDATE deletion_records SET published=TRUE WHERE marker=? AND published=FALSE",marker);
    }

    void remove(String key) throws IOException {
        mounts();
        Files.deleteIfExists(storage.resolve(uuid(key)));
    }
}
