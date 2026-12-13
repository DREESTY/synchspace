package com.syncspace.workspace.service;

import com.syncspace.activity.AuditService;
import com.syncspace.activity.AuditService.AuditEvent;
import com.syncspace.auth.service.RequestContext;
import com.syncspace.common.error.ApiException;
import com.syncspace.common.id.Ids;
import com.syncspace.common.security.RateLimiter;
import com.syncspace.file.image.ImageInspector;
import com.syncspace.file.image.ImageInspector.Format;
import com.syncspace.file.image.ImageInspector.Inspection;
import com.syncspace.file.storage.ObjectStorage;
import com.syncspace.file.storage.ObjectStorage.ObjectInfo;
import com.syncspace.file.storage.ObjectStorage.PresignedUpload;
import com.syncspace.file.storage.StorageProperties;
import com.syncspace.workspace.access.WorkspaceAccess;
import com.syncspace.workspace.access.WorkspaceAccess.AccessContext;
import com.syncspace.workspace.access.WorkspacePermission;
import com.syncspace.workspace.api.WorkspaceDtos.AvatarUploadResponse;
import com.syncspace.workspace.api.WorkspaceDtos.WorkspaceDetail;
import com.syncspace.workspace.domain.Workspace;
import com.syncspace.workspace.repository.WorkspaceRepository;
import java.sql.Timestamp;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import java.util.UUID;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Workspace avatar upload: (1) the server checks type and size and hands out a presigned PUT URL
 * for a server-chosen key; (2) the browser uploads straight to storage; (3) on confirm the server
 * re-reads the object and validates its actual bytes (format, integrity, dimensions); (4) it writes
 * the validated bytes to a new key no upload URL can write, and that copy becomes the avatar. The
 * upload object is deleted, and queued for deletion again when its URL expires, since the URL can
 * still re-create it until then. Rejected or abandoned uploads are deleted the same way.
 */
@Service
public class WorkspaceAvatarService {

    private static final Logger log = LoggerFactory.getLogger(WorkspaceAvatarService.class);
    private static final String PURPOSE = "WORKSPACE_AVATAR";
    /** A copy that no confirm recorded (a crash, a lost race) is deleted after this. */
    private static final Duration STRAY_OBJECT_GRACE = Duration.ofHours(1);

    private final WorkspaceAccess access;
    private final WorkspaceRepository workspaces;
    private final WorkspaceViews views;
    private final ObjectStorage storage;
    private final StorageProperties storageProps;
    private final WorkspaceProperties props;
    private final ImageInspector inspector;
    private final RateLimiter limiter;
    private final AuditService audit;
    private final JdbcTemplate jdbc;
    private final Clock clock;
    private final TransactionTemplate tx;

    public WorkspaceAvatarService(WorkspaceAccess access, WorkspaceRepository workspaces, WorkspaceViews views,
            ObjectStorage storage, StorageProperties storageProps, WorkspaceProperties props, RateLimiter limiter,
            AuditService audit, JdbcTemplate jdbc, Clock clock, PlatformTransactionManager txm) {
        this.access = access;
        this.workspaces = workspaces;
        this.views = views;
        this.storage = storage;
        this.storageProps = storageProps;
        this.props = props;
        this.inspector = new ImageInspector(props.avatar().minSide(), props.avatar().maxSide());
        this.limiter = limiter;
        this.audit = audit;
        this.jdbc = jdbc;
        this.clock = clock;
        this.tx = new TransactionTemplate(txm);
    }

    private record Upload(UUID id, String key, String contentType, UUID createdBy, Instant expiresAt) {}

