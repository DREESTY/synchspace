package com.syncspace.common.outbox;

/** Delivers one kind of outbox event. Must be safe to call again for the same event (at-least-once). */
public interface OutboxHandler {

    boolean supports(String eventType);

    void handle(OutboxEvent event) throws Exception;

    /** Top-level payload fields to delete once the event is delivered (e.g. encrypted tokens). */
    default java.util.Set<String> sensitiveFields() {
        return java.util.Set.of();
    }
}
