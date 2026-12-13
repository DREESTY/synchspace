package com.syncspace.document.domain;

import com.syncspace.document.access.DocumentAccessPolicy.DocumentFacts;
import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.EnumType;
import jakarta.persistence.Enumerated;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import jakarta.persistence.Version;
import java.time.Duration;
import java.time.Instant;
import java.util.Objects;
import java.util.UUID;

/**
 * A page in a workspace's document tree. Its body is Yjs state owned by the collab server
 * (document_snapshots / document_updates); this entity is the metadata only. Authorization is
 * {@link com.syncspace.document.access.DocumentAccessPolicy}'s job, checked by callers first.
 */
@Entity
@Table(name = "documents")
public class Document {

    public static final int TITLE_MAX = 200;
    public static final int ICON_MAX = 16;

    @Id
    private UUID id;

    @Column(name = "workspace_id", nullable = false, updatable = false)
    private UUID workspaceId;

    @Column(name = "parent_id")
    private UUID parentId;

    @Column(nullable = false, length = TITLE_MAX)
    private String title;

    @Column(name = "icon_emoji", length = ICON_MAX)
    private String iconEmoji;

    @Column(name = "owner_id", nullable = false)
    private UUID ownerId;

    @Column(name = "created_by", nullable = false, updatable = false)
    private UUID createdBy;

    @Column(name = "last_editor_id")
    private UUID lastEditorId;

    @Enumerated(EnumType.STRING)
    @Column(nullable = false, length = 16)
    private DocumentVisibility visibility;

    @Column(name = "is_template", nullable = false)
    private boolean template;

    @Column(nullable = false, length = Positions.MAX_LENGTH)
    private String position;

    @Column(name = "created_at", nullable = false, updatable = false)
    private Instant createdAt;

    @Column(name = "updated_at", nullable = false)
    private Instant updatedAt;

    @Column(name = "deleted_at")
    private Instant deletedAt;

    @Column(name = "deleted_by")
    private UUID deletedBy;

    @Column(name = "purge_after")
    private Instant purgeAfter;

    @Column(name = "trash_root_id")
    private UUID trashRootId;

    /** Where the initial content comes from (V11); set only when created from a template or copied. */
    @Enumerated(EnumType.STRING)
    @Column(name = "content_source_type", length = 24, updatable = false)
    private ContentSourceType contentSourceType;

    @Column(name = "content_source_id", updatable = false)
    private UUID contentSourceId;

    @Column(name = "content_source_key", length = 64, updatable = false)
    private String contentSourceKey;

    @Version
    private long version;

    protected Document() {}

    /**
     * A new live document. {@code id} may come from the client (offline-first creation) and must be
     * a UUIDv7; the caller has already checked access to the parent and computed the position.
     */
    public static Document create(UUID id, UUID workspaceId, UUID parentId, UUID ownerId, String title,
            DocumentVisibility visibility, boolean template, String position, Instant now) {
        requireV7(id);
        Objects.requireNonNull(workspaceId, "workspaceId");
        Objects.requireNonNull(ownerId, "ownerId");
        Objects.requireNonNull(visibility, "visibility");
        if (template && parentId != null) throw new IllegalArgumentException("templates have no parent");
        if (id.equals(parentId)) throw new IllegalArgumentException("a document can't be its own parent");
        Document d = new Document();
        d.id = id;
        d.workspaceId = workspaceId;
        d.parentId = parentId;
        d.title = normalizeTitle(title);
        d.ownerId = ownerId;
        d.createdBy = ownerId;
        d.lastEditorId = ownerId;
        d.visibility = visibility;
        d.template = template;
        d.position = requirePosition(position);
        d.createdAt = now;
        d.updatedAt = now;
        return d;
    }

    /**
     * Records where this new page's content comes from: a built-in template's key, or the id of a
     * workspace template or of the page it copies. The collab server fills it in on first open.
     */
    public void startFrom(ContentSourceType type, UUID sourceId, String sourceKey) {
        Objects.requireNonNull(type, "type");
        if ((type == ContentSourceType.BUILT_IN_TEMPLATE) != (sourceKey != null)
                || (type == ContentSourceType.BUILT_IN_TEMPLATE) == (sourceId != null)) {
            throw new IllegalArgumentException("a built-in template has a key, other sources an id");
        }
        if (id.equals(sourceId)) throw new IllegalArgumentException("a document can't be its own source");
        this.contentSourceType = type;
        this.contentSourceId = sourceId;
        this.contentSourceKey = sourceKey;
    }

