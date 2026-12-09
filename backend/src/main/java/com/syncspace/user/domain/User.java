package com.syncspace.user.domain;

import com.syncspace.common.id.Ids;
import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.EnumType;
import jakarta.persistence.Enumerated;
import jakarta.persistence.Id;
import jakarta.persistence.PreUpdate;
import jakarta.persistence.Table;
import jakarta.persistence.Version;
import java.time.Instant;
import java.util.UUID;

@Entity
@Table(name = "users")
public class User {

    @Id
    private UUID id;

    @Column(nullable = false, columnDefinition = "citext")
    private String email;

    @Column(nullable = false, columnDefinition = "citext")
    private String username;

    @Column(name = "password_hash")
    private String passwordHash;

    @Enumerated(EnumType.STRING)
    @Column(nullable = false, length = 32)
    private UserStatus status;

    @Column(name = "token_version", nullable = false)
    private int tokenVersion;

    @Column(name = "email_verified_at")
    private Instant emailVerifiedAt;

    @Column(name = "last_active_at")
    private Instant lastActiveAt;

    @Column(name = "deleted_at")
    private Instant deletedAt;

    @Column(name = "created_at", nullable = false, updatable = false)
    private Instant createdAt;

    @Column(name = "updated_at", nullable = false)
    private Instant updatedAt;

    @Version
    private long version;

    protected User() {}

    public static User register(String email, String username, String passwordHash, Instant now) {
        User u = new User();
        u.id = Ids.newId();
        u.email = email;
        u.username = username;
        u.passwordHash = passwordHash;
        u.status = UserStatus.PENDING_VERIFICATION;
        u.createdAt = now;
        u.updatedAt = now;
        return u;
    }

    @PreUpdate
    void touch() {
        updatedAt = Instant.now();
    }

    /** Marks the account as modified (e.g. a profile edit) so its {@code @Version} advances once. */
    public void markModified(Instant now) {
        updatedAt = now;
    }

    public void markEmailVerified(Instant now) {
        if (status == UserStatus.PENDING_VERIFICATION) {
            status = UserStatus.ACTIVE;
        }
        emailVerifiedAt = now;
    }

    public void changeEmail(String newEmail, Instant now) {
        email = newEmail;
        emailVerifiedAt = now;
    }

    /** Sets a new password hash and invalidates every outstanding access token. */
    public void changePassword(String newHash) {
        passwordHash = newHash;
        tokenVersion++;
    }

    public void changeUsername(String newUsername) {
        username = newUsername;
    }

    public void recordActivity(Instant now) {
        lastActiveAt = now;
    }

    public boolean isActive() {
        return status == UserStatus.ACTIVE && deletedAt == null;
    }

    public UUID getId() { return id; }
    public String getEmail() { return email; }
    public String getUsername() { return username; }
    public String getPasswordHash() { return passwordHash; }
    public UserStatus getStatus() { return status; }
    public int getTokenVersion() { return tokenVersion; }
    public Instant getEmailVerifiedAt() { return emailVerifiedAt; }
    public Instant getLastActiveAt() { return lastActiveAt; }
    public Instant getDeletedAt() { return deletedAt; }
    public Instant getCreatedAt() { return createdAt; }
    public long getVersion() { return version; }
}
