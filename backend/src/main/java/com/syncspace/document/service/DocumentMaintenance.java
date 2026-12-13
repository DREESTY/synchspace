package com.syncspace.document.service;

import com.syncspace.activity.AuditService;
import com.syncspace.activity.AuditService.AuditEvent;
import com.syncspace.common.revocation.RevocationPublisher;
import java.sql.Timestamp;
import java.time.Clock;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import net.javacrumbs.shedlock.spring.annotation.SchedulerLock;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Deletes trashed documents for good once their restore window has passed (one instance at a time
 * via ShedLock). A whole trash batch goes in one statement, so a parent is never deleted before its
 * children; Yjs state follows through the FK cascade. Tests call {@link #purgeDue} directly.
 */
@Component
public class DocumentMaintenance {

    private static final Logger log = LoggerFactory.getLogger(DocumentMaintenance.class);

    private final JdbcTemplate jdbc;
    private final AuditService audit;
    private final Clock clock;
    private final TransactionTemplate tx;
    private final RevocationPublisher revocations;

    public DocumentMaintenance(JdbcTemplate jdbc, AuditService audit, Clock clock, PlatformTransactionManager txm,
            RevocationPublisher revocations) {
        this.jdbc = jdbc;
        this.audit = audit;
        this.clock = clock;
        this.tx = new TransactionTemplate(txm);
        this.revocations = revocations;
    }

    @Scheduled(fixedDelayString = "${syncspace.documents.purge-interval:PT1H}", initialDelayString = "PT2M")
    @SchedulerLock(name = "document-maintenance", lockAtMostFor = "PT30M")
    public void scheduledRun() {
        int purged = purgeDue();
        if (purged > 0) log.info("Document maintenance: purged {} trashed documents", purged);
    }

    /** Purges up to 100 due trash batches; returns the number of documents deleted. */
    public int purgeDue() {
        Instant now = clock.instant();
        List<Map<String, Object>> batches = jdbc.queryForList("""
                select distinct workspace_id, trash_root_id from documents
                 where deleted_at is not null and purge_after <= ? limit 100""", Timestamp.from(now));
        int total = 0;
        for (Map<String, Object> b : batches) {
            UUID ws = (UUID) b.get("workspace_id");
            UUID root = (UUID) b.get("trash_root_id");
            try {
                Integer n = tx.execute(s -> {
                    List<UUID> ids = jdbc.queryForList("delete from documents where workspace_id = ? and trash_root_id = ?"
                            + " and deleted_at is not null and purge_after <= ? returning id", UUID.class, ws, root,
                            Timestamp.from(now));
                    int deleted = ids.size();
                    revocations.documents(ws, ids);
                    if (deleted > 0) {
                        audit.record(AuditEvent.inWorkspace("document.purged", ws, null, null).on("DOCUMENT", root)
                                .with(Map.of("count", deleted, "reason", "retention")));
                    }
                    return deleted;
                });
                total += n == null ? 0 : n;
            } catch (RuntimeException e) {
                log.warn("Document maintenance: could not purge trash batch {} in workspace {}", root, ws, e);
            }
        }
        return total;
    }
}