    /** Titles are trimmed; blank means "Untitled" in the UI and is stored as ''. */
    public static String normalizeTitle(String title) {
        String t = title == null ? "" : title.strip();
        if (t.length() > TITLE_MAX) throw new IllegalArgumentException("title longer than " + TITLE_MAX);
        return t;
    }

    public static void requireV7(UUID id) {
        if (id == null || id.version() != 7) throw new IllegalArgumentException("document ids must be UUIDv7");
    }

    private static String requirePosition(String position) {
        if (!Positions.isValid(position)) throw new IllegalArgumentException("invalid position");
        return position;
    }

    public DocumentFacts facts() {
        return new DocumentFacts(ownerId, visibility, isInTrash());
    }

    public void rename(String title, UUID editor, Instant now) {
        requireLive();
        this.title = normalizeTitle(title);
        touch(editor, now);
    }

    public void changeIcon(String iconEmoji, UUID editor, Instant now) {
        requireLive();
        String icon = iconEmoji == null || iconEmoji.isBlank() ? null : iconEmoji.strip();
        if (icon != null && icon.length() > ICON_MAX) throw new IllegalArgumentException("icon too long");
        this.iconEmoji = icon;
        touch(editor, now);
    }

    /** Cycle and depth checks need the tree: see {@code DocumentTree.moveRefusal}. */
    public void moveTo(UUID newParentId, String newPosition, UUID editor, Instant now) {
        requireLive();
        if (id.equals(newParentId)) throw new IllegalArgumentException("a document can't be its own parent");
        if (template && newParentId != null) throw new IllegalArgumentException("templates have no parent");
        this.parentId = newParentId;
        this.position = requirePosition(newPosition);
        touch(editor, now);
    }

    public void changeVisibility(DocumentVisibility visibility, UUID editor, Instant now) {
        requireLive();
        this.visibility = Objects.requireNonNull(visibility, "visibility");
        touch(editor, now);
    }

    public void transferOwnership(UUID newOwnerId, Instant now) {
        this.ownerId = Objects.requireNonNull(newOwnerId, "newOwnerId");
        this.updatedAt = now;
    }

    /**
     * Moves this document to the trash, as part of trashing {@code trashRootId} (itself, or the
     * ancestor whose trashing took it along) so a restore brings the same batch back.
     */
    public void trash(UUID trashRootId, UUID by, Instant now, Duration retention) {
        requireLive();
        if (retention.isNegative() || retention.isZero()) throw new IllegalArgumentException("retention must be positive");
        this.trashRootId = Objects.requireNonNull(trashRootId, "trashRootId");
        this.deletedBy = Objects.requireNonNull(by, "by");
        this.deletedAt = now;
        this.purgeAfter = now.plus(retention);
        this.updatedAt = now;
    }

    public void restore(Instant now) {
        if (!isInTrash()) throw new IllegalStateException("document is not in the trash");
        this.deletedAt = null;
        this.deletedBy = null;
        this.purgeAfter = null;
        this.trashRootId = null;
        this.updatedAt = now;
    }

    public boolean isInTrash() {
        return deletedAt != null;
    }

    private void requireLive() {
        if (isInTrash()) throw new IllegalStateException("document is in the trash");
    }

    private void touch(UUID editor, Instant now) {
        this.lastEditorId = editor;
        this.updatedAt = now;
    }

    public UUID getId() { return id; }
    public UUID getWorkspaceId() { return workspaceId; }
    public UUID getParentId() { return parentId; }
    public String getTitle() { return title; }
    public String getIconEmoji() { return iconEmoji; }
    public UUID getOwnerId() { return ownerId; }
    public UUID getCreatedBy() { return createdBy; }
    public UUID getLastEditorId() { return lastEditorId; }
    public DocumentVisibility getVisibility() { return visibility; }
    public boolean isTemplate() { return template; }
    public ContentSourceType getContentSourceType() { return contentSourceType; }
    public UUID getContentSourceId() { return contentSourceId; }
    public String getContentSourceKey() { return contentSourceKey; }
    public String getPosition() { return position; }
    public Instant getCreatedAt() { return createdAt; }
    public Instant getUpdatedAt() { return updatedAt; }
    public Instant getDeletedAt() { return deletedAt; }
    public UUID getDeletedBy() { return deletedBy; }
    public Instant getPurgeAfter() { return purgeAfter; }
    public UUID getTrashRootId() { return trashRootId; }
    public long getVersion() { return version; }
}
