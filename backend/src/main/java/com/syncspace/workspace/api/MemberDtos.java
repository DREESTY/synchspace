package com.syncspace.workspace.api;

import com.syncspace.workspace.domain.WorkspaceRole;
import io.swagger.v3.oas.annotations.media.Schema;
import jakarta.validation.constraints.NotNull;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;

public final class MemberDtos {

    private MemberDtos() {}

    public enum MemberSort { NAME, JOINED, ROLE }

    public record MemberView(
            UUID userId,
            String fullName,
            String username,
            @Schema(description = "Only returned to members who can manage members") String email,
            WorkspaceRole role,
            Instant joinedAt,
            UUID invitedBy,
            boolean you,
            long version) {}

    public record MemberPage(
            List<MemberView> items,
            @Schema(description = "Opaque; pass back as ?cursor= for the next page. Null on the last page") String nextCursor,
            @Schema(description = "Members per role, ignoring the role filter and search") Map<WorkspaceRole, Long> roleCounts) {}

    public record ChangeRoleRequest(@NotNull WorkspaceRole role, @NotNull Long version) {}
}
