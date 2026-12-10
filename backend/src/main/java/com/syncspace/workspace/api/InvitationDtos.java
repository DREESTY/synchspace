package com.syncspace.workspace.api;

import com.syncspace.workspace.domain.IconColor;
import com.syncspace.workspace.domain.InvitationStatus;
import com.syncspace.workspace.domain.WorkspaceRole;
import io.swagger.v3.oas.annotations.media.Schema;
import jakarta.validation.constraints.Email;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;
import java.net.URI;
import java.time.Instant;
import java.util.List;
import java.util.UUID;

public final class InvitationDtos {

    private InvitationDtos() {}

    public record CreateInvitationRequest(
            @NotBlank @Email @Size(max = 254) String email,
            @Schema(description = "ADMIN, EDITOR or VIEWER; defaults to the workspace's default invite role") WorkspaceRole role) {}

    /** The raw token from the emailed link. Always sent in a body, never in a URL. */
    public record TokenRequest(@NotBlank @Size(max = 128) String token) {}

    public record PersonRef(UUID id, String fullName) {}

    public record InvitationView(
            UUID id,
            String email,
            WorkspaceRole role,
            @Schema(description = "PENDING past its expiry is reported as EXPIRED") InvitationStatus status,
            PersonRef invitedBy,
            Instant createdAt,
            Instant expiresAt,
            Instant lastSentAt,
            int sendCount,
            Instant respondedAt,
            @Schema(description = "Whether the caller may resend or revoke it") boolean canManage) {}

    public record InvitationPage(List<InvitationView> items, String nextCursor) {}

    public record WorkspaceBadge(String name, String iconEmoji, IconColor iconColor, URI avatarUrl) {}

    /** What an invitation link shows before the recipient signs in. */
    public record InvitationPreview(
            WorkspaceBadge workspace,
            String inviterName,
            WorkspaceRole role,
            @Schema(description = "The invited address, partly masked (e.g. j•••@example.com)") String emailHint,
            InvitationStatus status,
            Instant expiresAt) {}

    /** A pending invitation addressed to the signed-in user's verified email. */
    public record MyInvitation(
            UUID id,
            UUID workspaceId,
            WorkspaceBadge workspace,
            String inviterName,
            WorkspaceRole role,
            Instant createdAt,
            Instant expiresAt) {}

    public record MyInvitationList(List<MyInvitation> items) {}

    public record AcceptedInvitation(UUID workspaceId, String slug, WorkspaceRole role,
            @Schema(description = "True if the user was already a member; their role is unchanged") boolean alreadyMember) {}
}
