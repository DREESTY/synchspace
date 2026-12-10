package com.syncspace.workspace.domain;

import jakarta.persistence.Column;
import jakarta.persistence.Embeddable;
import jakarta.persistence.EmbeddedId;
import jakarta.persistence.Entity;
import jakarta.persistence.EnumType;
import jakarta.persistence.Enumerated;
import jakarta.persistence.Table;
import jakarta.persistence.Version;
import java.io.Serializable;
import java.time.Instant;
import java.util.UUID;

/** A user's role in a workspace. Role changes are validated by {@code WorkspacePolicy} first. */
@Entity
@Table(name = "workspace_memberships")
public class WorkspaceMembership {

    @Embeddable
    public record Key(
            @Column(name = "workspace_id", nullable = false) UUID workspaceId,
            @Column(name = "user_id", nullable = false) UUID userId) implements Serializable {}

    @EmbeddedId
    private Key id;

    @Enumerated(EnumType.STRING)
    @Column(nullable = false, length = 16)
    private WorkspaceRole role;

    @Column(name = "invited_by")
    private UUID invitedBy;

    @Column(name = "joined_at", nullable = false, updatable = false)
    private Instant joinedAt;

    @Column(name = "updated_at", nullable = false)
    private Instant updatedAt;

    @Version
    private long version;

    protected WorkspaceMembership() {}

    public static WorkspaceMembership join(UUID workspaceId, UUID userId, WorkspaceRole role, UUID invitedBy,
            Instant now) {
        WorkspaceMembership m = new WorkspaceMembership();
        m.id = new Key(workspaceId, userId);
        m.role = role;
        m.invitedBy = invitedBy;
        m.joinedAt = now;
        m.updatedAt = now;
        return m;
    }

    /** Callers check {@code WorkspacePolicy} first; OWNER changes only happen inside an ownership transfer. */
    public void changeRole(WorkspaceRole role, Instant now) {
        this.role = role;
        this.updatedAt = now;
    }

    public Key getId() { return id; }
    public UUID getWorkspaceId() { return id.workspaceId(); }
    public UUID getUserId() { return id.userId(); }
    public WorkspaceRole getRole() { return role; }
    public UUID getInvitedBy() { return invitedBy; }
    public Instant getJoinedAt() { return joinedAt; }
    public Instant getUpdatedAt() { return updatedAt; }
    public long getVersion() { return version; }
}
