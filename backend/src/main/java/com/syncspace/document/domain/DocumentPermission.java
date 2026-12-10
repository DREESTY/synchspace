package com.syncspace.document.domain;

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
import java.util.Objects;
import java.util.UUID;

/**
 * An explicit grant of one document to one member of its workspace. The database removes it with
 * the membership; callers check {@code DocumentAccessPolicy.isGrantable} first.
 */
@Entity
@Table(name = "document_permissions")
public class DocumentPermission {

    @Embeddable
    public record Key(
            @Column(name = "document_id", nullable = false) UUID documentId,
            @Column(name = "user_id", nullable = false) UUID userId) implements Serializable {}

    @EmbeddedId
    private Key id;

    @Column(name = "workspace_id", nullable = false, updatable = false)
    private UUID workspaceId;

    @Enumerated(EnumType.STRING)
    @Column(nullable = false, length = 16)
    private DocumentAccess access;

    @Column(name = "granted_by", nullable = false)
    private UUID grantedBy;

    @Column(name = "granted_at", nullable = false, updatable = false)
    private Instant grantedAt;

    @Column(name = "updated_at", nullable = false)
    private Instant updatedAt;

    @Version
    private long version;

    protected DocumentPermission() {}

    public static DocumentPermission grant(UUID workspaceId, UUID documentId, UUID userId, DocumentAccess access,
            UUID grantedBy, Instant now) {
        DocumentPermission p = new DocumentPermission();
        p.id = new Key(Objects.requireNonNull(documentId, "documentId"), Objects.requireNonNull(userId, "userId"));
        p.workspaceId = Objects.requireNonNull(workspaceId, "workspaceId");
        p.access = requireGrantable(access);
        p.grantedBy = Objects.requireNonNull(grantedBy, "grantedBy");
        p.grantedAt = now;
        p.updatedAt = now;
        return p;
    }

    public void change(DocumentAccess access, UUID by, Instant now) {
        this.access = requireGrantable(access);
        this.grantedBy = Objects.requireNonNull(by, "by");
        this.updatedAt = now;
    }

    private static DocumentAccess requireGrantable(DocumentAccess access) {
        if (access == null || !DocumentAccess.GRANTABLE.contains(access)) {
            throw new IllegalArgumentException("a grant is VIEW, COMMENT or EDIT");
        }
        return access;
    }

    public Key getId() { return id; }
    public UUID getDocumentId() { return id.documentId(); }
    public UUID getUserId() { return id.userId(); }
    public UUID getWorkspaceId() { return workspaceId; }
    public DocumentAccess getAccess() { return access; }
    public UUID getGrantedBy() { return grantedBy; }
    public Instant getGrantedAt() { return grantedAt; }
    public Instant getUpdatedAt() { return updatedAt; }
    public long getVersion() { return version; }
}
