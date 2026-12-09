package com.syncspace.common.outbox;

import com.fasterxml.jackson.databind.JsonNode;
import java.util.UUID;

public record OutboxEvent(UUID id, String aggregateType, UUID aggregateId, String eventType, JsonNode payload,
        int attempts) {}
