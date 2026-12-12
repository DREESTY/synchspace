package com.syncspace.document.attachment;

import com.syncspace.file.storage.ObjectStorage;
import java.sql.Timestamp;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import net.javacrumbs.shedlock.spring.annotation.SchedulerLock;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

/**
 * Deletes storage objects queued in {@code storage_deletions} (by the trigger on {@code attachments}:
 * a deleted attachment, a page deleted for good, the trash and workspace purges). A failure is
 * retried with backoff (1 min, doubling, at most 1 h); a missing object counts as deleted. Abandoned
 * uploads are swept by the existing upload sweep (WorkspaceMaintenance). Tests call {@link #sweep}.
 */
@Component
public class AttachmentMaintenance {

    private static final Logger log = LoggerFactory.getLogger(AttachmentMaintenance.class);

    private final JdbcTemplate jdbc;
    private final ObjectStorage storage;
    private final Clock clock;

    public AttachmentMaintenance(JdbcTemplate jdbc, ObjectStorage storage, Clock clock) {
        this.jdbc = jdbc;
        this.storage = storage;
        this.clock = clock;
    }

    @Scheduled(fixedDelayString = "${syncspace.attachments.deletion-interval:PT1M}", initialDelayString = "PT1M")
    @SchedulerLock(name = "attachment-object-deletions", lockAtMostFor = "PT10M")
    public void scheduledRun() {
        int n = sweep();
        if (n > 0) log.info("Attachment maintenance: deleted {} stored objects", n);
    }

    private record Queued(long id, String key, int attempts) {}

    /** Deletes up to 500 due objects; returns how many were deleted. */
    public int sweep() {
        Instant now = clock.instant();
        List<Queued> due = jdbc.query("""
                select id, object_key, attempts from storage_deletions where next_try_at <= ?
                 order by next_try_at, id limit 500""",
                (rs, i) -> new Queued(rs.getLong(1), rs.getString(2), rs.getInt(3)), Timestamp.from(now));
        int deleted = 0;
        for (Queued q : due) {
            try {
                storage.delete(q.key()); // deleting a missing object succeeds (S3 semantics)
                jdbc.update("delete from storage_deletions where id = ?", q.id());
                deleted++;
            } catch (RuntimeException e) {
                long minutes = Math.min(60, 1L << Math.min(q.attempts(), 6));
                jdbc.update("update storage_deletions set attempts = attempts + 1, next_try_at = ? where id = ?",
                        Timestamp.from(now.plus(Duration.ofMinutes(minutes))), q.id());
                log.warn("Attachment maintenance: object {} not deleted (attempt {}): {}", q.key(),
                        q.attempts() + 1, e.getMessage());
            }
        }
        return deleted;
    }
}
