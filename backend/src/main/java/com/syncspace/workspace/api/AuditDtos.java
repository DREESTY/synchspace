package com.syncspace.workspace.api;

import io.swagger.v3.oas.annotations.media.Schema;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;

public final class AuditDtos {

    private AuditDtos() {}

    public enum SortOrder { DESC, ASC }

    /** Who did it. Null actor in an event means the system (scheduled jobs). Emails are never included. */
    public record ActorRef(UUID id, String fullName, String username) {}

    public record TargetRef(
            @Schema(description = "WORKSPACE, USER, INVITATION, DOCUMENT or ATTACHMENT (only the first four can be filtered on)") String type,
            UUID id,
            @Schema(description = "Display label: a member's name, an invitation's address or the workspace name; none for pages and files (titles and file names are never in the log)") String label) {}

    public record AuditEventView(
            UUID id,
            @Schema(description = "e.g. member.role_changed") String action,
            ActorRef actor,
            TargetRef target,
            Instant createdAt,
            @Schema(description = "X-Request-Id of the request that caused it, to match server logs") String traceId,
            @Schema(description = "Event details, e.g. {from, to} for changes. Credentials are always redacted") Map<String, Object> metadata) {}

    public record AuditPage(List<AuditEventView> items,
            @Schema(description = "Opaque; pass back as ?cursor= with the same filters and order. Null on the last page") String nextCursor) {}
}
