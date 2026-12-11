package com.syncspace.document.api;

import com.syncspace.document.domain.DocumentAccess;
import com.syncspace.document.domain.DocumentVisibility;
import com.syncspace.workspace.domain.WorkspaceRole;
import io.swagger.v3.oas.annotations.media.Schema;
import jakarta.validation.constraints.NotNull;
import java.time.Instant;
import java.util.List;
import java.util.UUID;

/** Request and response bodies of the document sharing endpoints (M3). */
public final class SharingDtos {

    private SharingDtos() {}

    public record DocumentPersonRef(UUID id, String fullName, String username) {}

    @Schema(description = "One member's explicit access to a page")
    public record GrantView(
            UUID userId,
            String fullName,
            String username,
            @Schema(description = "Their workspace role") WorkspaceRole role,
            @Schema(description = "The level granted") DocumentAccess access,
            @Schema(description = "What they can actually do: the grant, the role's own access and the VIEWER cap together")
            DocumentAccess effectiveAccess,
            UUID grantedBy,
            Instant grantedAt,
            Instant updatedAt) {}

    @Schema(description = "Who can reach a page. `grants` is present only for those who may share it")
    public record AccessView(
            UUID documentId,
            DocumentVisibility visibility,
            DocumentPersonRef owner,
            @Schema(description = "False once the owner has left or been removed from the workspace") boolean ownerIsMember,
            DocumentAccess yourAccess,
            @Schema(description = "You may share, change grants, change visibility") boolean canShare,
            @Schema(description = "You may hand the page to another member") boolean canTransfer,
            List<GrantView> grants,
            @Schema(description = "The page's version, for visibility and transfer requests") long version) {}

    public record GrantRequest(@NotNull @Schema(description = "VIEW, COMMENT or EDIT") DocumentAccess access) {}

    public record VisibilityRequest(@NotNull DocumentVisibility visibility, @NotNull Long version) {}

    public record TransferRequest(
            @NotNull UUID newOwnerId,
            @NotNull Long version,
            @Schema(description = "Optional: keep the previous owner on the page with this grant (VIEW, COMMENT or EDIT)")
            DocumentAccess previousOwnerAccess) {}

    @Schema(description = "The outcome of a transfer: identifiers only, never content")
    public record TransferResult(UUID documentId, UUID ownerId, long version) {}

    @Schema(description = "A private page as workspace OWNER/ADMIN see it: metadata only, never content")
    public record PrivateDocumentItem(
            UUID id,
            String title,
            String iconEmoji,
            DocumentPersonRef owner,
            boolean ownerIsMember,
            Instant createdAt,
            Instant updatedAt,
            long version) {}

    public record PrivateDocumentPage(List<PrivateDocumentItem> items, String nextCursor) {}
}