    public AvatarUploadResponse startUpload(UUID workspaceId, String contentType, long size) {
        Format format = Format.fromMimeType(contentType).orElseThrow(WorkspaceAvatarService::unsupported);
        if (size > props.avatar().maxBytes()) throw tooLarge();
        return tx.execute(s -> {
            AccessContext a = access.require(workspaceId, WorkspacePermission.UPDATE_SETTINGS);
            limiter.enforce("workspace-avatar-user", a.userId().toString());
            UUID uploadId = Ids.newId();
            String key = AvatarKeys.newKey(workspaceId, uploadId, format);
            Instant now = clock.instant();
            PresignedUpload p = storage.presignUpload(key, format.mimeType, size, storageProps.uploadUrlTtl());
            // The row outlives the URL a little so a slow upload can still be confirmed.
            jdbc.update("""
                    insert into storage_uploads (id, purpose, workspace_id, object_key, content_type, declared_size,
                                                 created_by, expires_at)
                    values (?, ?, ?, ?, ?, ?, ?, ?)""", uploadId, PURPOSE, workspaceId, key, format.mimeType, size,
                    a.userId(), Timestamp.from(now.plus(storageProps.uploadUrlTtl().multipliedBy(2))));
            return new AvatarUploadResponse(uploadId, p.url(), p.method(), p.headers(), p.expiresAt(),
                    props.avatar().maxBytes());
        });
    }

    public WorkspaceDetail confirm(UUID workspaceId, UUID uploadId, RequestContext ctx) {
        // 1. Authorize and find the pending upload (short read transaction, no locks held during I/O).
        Upload upload = tx.execute(s -> {
            AccessContext a = access.require(workspaceId, WorkspacePermission.UPDATE_SETTINGS);
            return findPending(workspaceId, uploadId, a.userId());
        });
        // 2. Validate the stored bytes.
        ObjectInfo info = storage.head(upload.key()).orElseThrow(() -> new ApiException(HttpStatus.CONFLICT,
                "UPLOAD_INCOMPLETE", "The file hasn't finished uploading. Try again."));
        if (info.size() > props.avatar().maxBytes()) reject(upload, tooLarge());
        byte[] data;
        try {
            data = storage.read(upload.key(), props.avatar().maxBytes());
        } catch (ObjectStorage.TooLargeException e) {
            reject(upload, tooLarge());
            return null; // unreachable
        }
        Inspection img;
        try {
            img = inspector.inspect(data);
        } catch (ImageInspector.InvalidImageException e) {
            reject(upload, new ApiException(HttpStatus.UNPROCESSABLE_ENTITY, "INVALID_IMAGE", e.getMessage()));
            return null;
        }
        if (!img.format().mimeType.equals(upload.contentType())) {
            reject(upload, new ApiException(HttpStatus.UNPROCESSABLE_ENTITY, "INVALID_IMAGE",
                    "The file's contents don't match its type."));
        }
        // 3. Store the validated bytes under a new key no upload URL can write: the URL stays valid
        //    until it expires, so the upload object may have changed since it was read. Queued for
        //    deletion first, so a crash before the avatar is recorded can't orphan the copy.
        String key = AvatarKeys.newKey(workspaceId, Ids.newId(), img.format());
        queueDeletion(key, clock.instant().plus(STRAY_OBJECT_GRACE));
        storage.put(key, data, img.format().mimeType);
        // 4. Apply under the workspace lock, re-checking permission and that the upload is unused.
        WorkspaceDetail out = null;
        try {
            out = tx.execute(s -> {
                AccessContext a = access.requireLocked(workspaceId, WorkspacePermission.UPDATE_SETTINGS);
                int claimed = jdbc.update(
                        "update storage_uploads set confirmed_at = ? where id = ? and confirmed_at is null",
                        Timestamp.from(clock.instant()), upload.id());
                if (claimed != 1) throw uploadNotFound();
                Workspace w = a.workspace();
                String previous = w.getAvatarKey();
                w.changeAvatar(key, clock.instant());
                workspaces.saveAndFlush(w);
                jdbc.update("delete from storage_deletions where object_key = ?", key);
                queueDeletion(upload.key(), upload.expiresAt());
                audit.record(AuditEvent.inWorkspace("workspace.avatar_changed", w.getId(), a.userId(), ctx.ipHash())
                        .on("WORKSPACE", w.getId()).with(Map.of("format", img.format().name(),
                                "width", img.width(), "height", img.height(), "bytes", data.length)));
                deleteAfterCommit(previous);
                return views.detail(w, a.role());
            });
            return out;
        } finally {
            if (out != null) {
                deleteQuietly(upload.key()); // now; the queue entry catches anything re-sent until expiry
            } else {
                deleteQuietly(key); // not recorded by this call; its queue entry stays as a backstop
            }
        }
    }

