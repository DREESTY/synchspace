package com.syncspace.user.domain;

import com.syncspace.common.id.Ids;
import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import java.time.Instant;
import java.util.UUID;

/** One row per signed-in device. Revocation ends the session and its refresh-token family. */
@Entity
@Table(name = "user_sessions")
public class UserSession {

    @Id
    private UUID id;

    @Column(name = "user_id", nullable = false)
    private UUID userId;

    @Column(name = "user_agent", length = 512)
    private String userAgent;

    @Column(name = "ip_hash", length = 64)
    private String ipHash;

    @Column(name = "remember_me", nullable = false)
    private boolean rememberMe;

    @Column(name = "created_at", nullable = false, updatable = false)
    private Instant createdAt;

    @Column(name = "last_seen_at", nullable = false)
    private Instant lastSeenAt;

    @Column(name = "revoked_at")
    private Instant revokedAt;

    @Column(name = "revoke_reason", length = 32)
    private String revokeReason;

    protected UserSession() {}

    public static UserSession start(UUID userId, String userAgent, String ipHash, boolean rememberMe, Instant now) {
        UserSession s = new UserSession();
        s.id = Ids.newId();
        s.userId = userId;
        s.userAgent = userAgent == null ? null : userAgent.substring(0, Math.min(userAgent.length(), 512));
        s.ipHash = ipHash;
        s.rememberMe = rememberMe;
        s.createdAt = now;
        s.lastSeenAt = now;
        return s;
    }

    public void touch(Instant now, String ipHash) {
        lastSeenAt = now;
        if (ipHash != null) this.ipHash = ipHash;
    }

    public void revoke(Instant now, String reason) {
        if (revokedAt == null) {
            revokedAt = now;
            revokeReason = reason;
        }
    }

    public boolean isActive() {
        return revokedAt == null;
    }

    public UUID getId() { return id; }
    public UUID getUserId() { return userId; }
    public String getUserAgent() { return userAgent; }
    public String getIpHash() { return ipHash; }
    public boolean isRememberMe() { return rememberMe; }
    public Instant getCreatedAt() { return createdAt; }
    public Instant getLastSeenAt() { return lastSeenAt; }
    public Instant getRevokedAt() { return revokedAt; }
    public String getRevokeReason() { return revokeReason; }
}
