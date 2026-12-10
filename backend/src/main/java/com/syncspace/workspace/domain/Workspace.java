package com.syncspace.workspace.domain;

import com.syncspace.common.id.Ids;
import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.EnumType;
import jakarta.persistence.Enumerated;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import jakarta.persistence.Version;
import java.time.Duration;
import java.time.Instant;
import java.util.UUID;
import org.hibernate.annotations.JdbcTypeCode;
import org.hibernate.type.SqlTypes;

/**
 * A tenant. State changes go through the methods below so the row always satisfies
 * {@code workspaces_status_chk}; ownership changes only via {@link #transferOwnershipTo}.
 */
@Entity
@Table(name = "workspaces")
public class Workspace {

    @Id
    private UUID id;

    @Column(nullable = false, length = 80)
    private String name;

    @Column(length = 48)
    private String slug;

    @Column(nullable = false, length = 500)
    private String description;

    @Column(name = "icon_emoji", length = 16)
    private String iconEmoji;

    @Column(name = "icon_color", nullable = false, length = 16)
    private String iconColor;

    @Column(name = "avatar_key", length = 255)
    private String avatarKey;

    @Column(name = "owner_id", nullable = false)
    private UUID ownerId;

    @Column(name = "created_by", nullable = false, updatable = false)
    private UUID createdBy;

    @Enumerated(EnumType.STRING)
    @Column(nullable = false, length = 16)
    private WorkspaceStatus status;

    @JdbcTypeCode(SqlTypes.JSON)
    @Column(nullable = false, columnDefinition = "jsonb")
    private WorkspacePreferences preferences;

    @Column(name = "archived_at")
    private Instant archivedAt;

    @Column(name = "deleted_at")
    private Instant deletedAt;

    @Column(name = "purge_after")
    private Instant purgeAfter;

    @Column(name = "purged_at")
    private Instant purgedAt;

    @Column(name = "created_at", nullable = false, updatable = false)
    private Instant createdAt;

    @Column(name = "updated_at", nullable = false)
    private Instant updatedAt;

    @Version
    private long version;

    protected Workspace() {}

    public static Workspace create(String name, String slug, String description, String iconEmoji, IconColor color,
            UUID ownerId, Instant now) {
        Workspace w = new Workspace();
        w.id = Ids.newId();
        w.name = name;
        w.slug = slug;
        w.description = description == null ? "" : description;
        w.iconEmoji = iconEmoji;
        w.iconColor = color.dbValue();
        w.ownerId = ownerId;
        w.createdBy = ownerId;
        w.status = WorkspaceStatus.ACTIVE;
        w.preferences = WorkspacePreferences.defaults();
        w.createdAt = now;
        w.updatedAt = now;
        return w;
    }

    public boolean isActive() {
        return status == WorkspaceStatus.ACTIVE;
    }

    public void rename(String name, Instant now) {
        this.name = name;
        touch(now);
    }

    public void changeSlug(String slug, Instant now) {
        this.slug = slug;
        touch(now);
    }

    public void describe(String description, Instant now) {
        this.description = description == null ? "" : description;
        touch(now);
    }

    public void changeIcon(String emoji, IconColor color, Instant now) {
        this.iconEmoji = emoji;
        this.iconColor = color.dbValue();
        touch(now);
    }

    public void changeAvatar(String key, Instant now) {
        this.avatarKey = key;
        touch(now);
    }

    public void changePreferences(WorkspacePreferences prefs, Instant now) {
        this.preferences = prefs;
        touch(now);
    }

    public void archive(Instant now) {
        requireStatus(WorkspaceStatus.ACTIVE);
        status = WorkspaceStatus.ARCHIVED;
        archivedAt = now;
        touch(now);
    }

    public void unarchive(Instant now) {
        requireStatus(WorkspaceStatus.ARCHIVED);
        status = WorkspaceStatus.ACTIVE;
        archivedAt = null;
        touch(now);
    }

    public void markDeleted(Instant now, Duration retention) {
        if (status == WorkspaceStatus.DELETED) throw new IllegalStateException("already deleted");
        status = WorkspaceStatus.DELETED;
        archivedAt = null;
        deletedAt = now;
        purgeAfter = now.plus(retention);
        touch(now);
    }

    public void restoreDeleted(Instant now) {
        requireStatus(WorkspaceStatus.DELETED);
        if (purgedAt != null) throw new IllegalStateException("purged");
        status = WorkspaceStatus.ACTIVE;
        deletedAt = null;
        purgeAfter = null;
        touch(now);
    }

    /** Leaves a tombstone: id, owner and timestamps stay for the audit trail; the slug is released. */
    public void purge(Instant now) {
        requireStatus(WorkspaceStatus.DELETED);
        purgedAt = now;
        slug = null;
        name = "Deleted workspace";
        description = "";
        iconEmoji = null;
        avatarKey = null;
        preferences = WorkspacePreferences.defaults();
        touch(now);
    }

    public void transferOwnershipTo(UUID newOwner, Instant now) {
        this.ownerId = newOwner;
        touch(now);
    }

    private void requireStatus(WorkspaceStatus expected) {
        if (status != expected) throw new IllegalStateException("workspace is " + status + ", expected " + expected);
    }

    private void touch(Instant now) {
        updatedAt = now;
    }

    public UUID getId() { return id; }
    public String getName() { return name; }
    public String getSlug() { return slug; }
    public String getDescription() { return description; }
    public String getIconEmoji() { return iconEmoji; }
    public IconColor getIconColor() { return IconColor.fromDb(iconColor); }
    public String getAvatarKey() { return avatarKey; }
    public UUID getOwnerId() { return ownerId; }
    public UUID getCreatedBy() { return createdBy; }
    public WorkspaceStatus getStatus() { return status; }
    public WorkspacePreferences getPreferences() { return preferences; }
    public Instant getArchivedAt() { return archivedAt; }
    public Instant getDeletedAt() { return deletedAt; }
    public Instant getPurgeAfter() { return purgeAfter; }
    public Instant getPurgedAt() { return purgedAt; }
    public Instant getCreatedAt() { return createdAt; }
    public Instant getUpdatedAt() { return updatedAt; }
    public long getVersion() { return version; }
}
