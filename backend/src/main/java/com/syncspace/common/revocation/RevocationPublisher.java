package com.syncspace.common.revocation;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.util.ArrayList;
import java.util.Collection;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicLong;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

/**
 * Tells long-lived connections (the collab server's document rooms, M4) that access may have
 * shrunk, so they re-authorise with the backend and close connections that lost it.
 *
 * <p>Events are published on Redis channel {@value #CHANNEL} <b>after the transaction commits</b>:
 * a rolled-back change publishes nothing, and a subscriber that re-authorises on receipt always
 * reads the committed state. An event carries no decision, only what to re-check:
 * <pre>
 * {"scope":"DOCUMENT","workspaceId":"…","documentIds":["…"]}   visibility, owner, trash, purge
 * {"scope":"GRANT","workspaceId":"…","documentId":"…","userId":"…"}   one member's grant
 * {"scope":"MEMBER","workspaceId":"…","userId":"…"}             left, removed, role changed
 * {"scope":"WORKSPACE","workspaceId":"…"}                        archived, deleted, purged
 * {"scope":"SESSION","userId":"…","sessionId":"…"}             logout, session revoked, refresh reuse
 * {"scope":"USER","userId":"…"}                                 password changed or reset (token version)
 * {"scope":"HEARTBEAT","instance":"…","failures":n}             every second (RevocationHeartbeat)
 * </pre>
 * REST requests need none of this: every request re-reads membership and grants.
 *
 * <p><b>Lost events are made visible, not hidden.</b> Pub/sub keeps nothing, so a subscriber
 * cannot tell a quiet channel from a broken one. The heartbeat tells it: it carries this
 * instance's id and the number of events it failed to publish. A subscriber that stops receiving
 * heartbeats, or sees the failure count change, knows events may have been lost and stops trusting
 * the channel until it has re-checked (ARCHITECTURE §4a, "write lease").
 */
@Component
public class RevocationPublisher {

    public static final String CHANNEL = "collab:revocations";
    private static final Logger log = LoggerFactory.getLogger(RevocationPublisher.class);

    private final StringRedisTemplate redis;
    private final ObjectMapper mapper;
    private final String instance = UUID.randomUUID().toString();
    private final AtomicLong failures = new AtomicLong();

    public RevocationPublisher(StringRedisTemplate redis, ObjectMapper mapper) {
        this.redis = redis;
        this.mapper = mapper;
    }

    public void documents(UUID workspaceId, Collection<UUID> documentIds) {
        if (documentIds.isEmpty()) return;
        List<String> ids = new ArrayList<>();
        documentIds.forEach(id -> ids.add(id.toString()));
        publish(event("DOCUMENT", workspaceId).with("documentIds", ids));
    }

    public void grant(UUID workspaceId, UUID documentId, UUID userId) {
        publish(event("GRANT", workspaceId).with("documentId", documentId.toString()).with("userId", userId.toString()));
    }

    public void member(UUID workspaceId, UUID userId) {
        publish(event("MEMBER", workspaceId).with("userId", userId.toString()));
    }

    public void workspace(UUID workspaceId) {
        publish(event("WORKSPACE", workspaceId));
    }

    /** One session ended: its access tokens stop working at once (SessionJwtAuthenticationConverter). */
    public void session(UUID userId, UUID sessionId) {
        Event e = new Event();
        e.put("scope", "SESSION");
        publish(e.with("userId", userId.toString()).with("sessionId", sessionId.toString()));
    }

    /** Every access token of the user stopped working (token version bumped). */
    public void user(UUID userId) {
        Event e = new Event();
        e.put("scope", "USER");
        publish(e.with("userId", userId.toString()));
    }

    /** Publishes a heartbeat now (RevocationHeartbeat calls this every second). */
    public void heartbeat() {
        Event e = new Event();
        e.put("scope", "HEARTBEAT");
        e.put("instance", instance);
        e.put("failures", failures.get());
        try {
            redis.convertAndSend(CHANNEL, mapper.writeValueAsString(e));
        } catch (JsonProcessingException ex) {
            throw new IllegalStateException(ex);
        } catch (RuntimeException ex) {
            // Subscribers notice the missing heartbeat; nothing else to do here.
            log.debug("Could not publish revocation heartbeat: {}", ex.getMessage());
        }
    }

    /** Events this instance could not publish since it started (carried by every heartbeat). */
    public long failures() {
        return failures.get();
    }

    private static Event event(String scope, UUID workspaceId) {
        Event e = new Event();
        e.put("scope", scope);
        e.put("workspaceId", workspaceId.toString());
        return e;
    }

    /** Registers the event to go out once the current transaction commits (at once if there is none). */
    private void publish(Event event) {
        String json;
        try {
            json = mapper.writeValueAsString(event);
        } catch (JsonProcessingException e) {
            throw new IllegalStateException(e);
        }
        if (!TransactionSynchronizationManager.isSynchronizationActive()) {
            send(json);
            return;
        }
        TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
            @Override
            public void afterCommit() {
                send(json);
            }
        });
    }

    private void send(String json) {
        try {
            redis.convertAndSend(CHANNEL, json);
        } catch (RuntimeException e) {
            // The change is committed either way. The event is not retried here: the next heartbeat
            // carries the new failure count, and subscribers re-check everything they hold.
            failures.incrementAndGet();
            log.warn("Could not publish revocation event {}: {}", json, e.getMessage());
        }
    }

    private static final class Event extends LinkedHashMap<String, Object> {
        Event with(String key, Object value) {
            put(key, value);
            return this;
        }
    }
}
