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
}
