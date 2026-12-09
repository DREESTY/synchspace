package com.syncspace.common.outbox;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.syncspace.common.id.Ids;
import java.sql.Timestamp;
import java.time.Clock;
import java.util.Map;
import java.util.UUID;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

/**
 * Transactional outbox (ADR 10): events are written in the same transaction as the domain change,
 * so an email is never sent for a rolled-back change and never lost for a committed one.
 */
@Service
public class OutboxService {

    private final JdbcTemplate jdbc;
    private final ObjectMapper mapper;
    private final Clock clock;

    public OutboxService(JdbcTemplate jdbc, ObjectMapper mapper, Clock clock) {
        this.jdbc = jdbc;
        this.mapper = mapper;
        this.clock = clock;
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public UUID enqueue(String aggregateType, UUID aggregateId, String eventType, Map<String, Object> payload) {
        UUID id = Ids.newId();
        Timestamp now = Timestamp.from(clock.instant());
        try {
            jdbc.update("""
                    insert into outbox_events (id, aggregate_type, aggregate_id, event_type, payload, created_at, next_attempt_at)
                    values (?, ?, ?, ?, cast(? as jsonb), ?, ?)
                    """, id, aggregateType, aggregateId, eventType, mapper.writeValueAsString(payload), now, now);
        } catch (JsonProcessingException e) {
            throw new IllegalStateException(e);
        }
        return id;
    }
}
