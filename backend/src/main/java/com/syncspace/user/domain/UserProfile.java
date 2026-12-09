package com.syncspace.user.domain;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.EnumType;
import jakarta.persistence.Enumerated;
import jakarta.persistence.Id;
import jakarta.persistence.PreUpdate;
import jakarta.persistence.Table;
import java.time.Instant;
import java.util.UUID;

@Entity
@Table(name = "user_profiles")
public class UserProfile {

    @Id
    @Column(name = "user_id")
    private UUID userId;

    @Column(name = "full_name", nullable = false, length = 100)
    private String fullName;

    @Column(name = "avatar_attachment_id")
    private UUID avatarAttachmentId;

    @Column(nullable = false, length = 64)
    private String timezone;

    @Enumerated(EnumType.STRING)
    @Column(nullable = false, length = 16)
    private Theme theme;

    @Column(name = "created_at", nullable = false, updatable = false)
    private Instant createdAt;

    @Column(name = "updated_at", nullable = false)
    private Instant updatedAt;

    protected UserProfile() {}

    public static UserProfile create(UUID userId, String fullName, Instant now) {
        UserProfile p = new UserProfile();
        p.userId = userId;
        p.fullName = fullName;
        p.timezone = "UTC";
        p.theme = Theme.SYSTEM;
        p.createdAt = now;
        p.updatedAt = now;
        return p;
    }

    @PreUpdate
    void touch() {
        updatedAt = Instant.now();
    }

    public void update(String fullName, String timezone, Theme theme) {
        if (fullName != null) this.fullName = fullName;
        if (timezone != null) this.timezone = timezone;
        if (theme != null) this.theme = theme;
    }

    public UUID getUserId() { return userId; }
    public String getFullName() { return fullName; }
    public UUID getAvatarAttachmentId() { return avatarAttachmentId; }
    public String getTimezone() { return timezone; }
    public Theme getTheme() { return theme; }
}
