package com.helpmeread.platform;

import java.util.Map;
import java.util.UUID;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.server.ResponseStatusException;

@Component
public class ParseWorker {
    private static final Logger log = LoggerFactory.getLogger(ParseWorker.class);
    private final JdbcTemplate jdbc;
    private final DocumentVersions versions;
    private final FileStorage storage;
    private final AgentClient agent;
    private final ReaderService reader;
    private final TransactionTemplate transactions;

    public ParseWorker(JdbcTemplate jdbc, DocumentVersions versions, FileStorage storage, AgentClient agent,
                       ReaderService reader, PlatformTransactionManager manager) {
        this.jdbc = jdbc;
        this.versions = versions;
        this.storage = storage;
        this.agent = agent;
        this.reader = reader;
        this.transactions = new TransactionTemplate(manager);
    }

    record Job(long version, String lease, int attempt, long securityVersion) {}

    private Job claim() {
        return transactions.execute(status -> {
            if (!jdbc.queryForObject("SELECT parsing FROM admin_policy WHERE singleton=1 FOR SHARE",Boolean.class)) return null;
            var rows = jdbc.queryForList("""
                    SELECT p.version_id,p.attempts,u.security_version FROM parse_jobs p
                    JOIN document_versions v ON v.id=p.version_id JOIN documents d ON d.id=v.document_id
                    JOIN libraries l ON l.id=d.library_id JOIN users u ON u.id=l.owner_id
                    WHERE u.account_state='active' AND ((p.state='queued' AND p.next_attempt_at<=CURRENT_TIMESTAMP(6))
                       OR (p.state='running' AND p.lease_until<CURRENT_TIMESTAMP(6)))
                    ORDER BY p.version_id LIMIT 1 FOR UPDATE OF p SKIP LOCKED
                    """);
            if (rows.isEmpty()) return null;
            var row = rows.getFirst();
            long version = ((Number) row.get("version_id")).longValue();
            int attempt = ((Number) row.get("attempts")).intValue() + 1;
            String lease = UUID.randomUUID().toString();
            jdbc.update("""
                    UPDATE parse_jobs SET state='running',attempts=?,lease_token=?,lease_until=DATE_ADD(CURRENT_TIMESTAMP(6),INTERVAL 300 SECOND),
                    updated_at=CURRENT_TIMESTAMP(6) WHERE version_id=?
                    """, attempt, lease, version);
            return new Job(version, lease, attempt, ((Number) row.get("security_version")).longValue());
        });
    }

    // A security-version change also invalidates publication. Do not wait out the
    // full lease after a freeze. The claim query still requires an active owner.
    private void release(Job job) {
        jdbc.update("""
            UPDATE parse_jobs SET state='queued',lease_token=NULL,lease_until=NULL,next_attempt_at=NOW(6)
            WHERE version_id=? AND state='running' AND lease_token=?
            """,job.version(),job.lease());
    }

    @Scheduled(fixedDelay=1000, initialDelay=1000)
    public void process() {
        Job job = claim();
        if (job == null) return;
        try {
            var rows = jdbc.queryForList("""
                    SELECT v.document_id,u.id AS user_id FROM document_versions v JOIN documents d ON d.id=v.document_id
                    JOIN libraries l ON l.id=d.library_id JOIN users u ON u.id=l.owner_id WHERE v.id=? AND u.account_state='active' AND u.security_version=?
                    """, job.version(), job.securityVersion());
            if (rows.isEmpty()) { release(job); return; }
            Map<String, Object> row = rows.getFirst();
            String document = (String) row.get("document_id");
            var version = versions.get(document, job.version(), null);
            Map<String, Object> parsed = agent.parse(version, storage.path(version.objectKey()));
            reader.publish((String) row.get("user_id"), job.securityVersion(), document, job.version(), job.lease(), parsed);
        } catch (Exception error) {
            String message = "解析暂时未完成，稍后将重试。";
            boolean permanent = false;
            if (error instanceof ResponseStatusException status) {
                if (status.getStatusCode().value() == 404) { release(job); return; }
                message = status.getReason();
                permanent = status.getStatusCode().value() == 422 || status.getStatusCode().value() == 400;
            } else log.warn("Parse job {} failed", job.version(), error);
            String state = permanent || job.attempt() >= 3 ? "failed" : "queued";
            if (message == null) message = "文档解析失败，请稍后重试。";
            message = message.substring(0, Math.min(500, message.length()));
            jdbc.update("""
                    UPDATE parse_jobs SET state=?,error=?,lease_token=NULL,lease_until=NULL,
                    next_attempt_at=DATE_ADD(CURRENT_TIMESTAMP(6),INTERVAL 10 SECOND),updated_at=CURRENT_TIMESTAMP(6)
                    WHERE version_id=? AND state='running' AND lease_token=?
                    """, state, message, job.version(), job.lease());
        }
    }
}
