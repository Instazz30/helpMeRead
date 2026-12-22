package com.helpmeread.platform;

import java.io.IOException;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionTemplate;

@Component
class FileCleanup {
    private static final org.slf4j.Logger log = LoggerFactory.getLogger(FileCleanup.class);
    private final DeletionLedger ledger;
    private final JdbcTemplate db;
    private final TransactionTemplate transactions;

    FileCleanup(DeletionLedger ledger, JdbcTemplate db, TransactionTemplate transactions) {
        this.ledger = ledger;
        this.db = db;
        this.transactions = transactions;
    }

    @Scheduled(fixedDelay=3000)
    void sweep() {
        for (String marker : db.queryForList("""
                SELECT marker FROM deletion_records WHERE published=FALSE ORDER BY created_at LIMIT 32
                """, String.class)) {
            try { ledger.publish(marker); }
            catch (IOException | IllegalStateException failure) {
                log.error("Deletion ledger unavailable. Check mounts and pending receipts");
                return;
            }
        }
        for (int i=0; i<32; i++) {
            if (!Boolean.TRUE.equals(transactions.execute(status -> cleanOne()))) break;
        }
    }

    private boolean cleanOne() {
        var rows = db.queryForList("""
                SELECT f.object_key,f.attempts FROM file_cleanup f JOIN deletion_records d ON f.marker=d.marker
                WHERE d.published AND f.retry_at<=NOW(6) ORDER BY f.retry_at LIMIT 1 FOR UPDATE SKIP LOCKED
                """);
        if (rows.isEmpty()) return false;
        String key = (String)rows.getFirst().get("object_key");
        int attempts = ((Number)rows.getFirst().get("attempts")).intValue()+1;
        try {
            if (!db.queryForList("SELECT 1 FROM document_versions WHERE object_key=? LIMIT 1 FOR SHARE", key).isEmpty()
                    || !db.queryForList("SELECT 1 FROM documents WHERE object_key=? FOR SHARE", key).isEmpty())
                throw new IllegalStateException("Referenced object");
            ledger.remove(key);
            db.update("DELETE FROM file_cleanup WHERE object_key=?",key);
        } catch (IOException | IllegalStateException failure) {
            db.update("UPDATE file_cleanup SET attempts=?,retry_at=TIMESTAMPADD(SECOND,?,NOW(6)) WHERE object_key=?",
                    attempts,Math.min(3600,5L << Math.min(10,attempts-1)),key);
            if (attempts >= 3) log.error("Document cleanup repeatedly failed. Check file_cleanup, mounts and references");
            else log.warn("Document cleanup pending, retry scheduled");
        }
        return true;
    }
}
