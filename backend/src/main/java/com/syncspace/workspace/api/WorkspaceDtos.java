package com.syncspace.workspace.api;

import com.syncspace.workspace.access.WorkspacePermission;
import com.syncspace.workspace.domain.IconColor;
import com.syncspace.workspace.domain.WorkspaceRole;
import com.syncspace.workspace.domain.WorkspaceStatus;
import io.swagger.v3.oas.annotations.media.Schema;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Positive;
import jakarta.validation.constraints.Size;
import java.net.URI;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

/** Request/response models for /api/v1/workspaces. Entities are never serialised directly. */
public final class WorkspaceDtos {

    private WorkspaceDtos() {}

    public static final String SLUG_PATTERN = "^(?!.*--)[a-z0-9](?:[a-z0-9-]{1,46})[a-z0-9]$";
    /** One short emoji-ish token: no whitespace, no ASCII letters/digits, no control characters. */
    public static final String EMOJI_PATTERN = "^[^\\p{Cntrl}\\s\\p{Alnum}<>&\"'`]{1,16}$";

    public record CreateWorkspaceRequest(
            @NotBlank @Size(max = 80) String name,
            @Pattern(regexp = SLUG_PATTERN, message = "3–48 lowercase letters, digits or hyphens") String slug,
            @Size(max = 500) String description,
            @Pattern(regexp = EMOJI_PATTERN, message = "a single emoji") String iconEmoji,
            IconColor iconColor) {}

    /** Partial update; null fields are unchanged. {@code version} is required. */
    public record UpdateWorkspaceRequest(
            @Size(min = 1, max = 80) String name,
            @Pattern(regexp = SLUG_PATTERN, message = "3–48 lowercase letters, digits or hyphens") String slug,
            @Size(max = 500) String description,
            @Schema(description = "Emoji; empty string clears it") @Pattern(regexp = "^$|" + EMOJI_PATTERN, message = "a single emoji") String iconEmoji,
            IconColor iconColor,
            @Valid PreferencesDto preferences,
            @NotNull Long version) {}

    public record PreferencesDto(
            @NotNull Boolean adminsCanInvite,
            @NotNull @Size(max = 20) List<@NotBlank @Size(max = 253)
                    @Pattern(regexp = "(?i)^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$",
                            message = "a domain such as example.com") String> allowedEmailDomains,
            @NotNull @Min(1) @Max(30) Integer invitationExpiryDays,
            @NotNull WorkspaceRole defaultInviteRole) {}

    public record DeleteWorkspaceRequest(@NotNull @Size(max = 512) String password,
            @NotNull @Size(max = 80) String confirmName) {}

    public record AvatarUploadRequest(
            @NotBlank @Pattern(regexp = "^image/(png|jpeg|webp)$", message = "PNG, JPEG or WebP") String contentType,
            @Positive long size) {}

    public record AvatarUploadResponse(UUID uploadId, URI url, String method, Map<String, String> headers,
            Instant expiresAt, long maxBytes) {}

    public record WorkspaceSummary(
            UUID id,
            String name,
            String slug,
            String description,
            String iconEmoji,
            IconColor iconColor,
            URI avatarUrl,
            WorkspaceStatus status,
            WorkspaceRole role,
            long memberCount,
            UUID ownerId,
            Instant createdAt,
            Instant updatedAt,
            @Schema(description = "Set for archived workspaces") Instant archivedAt,
            @Schema(description = "Set for deleted workspaces: restorable until purgeAfter") Instant deletedAt,
            Instant purgeAfter) {}

    public record WorkspaceList(List<WorkspaceSummary> items, UUID lastWorkspaceId) {}

    public record WorkspaceDetail(
            UUID id,
            String name,
            String slug,
            String description,
            String iconEmoji,
            IconColor iconColor,
            URI avatarUrl,
            WorkspaceStatus status,
            WorkspaceRole role,
            Set<WorkspacePermission> permissions,
            Set<WorkspaceRole> invitableRoles,
            long memberCount,
            OwnerView owner,
            PreferencesDto preferences,
            Instant createdAt,
            Instant updatedAt,
            Instant archivedAt,
            Instant deletedAt,
            Instant purgeAfter,
            long version) {}

    public record OwnerView(UUID id, String fullName, String username) {}
}
