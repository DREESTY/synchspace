package com.syncspace.collab;

import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
import java.time.Instant;
import java.util.UUID;

/** Request and response of {@code POST /internal/collab/authorize} (docs/ARCHITECTURE.md §4). */
public final class CollabDtos {

    private CollabDtos() {}

    /**
     * @param purpose {@code CONNECT} when a client opens the room (a refusal is audited like any
     *     other refused attempt), {@code RECHECK} when the collab server re-checks an open connection
     *     after a revocation event or on its periodic sweep (not audited: the user did nothing).
     */
    public record CollabAuthorizeRequest(
            @NotNull UUID workspaceId,
            @NotNull UUID documentId,
            @NotBlank @Size(max = 8192) String accessToken,
            @Pattern(regexp = "CONNECT|RECHECK") String purpose) {

        boolean isConnect() {
            return purpose == null || "CONNECT".equals(purpose);
        }
    }

    /**
     * @param access the caller's effective level (VIEW, COMMENT, EDIT or MANAGE)
     * @param readOnly true below EDIT: the collab server drops this connection's document updates
     * @param tokenExpiresAt when the access token stops being accepted; the connection must present
     *     a fresh one before then
     */
    public record CollabAuthorization(
            UUID userId,
            UUID sessionId,
            UUID workspaceId,
            UUID documentId,
            String access,
            boolean readOnly,
            Instant tokenExpiresAt) {}

    /** {@code POST /internal/collab/initial-content}: asked once, when a page with no stored state is opened. */
    public record InitialContentRequest(
            @NotNull UUID workspaceId,
            @NotNull UUID documentId,
            @NotBlank @Size(max = 8192) String accessToken) {}

    /**
     * Where a page's first content comes from. {@code steps[0]} is the page's own source; when that
     * source is a page that was never opened (no stored state), {@code steps[1]} is that page's
     * source, and so on (at most {@link CollabAuthorizationService#MAX_SOURCE_CHAIN}).
     */
    public record InitialContent(java.util.List<SourceStep> steps) {}

    /**
     * @param type        NONE, BUILT_IN_TEMPLATE, TEMPLATE or DUPLICATE
     * @param allowed     false when the content must not be copied (the source is gone or in the
     *     trash, or whoever created the page can no longer read it): the page starts empty
     * @param attachments the source's attachment ids mapped to the page's own copies
     */
    public record SourceStep(
            UUID documentId,
            String type,
            String templateKey,
            UUID sourceId,
            boolean allowed,
            java.util.Map<UUID, UUID> attachments) {}
}