    public WorkspaceDetail remove(UUID workspaceId, RequestContext ctx) {
        return tx.execute(s -> {
            AccessContext a = access.requireLocked(workspaceId, WorkspacePermission.UPDATE_SETTINGS);
            Workspace w = a.workspace();
            String previous = w.getAvatarKey();
            if (previous != null) {
                w.changeAvatar(null, clock.instant());
                workspaces.saveAndFlush(w);
                audit.record(AuditEvent.inWorkspace("workspace.avatar_removed", w.getId(), a.userId(), ctx.ipHash())
                        .on("WORKSPACE", w.getId()));
                deleteAfterCommit(previous);
            }
            return views.detail(w, a.role());
        });
    }

    /** Deletes abandoned (never confirmed) uploads and their objects. */
    public int sweepExpiredUploads() {
        var expired = jdbc.query("""
                select id, object_key from storage_uploads
                 where confirmed_at is null and expires_at < ? order by expires_at limit 200""",
                (rs, i) -> Map.entry((UUID) rs.getObject(1), rs.getString(2)), Timestamp.from(clock.instant()));
        for (var e : expired) {
            deleteQuietly(e.getValue());
            jdbc.update("delete from storage_uploads where id = ? and confirmed_at is null", e.getKey());
        }
        return expired.size();
    }

    private Upload findPending(UUID workspaceId, UUID uploadId, UUID userId) {
        return jdbc.query("""
                select id, object_key, content_type, created_by, expires_at from storage_uploads
                 where id = ? and workspace_id = ? and purpose = ? and created_by = ? and confirmed_at is null
                   and expires_at > ?""",
                (rs, i) -> new Upload((UUID) rs.getObject(1), rs.getString(2), rs.getString(3), (UUID) rs.getObject(4),
                        rs.getTimestamp(5).toInstant()),
                uploadId, workspaceId, PURPOSE, userId, Timestamp.from(clock.instant()))
                .stream().findFirst().orElseThrow(WorkspaceAvatarService::uploadNotFound);
    }

    /**
     * Throws {@code error} after deleting the rejected object and its pending row. The URL can still
     * re-create the object until it expires, so the key is queued for deletion until then.
     */
    private void reject(Upload upload, ApiException error) {
        deleteQuietly(upload.key());
        tx.executeWithoutResult(s -> {
            if (jdbc.update("delete from storage_uploads where id = ? and confirmed_at is null", upload.id()) == 1) {
                queueDeletion(upload.key(), upload.expiresAt());
            }
        });
        throw error;
    }

    /** Deleted by the storage deletion queue ({@code AttachmentMaintenance}) once due. */
    private void queueDeletion(String key, Instant due) {
        jdbc.update("insert into storage_deletions (object_key, next_try_at) values (?, ?)", key, Timestamp.from(due));
    }

    /** Queues {@code key} for deletion (in the current transaction) and deletes it after commit. */
    private void deleteAfterCommit(String key) {
        if (key == null) return;
        queueDeletion(key, clock.instant());
        TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
            @Override
            public void afterCommit() {
                deleteQuietly(key);
            }
        });
    }

    void deleteQuietly(String key) {
        try {
            storage.delete(key);
        } catch (RuntimeException e) {
            log.warn("Could not delete object {}: {}", key, e.getMessage());
        }
    }

    private static ApiException unsupported() {
        return new ApiException(HttpStatus.UNSUPPORTED_MEDIA_TYPE, "UNSUPPORTED_IMAGE_TYPE",
                "Use a PNG, JPEG or WebP image.");
    }

    private ApiException tooLarge() {
        return new ApiException(HttpStatus.PAYLOAD_TOO_LARGE, "FILE_TOO_LARGE",
                "The image must be " + (props.avatar().maxBytes() / 1024 / 1024) + " MB or smaller.");
    }

    private static ApiException uploadNotFound() {
        return new ApiException(HttpStatus.NOT_FOUND, "UPLOAD_NOT_FOUND", "Upload not found or expired. Try again.");
    }
}
