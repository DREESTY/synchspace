package com.syncspace.common.outbox;

import static org.assertj.core.api.Assertions.assertThat;

import com.syncspace.common.id.Ids;
import com.syncspace.common.security.SecretBox;
import com.syncspace.support.CapturingEmailSender;
import com.syncspace.support.IntegrationTestBase;
import com.syncspace.support.TestOutboxHandler;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionTemplate;

class OutboxIntegrationTest extends IntegrationTestBase {

    @Autowired OutboxService outbox;
    @Autowired OutboxProcessor processor;
    @Autowired CapturingEmailSender email;
    @Autowired SecretBox box;
    @Autowired TransactionTemplate tx;
    @Autowired JdbcTemplate jdbc;

    @BeforeEach
    void clean() {
        email.clear();
        // drain anything left by other tests
        while (processor.processBatch() > 0) {}
        email.clear();
    }

    private UUID enqueue(String to, String secret) {
        return tx.execute(s -> outbox.enqueue("TEST", Ids.newId(), TestOutboxHandler.TYPE,
                Map.of("to", to, "secret", box.seal(secret))));
    }

    @Test
    void deliversExactlyOnceAndScrubsSensitiveFields() {
        UUID id = enqueue("once@example.com", "secret-value");
        String stored = jdbc.queryForObject("select payload::text from outbox_events where id = ?", String.class, id);
        assertThat(stored).doesNotContain("secret-value"); // encrypted at rest

        assertThat(processor.processBatch()).isEqualTo(1);
        assertThat(processor.processBatch()).isZero();     // already processed: no duplicate
        assertThat(email.sentTo("once@example.com")).singleElement()
                .satisfies(m -> assertThat(m.text()).isEqualTo("secret-value"));

        Map<String, Object> row = jdbc.queryForMap(
                "select processed_at, attempts, jsonb_exists(payload, 'secret') as has_secret from outbox_events where id = ?", id);
        assertThat(row.get("processed_at")).isNotNull();
        assertThat(row.get("attempts")).isEqualTo(1);
        assertThat(row.get("has_secret")).isEqualTo(false);
    }

    @Test
    void rolledBackTransactionProducesNoEvent() {
        UUID aggregate = Ids.newId();
        try {
            tx.executeWithoutResult(s -> {
                outbox.enqueue("TEST", aggregate, TestOutboxHandler.TYPE, Map.of("to", "x@example.com", "secret", "x"));
                throw new IllegalStateException("business failure");
            });
        } catch (IllegalStateException expected) {
            // rollback
        }
        assertThat(jdbc.queryForObject("select count(*) from outbox_events where aggregate_id = ?", Integer.class,
                aggregate)).isZero();
    }

    @Test
    void failedDeliveryBacksOffAndIsRetriedWithoutDuplicates() {
        UUID id = enqueue("retry@example.com", "s2");
        email.failNext(1);
        assertThat(processor.processBatch()).isZero();
        Map<String, Object> failed = jdbc.queryForMap(
                "select attempts, processed_at, last_error, next_attempt_at > now() as backed_off from outbox_events where id = ?",
                id);
        assertThat(failed.get("attempts")).isEqualTo(1);
        assertThat(failed.get("processed_at")).isNull();
        assertThat((String) failed.get("last_error")).contains("simulated SMTP outage");
        assertThat(failed.get("backed_off")).isEqualTo(true);

        assertThat(processor.processBatch()).isZero(); // not due yet
        jdbc.update("update outbox_events set next_attempt_at = now() where id = ?", id);
        assertThat(processor.processBatch()).isEqualTo(1);
        assertThat(email.sentTo("retry@example.com")).hasSize(1);
    }

    @Test
    void outboxRequiresAnExistingTransaction() {
        org.assertj.core.api.Assertions.assertThatThrownBy(() ->
                        outbox.enqueue("TEST", Ids.newId(), TestOutboxHandler.TYPE, Map.of()))
                .isInstanceOf(org.springframework.transaction.IllegalTransactionStateException.class);
    }
}
