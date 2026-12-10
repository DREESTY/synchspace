package com.syncspace.workspace.domain;

import com.syncspace.common.id.Ids;
import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.EnumType;
import jakarta.persistence.Enumerated;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import jakarta.persistence.Version;
import java.time.Instant;
import java.util.UUID;

/** An emailed invitation. Only the SHA-256 of the token is stored; the token itself is single-use. */
@Entity
@Table(name = "workspace_invitations")
public class WorkspaceInvitation {

    @Id
    private UUID id;

    @Column(name = "workspace_id", nullable = false, updatable = false)
    private UUID workspaceId;

    @Column(nullable = false, columnDefinition = "citext", updatable = false)
    private String email;

    @Enumerated(EnumType.STRING)
    @Column(nullable = false, length = 16)
    private WorkspaceRole role;

    @Column(name = "token_hash", nullable = false)
    private byte[] tokenHash;

    @Enumerated(EnumType.STRING)
    @Column(nullable = false, length = 16)
    private InvitationStatus status;

    @Column(name = "invited_by", nullable = false, updatable = false)
    private UUID invitedBy;

    @Column(name = "expires_at", nullable = false)
    private Instant expiresAt;

    @Column(name = "send_count", nullable = false)
    private int sendCount;

    @Column(name = "last_sent_at", nullable = false)
    private Instant lastSentAt;

    @Column(name = "responded_at")
    private Instant respondedAt;

    @Column(name = "responded_by")
    private UUID respondedBy;

    @Column(name = "created_at", nullable = false, updatable = false)
    private Instant createdAt;

    @Column(name = "updated_at", nullable = false)
    private Instant updatedAt;

    @Version
    private long version;

    protected WorkspaceInvitation() {}

    public static WorkspaceInvitation issue(UUID workspaceId, String email, WorkspaceRole role, byte[] tokenHash,
            UUID invitedBy, Instant now, Instant expiresAt) {
        if (!role.isInvitable()) throw new IllegalArgumentException("OWNER cannot be invited");
        WorkspaceInvitation i = new WorkspaceInvitation();
        i.id = Ids.newId();
        i.workspaceId = workspaceId;
        i.email = email;
        i.role = role;
        i.tokenHash = tokenHash;
        i.status = InvitationStatus.PENDING;
        i.invitedBy = invitedBy;
        i.expiresAt = expiresAt;
        i.sendCount = 1;
        i.lastSentAt = now;
        i.createdAt = now;
        i.updatedAt = now;
        return i;
    }

    /** PENDING but past its expiry counts as EXPIRED everywhere, before the sweeper marks it. */
    public InvitationStatus effectiveStatus(Instant now) {
        return status == InvitationStatus.PENDING && !now.isBefore(expiresAt) ? InvitationStatus.EXPIRED : status;
    }

    public boolean isUsable(Instant now) {
        return effectiveStatus(now) == InvitationStatus.PENDING;
    }

    /** New token, new expiry: the previously emailed link stops working. */
    public void resend(byte[] newTokenHash, Instant now, Instant newExpiry) {
        requireUsable(now);
        tokenHash = newTokenHash;
        expiresAt = newExpiry;
        sendCount++;
        lastSentAt = now;
        updatedAt = now;
    }

    public void accept(UUID userId, Instant now) {
        respond(InvitationStatus.ACCEPTED, userId, now);
    }

    public void reject(UUID userId, Instant now) {
        respond(InvitationStatus.REJECTED, userId, now);
    }

    public void revoke(UUID actorId, Instant now) {
        respond(InvitationStatus.REVOKED, actorId, now);
    }

    public void expire(Instant now) {
        if (status != InvitationStatus.PENDING || now.isBefore(expiresAt)) {
            throw new IllegalStateException("not expirable");
        }
        status = InvitationStatus.EXPIRED;
        respondedAt = now;
        updatedAt = now;
    }

    private void respond(InvitationStatus to, UUID userId, Instant now) {
        requireUsable(now);
        status = to;
        respondedAt = now;
        respondedBy = userId;
        updatedAt = now;
    }

    private void requireUsable(Instant now) {
        if (!isUsable(now)) throw new IllegalStateException("invitation is " + effectiveStatus(now));
    }

    public UUID getId() { return id; }
    public UUID getWorkspaceId() { return workspaceId; }
    public String getEmail() { return email; }
    public WorkspaceRole getRole() { return role; }
    public byte[] getTokenHash() { return tokenHash; }
    public InvitationStatus getStatus() { return status; }
    public UUID getInvitedBy() { return invitedBy; }
    public Instant getExpiresAt() { return expiresAt; }
    public int getSendCount() { return sendCount; }
    public Instant getLastSentAt() { return lastSentAt; }
    public Instant getRespondedAt() { return respondedAt; }
    public UUID getRespondedBy() { return respondedBy; }
    public Instant getCreatedAt() { return createdAt; }
    public Instant getUpdatedAt() { return updatedAt; }
    public long getVersion() { return version; }
}
