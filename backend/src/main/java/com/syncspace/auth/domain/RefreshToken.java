package com.syncspace.auth.domain;

import com.syncspace.common.id.Ids;
import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import java.time.Instant;
import java.util.UUID;

/**
 * Opaque refresh token; only its SHA-256 hash is stored. Each rotation creates a successor in the
 * same family. Presenting a token that was already rotated is reuse and revokes the family.
 */
@Entity
@Table(name = "refresh_tokens")
public class RefreshToken {

    @Id
    private UUID id;

    @Column(name = "session_id", nullable = false)
    private UUID sessionId;

    @Column(name = "family_id", nullable = false)
    private UUID familyId;

    @Column(name = "token_hash", nullable = false)
    private byte[] tokenHash;

    @Column(name = "expires_at", nullable = false)
    private Instant expiresAt;

    @Column(name = "rotated_at")
    private Instant rotatedAt;

    @Column(name = "replaced_by_id")
    private UUID replacedById;

    @Column(name = "revoked_at")
    private Instant revokedAt;

    @Column(name = "created_at", nullable = false, updatable = false)
    private Instant createdAt;

    /** The successor, sealed; kept only during the retry window (see RefreshService). */
    @Column(name = "successor_sealed")
    private String successorSealed;

    /** SHA-256 of the CSRF value presented by the request that rotated this token. */
    @Column(name = "rotation_csrf_hash")
    private byte[] rotationCsrfHash;

    protected RefreshToken() {}

    public static RefreshToken issue(UUID sessionId, UUID familyId, byte[] tokenHash, Instant expiresAt, Instant now) {
        RefreshToken t = new RefreshToken();
        t.id = Ids.newId();
        t.sessionId = sessionId;
        t.familyId = familyId;
        t.tokenHash = tokenHash;
        t.expiresAt = expiresAt;
        t.createdAt = now;
        return t;
    }

    public void markRotated(UUID successorId, Instant now, String sealedSuccessor, byte[] csrfHash) {
        rotatedAt = now;
        replacedById = successorId;
        successorSealed = sealedSuccessor;
        rotationCsrfHash = csrfHash;
    }

    public void clearSealedSuccessor() {
        successorSealed = null;
    }

    public void revoke(Instant now) {
        if (revokedAt == null) revokedAt = now;
    }

    public boolean isRotated() { return rotatedAt != null; }
    public boolean isRevoked() { return revokedAt != null; }
    public boolean isExpired(Instant now) { return !expiresAt.isAfter(now); }

    public UUID getId() { return id; }
    public UUID getSessionId() { return sessionId; }
    public UUID getFamilyId() { return familyId; }
    public Instant getExpiresAt() { return expiresAt; }
    public Instant getRotatedAt() { return rotatedAt; }
    public UUID getReplacedById() { return replacedById; }
    public Instant getRevokedAt() { return revokedAt; }
    public byte[] getTokenHash() { return tokenHash; }
    public String getSuccessorSealed() { return successorSealed; }
    public byte[] getRotationCsrfHash() { return rotationCsrfHash; }
}
