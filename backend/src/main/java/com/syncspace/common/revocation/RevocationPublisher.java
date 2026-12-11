package com.syncspace.common.revocation;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.util.ArrayList;
import java.util.Collection;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.UUID;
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
 * </pre>
 * REST requests need none of this: every request re-reads membership and grants.
 */
@Component
public class RevocationPublisher {

    public static final String CHANNEL = "collab:revocations";
    private static final Logger log = LoggerFactory.getLogger(RevocationPublisher.class);

    private final StringRedisTemplate redis;
    private final ObjectMapper mapper;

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
            // The change is committed either way; a lost event is logged, never retried here.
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
