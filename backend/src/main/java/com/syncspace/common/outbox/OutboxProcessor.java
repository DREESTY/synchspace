package com.syncspace.common.outbox;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.sql.Timestamp;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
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
 * Delivers pending outbox events. Rows are claimed with {@code FOR UPDATE SKIP LOCKED} (and the
 * job is ShedLock-guarded), so concurrent instances never deliver the same event twice; failures
 * back off exponentially and stop after {@link #MAX_ATTEMPTS}. Delivered rows have their sensitive
 * payload fields removed.
 */
@Component
public class OutboxProcessor {

    static final int MAX_ATTEMPTS = 8;
    private static final int BATCH = 20;
    private static final Logger log = LoggerFactory.getLogger(OutboxProcessor.class);

    private final JdbcTemplate jdbc;
    private final ObjectMapper mapper;
    private final List<OutboxHandler> handlers;
    private final Clock clock;
    private final TransactionTemplate tx;

    public OutboxProcessor(JdbcTemplate jdbc, ObjectMapper mapper, List<OutboxHandler> handlers, Clock clock,
            PlatformTransactionManager txManager) {
        this.jdbc = jdbc;
        this.mapper = mapper;
        this.handlers = handlers;
        this.clock = clock;
        this.tx = new TransactionTemplate(txManager);
    }

    @Scheduled(fixedDelayString = "${syncspace.outbox.poll-interval:PT2S}")
    @SchedulerLock(name = "outbox-processor", lockAtMostFor = "PT5M")
    public void scheduledRun() {
        processBatch();
    }

    /** Processes one batch; returns how many events were delivered. */
    public int processBatch() {
        Integer delivered = tx.execute(status -> {
            Timestamp now = Timestamp.from(clock.instant());
            List<OutboxEvent> batch = jdbc.query("""
                    select id, aggregate_type, aggregate_id, event_type, payload::text, attempts
                    from outbox_events
                    where processed_at is null and next_attempt_at <= ? and attempts < ?
                    order by next_attempt_at
                    limit ?
                    for update skip locked
                    """, (rs, i) -> {
                        try {
                            return new OutboxEvent(rs.getObject(1, UUID.class), rs.getString(2),
                                    rs.getObject(3, UUID.class), rs.getString(4), mapper.readTree(rs.getString(5)),
                                    rs.getInt(6));
                        } catch (Exception e) {
                            throw new IllegalStateException(e);
                        }
                    }, now, MAX_ATTEMPTS, BATCH);
            int ok = 0;
            for (OutboxEvent e : batch) {
                if (deliver(e)) ok++;
            }
            return ok;
        });
        return delivered == null ? 0 : delivered;
    }

    private boolean deliver(OutboxEvent e) {
        OutboxHandler handler = handlers.stream().filter(h -> h.supports(e.eventType())).findFirst().orElse(null);
        Instant now = clock.instant();
        try {
            if (handler == null) throw new IllegalStateException("No handler for " + e.eventType());
            handler.handle(e);
            String[] scrub = handler.sensitiveFields().toArray(String[]::new);
            jdbc.update("update outbox_events set processed_at = ?, attempts = attempts + 1, last_error = null, "
                            + "payload = payload - cast(? as text[]) where id = ?",
                    Timestamp.from(now), scrub, e.id());
            return true;
        } catch (Exception ex) {
            int attempts = e.attempts() + 1;
            Duration backoff = Duration.ofSeconds(Math.min(3600, 10L << Math.min(attempts, 12)));
            String err = ex.getClass().getSimpleName() + ": " + String.valueOf(ex.getMessage());
            log.warn("Outbox event {} ({}) failed on attempt {}: {}", e.id(), e.eventType(), attempts, err);
            jdbc.update("update outbox_events set attempts = ?, next_attempt_at = ?, last_error = ? where id = ?",
                    attempts, Timestamp.from(now.plus(backoff)), err.substring(0, Math.min(err.length(), 1000)),
                    e.id());
            return false;
        }
    }
}
