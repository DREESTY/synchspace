package com.syncspace.document.attachment;

import com.syncspace.activity.AuditService;
import com.syncspace.activity.AuditService.AuditEvent;
import com.syncspace.auth.service.RequestContext;
import com.syncspace.common.error.ApiException;
import com.syncspace.common.id.Ids;
import com.syncspace.common.security.RateLimiter;
import com.syncspace.document.access.DocumentAccessPolicy;
import com.syncspace.document.access.DocumentErrors;
import com.syncspace.document.attachment.AttachmentDtos.AttachmentList;
import com.syncspace.document.attachment.AttachmentDtos.AttachmentView;
import com.syncspace.document.attachment.AttachmentDtos.DownloadLink;
import com.syncspace.document.attachment.AttachmentDtos.StartUploadRequest;
import com.syncspace.document.attachment.AttachmentDtos.StorageUsage;
import com.syncspace.document.attachment.AttachmentDtos.UploadTicket;
import com.syncspace.document.domain.DocumentAccess;
import com.syncspace.document.domain.Document;
import com.syncspace.document.repository.DocumentPermissionRepository;
import com.syncspace.document.repository.DocumentRepository;
import com.syncspace.file.attachment.AttachmentInspector;
import com.syncspace.file.attachment.AttachmentInspector.InvalidFileException;
import com.syncspace.file.attachment.AttachmentType;
import com.syncspace.file.attachment.FileNames;
import com.syncspace.file.storage.ObjectStorage;
import com.syncspace.file.storage.ObjectStorage.ObjectInfo;
import com.syncspace.file.storage.ObjectStorage.PresignedUpload;
import com.syncspace.file.storage.StorageProperties;
import com.syncspace.workspace.access.DeniedActionRecorder;
import com.syncspace.workspace.access.WorkspaceAccess;
import com.syncspace.workspace.access.WorkspaceAccess.AccessContext;
import com.syncspace.workspace.access.WorkspacePermission;
import java.net.URI;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.function.Supplier;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;
import software.amazon.awssdk.core.exception.SdkException;

/**
 * Document attachments: images (PNG, JPEG, WebP) and PDFs, stored privately in object storage.
 *
 * <p><b>Upload</b> (the workspace-avatar pipeline): {@link #startUpload} checks access, type, size,
 * the per-page count and the workspace quota, records a pending upload and hands out a presigned
 * PUT for a random key ({@code ws/{workspaceId}/att/{uuid}}; the file name never appears in it),
 * with the type and length signed. The browser uploads straight to storage. {@link #confirm}
 * re-reads the object, identifies it by its bytes ({@link AttachmentInspector}) and requires that to
 * be the declared type; a bad file is deleted at once. The validated bytes are then written by the
 * server to a new random key: the upload URL keeps working until it expires, so the object behind
 * it could be replaced after the check and must never be the one served. Only then, holding the
 * document's row lock (the lock sharing changes take, so a revocation can't slip in between) and
 * re-checking EDIT, is the attachment recorded. A repeated confirm returns the same attachment.
 * Whatever is left at the upload key (or put there again through the URL) is queued for deletion
 * once the URL has expired.
 *
 * <p><b>Access</b> follows the page: reading needs VIEW (COMMENT included), uploading and deleting
 * EDIT; a page in the trash gives no access to its attachments until restored. An attachment is
 * addressed through its page: an id from another page or workspace is a 404, like a page the caller
 * can't read. Admins get nothing from their role on PRIVATE pages (DocumentAccessPolicy).
 *
 * <p><b>Downloads</b>: short-lived presigned GETs that force the stored type and a disposition
 * ({@code inline} for images; for PDFs {@code attachment}, or {@code inline} to open in a new tab on
 * the storage origin). Every link is issued after a fresh access check.
 *
 * <p><b>Deletion</b>: removing the row (here, or a page/workspace purge via the FK cascade) queues
 * the object through a database trigger; {@link AttachmentMaintenance} deletes it.
 */
@Service
public class AttachmentService {

    private static final Logger log = LoggerFactory.getLogger(AttachmentService.class);
    static final String PURPOSE = "DOCUMENT_ATTACHMENT";
    private static final int QUOTA_LOCK_CLASS = 0x41_54_54_51; // "ATTQ"

    private final WorkspaceAccess access;
    private final DocumentRepository documents;
    private final DocumentPermissionRepository grants;
    private final ObjectStorage storage;
    private final StorageProperties storageProps;
    private final AttachmentProperties props;
    private final AttachmentInspector inspector;
    private final RateLimiter limiter;
    private final AuditService audit;
    private final DeniedActionRecorder denials;
    private final JdbcTemplate jdbc;
    private final Clock clock;
    private final TransactionTemplate tx;
    private final TransactionTemplate readTx;
    /** Bounds the memory spent decoding uploads (see AttachmentProperties#maxConcurrentChecks). */
    private final CheckGate checks;

    public AttachmentService(WorkspaceAccess access, DocumentRepository documents,
            DocumentPermissionRepository grants, ObjectStorage storage, StorageProperties storageProps,
            AttachmentProperties props, RateLimiter limiter, AuditService audit, DeniedActionRecorder denials,
            JdbcTemplate jdbc, Clock clock, PlatformTransactionManager txm) {
        this.access = access;
        this.documents = documents;
        this.grants = grants;
        this.storage = storage;
        this.storageProps = storageProps;
        this.props = props;
        this.inspector = new AttachmentInspector(props.maxImageSide());
        this.limiter = limiter;
        this.audit = audit;
        this.denials = denials;
        this.jdbc = jdbc;
        this.clock = clock;
        this.tx = new TransactionTemplate(txm);
        this.readTx = new TransactionTemplate(txm);
        this.readTx.setReadOnly(true);
        this.checks = new CheckGate(props.maxConcurrentChecks(), props.checkWait());
    }

    /** {@code expiresAt}: when the row expires, after its upload URL has (the URL lives half as long). */
    private record Pending(UUID id, String key, AttachmentType type, long size, String filename, Instant expiresAt) {}

    // ------------------------------------------------------------------------------- reading

    public AttachmentList list(UUID workspaceId, UUID documentId) {
        return readTx.execute(s -> {
            AccessContext a = access.require(workspaceId, WorkspacePermission.VIEW);
            readable(a, documentId, false);
            return new AttachmentList(jdbc.query("""
                    select * from attachments where workspace_id = ? and document_id = ?
                     order by created_at, id limit 1000""", AttachmentService::view, workspaceId, documentId));
        });
    }

    public AttachmentView get(UUID workspaceId, UUID documentId, UUID attachmentId) {
        return readTx.execute(s -> {
            AccessContext a = access.require(workspaceId, WorkspacePermission.VIEW);
            readable(a, documentId, false);
            return find(workspaceId, documentId, attachmentId).orElseThrow(AttachmentService::notFound);
        });
    }

    /** A short-lived link; {@code download} forces a download for images too, {@code false} opens PDFs inline. */
    public DownloadLink link(UUID workspaceId, UUID documentId, UUID attachmentId, Boolean download) {
        Row row = readTx.execute(s -> {
            AccessContext a = access.require(workspaceId, WorkspacePermission.VIEW);
            readable(a, documentId, false);
            return findRow(workspaceId, documentId, attachmentId).orElseThrow(AttachmentService::notFound);
        });
        AttachmentType type = AttachmentType.fromMimeType(row.mimeType()).orElseThrow();
        boolean attach = download != null ? download : !type.isImage();
        String disposition = FileNames.contentDisposition(attach ? "attachment" : "inline", row.filename());
        Instant expires = clock.instant().plus(props.downloadUrlTtl());
        URI url = storageCall(() -> storage.presignDownload(row.key(), type.mimeType, disposition,
                props.downloadUrlTtl()));
        return new DownloadLink(url, expires);
    }

    public StorageUsage usage(UUID workspaceId) {
        return readTx.execute(s -> {
            access.require(workspaceId, WorkspacePermission.VIEW);
            return new StorageUsage(usedBytes(workspaceId), props.workspaceQuotaBytes(), props.maxBytes());
        });
    }

    // ------------------------------------------------------------------------------- upload

    public UploadTicket startUpload(UUID workspaceId, UUID documentId, StartUploadRequest req) {
        AttachmentType type = AttachmentType.fromMimeType(req.contentType()).orElseThrow(AttachmentService::unsupported);
        if (req.size() > props.maxBytes()) throw tooLarge();
        String filename = FileNames.sanitize(req.filename(), type);
        return tx.execute(s -> {
            AccessContext a = access.require(workspaceId, WorkspacePermission.VIEW);
            readable(a, documentId, true);
            limiter.enforce("attachment-upload-user", a.userId().toString());
            // Count and quota under a per-workspace lock, uploads in progress included, so parallel
            // uploads can't each pass the check and together exceed it.
            lockQuota(workspaceId);
            Instant now = clock.instant();
            Long onPage = jdbc.queryForObject("""
                    select (select count(*) from attachments where document_id = ?)
                         + (select count(*) from storage_uploads where purpose = ? and document_id = ?
                              and confirmed_at is null and expires_at > ?)""",
                    Long.class, documentId, PURPOSE, documentId, Timestamp.from(now));
            if (onPage != null && onPage >= props.maxPerDocument()) throw tooManyAttachments();
            if (usedBytes(workspaceId) + req.size() > props.workspaceQuotaBytes()) throw quotaExceeded();
            UUID uploadId = Ids.newId();
            String key = "ws/" + workspaceId + "/att/" + Ids.newId();
            PresignedUpload p = storageCall(() -> storage.presignUpload(key, type.mimeType, req.size(),
                    storageProps.uploadUrlTtl()));
            // The row outlives the URL a little, so a slow upload can still be confirmed.
            jdbc.update("""
                    insert into storage_uploads (id, purpose, workspace_id, document_id, object_key, content_type,
                                                 declared_size, filename, created_by, expires_at)
                    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""", uploadId, PURPOSE, workspaceId, documentId, key,
                    type.mimeType, req.size(), filename, a.userId(),
                    Timestamp.from(now.plus(storageProps.uploadUrlTtl().multipliedBy(2))));
            return new UploadTicket(uploadId, p.url(), p.method(), p.headers(), p.expiresAt(), props.maxBytes());
        });
    }

    /** The attachment, and whether this call created it (false: an earlier confirm already did). */
    public record Confirmed(AttachmentView attachment, boolean created) {}

    public Confirmed confirm(UUID workspaceId, UUID documentId, UUID uploadId, RequestContext ctx) {
        // 1. Authorize; a repeated confirm returns what the first one recorded. Refused because the
        //    caller lost access since starting it: their upload is deleted now, not left to the sweep.
        UUID[] caller = new UUID[1];
        Object found;
        try {
            found = readTx.execute(s -> {
                AccessContext a = access.require(workspaceId, WorkspacePermission.VIEW);
                caller[0] = a.userId();
                readable(a, documentId, true);
                Optional<AttachmentView> done = byUpload(workspaceId, documentId, uploadId, a.userId());
                if (done.isPresent()) return done.get();
                return findPending(workspaceId, documentId, uploadId, a.userId());
            });
        } catch (ApiException e) {
            if (caller[0] != null && isDenial(e)) {
                tx.executeWithoutResult(s -> discardPending(workspaceId, documentId, uploadId, caller[0]));
            }
            throw e;
        }
        if (found instanceof AttachmentView done) return new Confirmed(done, false);
        Pending upload = (Pending) found;

        // 2. Validate the stored bytes, outside any transaction (storage I/O can be slow), a few at a
        //    time: decoding a large image takes a lot of memory however small the file.
        Validated v = checks.run(() -> validate(upload));

        // 3. Store the validated bytes under a new key no upload URL can write (the URL still works
        //    until it expires: whatever it points at may have changed since the read). Queued for
        //    deletion first, so a crash before the attachment is recorded can't orphan it.
        String key = "ws/" + workspaceId + "/att/" + Ids.newId();
        jdbc.update("insert into storage_deletions (object_key, next_try_at) values (?, ?)", key,
                Timestamp.from(clock.instant().plus(STRAY_OBJECT_GRACE)));
        storageCall(() -> {
            storage.put(key, v.data(), v.result().type().mimeType);
            return null;
        });

        // 4. Record it under the page's row lock, re-checking EDIT (a revocation, trash or role change
        //    may have happened meanwhile; if so the file is deleted and the request refused).
        Confirmed out = null;
        try {
            out = tx.execute(s -> {
                AccessContext a = access.require(workspaceId, WorkspacePermission.VIEW);
                Document d = documents.lockInWorkspace(workspaceId, documentId).orElseThrow(DocumentErrors::notFound);
                requireAccess(a, d, true);
                Optional<AttachmentView> done = byUpload(workspaceId, documentId, uploadId, a.userId());
                if (done.isPresent()) return new Confirmed(done.get(), false);
                int claimed = jdbc.update("delete from storage_uploads where id = ? and purpose = ? and confirmed_at is null",
                        upload.id(), PURPOSE);
                if (claimed != 1) throw uploadNotFound(); // expired and swept meanwhile
                UUID id = Ids.newId();
                Instant now = clock.instant();
                AttachmentInspector.Result result = v.result();
                jdbc.update("""
                        insert into attachments (id, workspace_id, document_id, upload_id, uploader_id, object_key,
                                                 filename, mime_type, size_bytes, sha256, width, height, created_at)
                        values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""", id, workspaceId, documentId, uploadId,
                        a.userId(), key, upload.filename(), result.type().mimeType, (long) v.data().length,
                        v.sha256(), result.width(), result.height(), Timestamp.from(now));
                jdbc.update("delete from storage_deletions where object_key = ?", key);
                queueUploadKey(upload.key(), upload.expiresAt());
                // No file name in the audit log: on a private page it is content, and admins read the log.
                Map<String, Object> meta = new LinkedHashMap<>();
                meta.put("documentId", documentId.toString());
                meta.put("type", result.type().mimeType);
                meta.put("bytes", v.data().length);
                audit.record(AuditEvent.inWorkspace("attachment.uploaded", workspaceId, a.userId(), ctx.ipHash())
                        .on("ATTACHMENT", id).with(meta));
                return new Confirmed(find(workspaceId, documentId, id).orElseThrow(), true);
            });
            return out;
        } catch (ApiException e) {
            if (isDenial(e)) {
                // No longer allowed (or the page is gone): the validated file must not linger.
                deleteQuietly(upload.key());
                tx.executeWithoutResult(s -> {
                    jdbc.update("delete from storage_uploads where id = ? and confirmed_at is null", upload.id());
                    queueUploadKey(upload.key(), upload.expiresAt());
                });
            }
            throw e;
        } finally {
            if (out != null && out.created()) {
                deleteQuietly(upload.key()); // now; the queue entry catches anything re-sent until expiry
            } else {
                deleteQuietly(key); // not recorded by this call; its queue entry stays as a backstop
            }
        }
    }

    /** Uploads whose objects nobody claimed get this long before the queue deletes them. */
    private static final Duration STRAY_OBJECT_GRACE = Duration.ofHours(1);

    private record Validated(byte[] data, AttachmentInspector.Result result, String sha256) {}

    /** Reads and checks the uploaded object; a bad one is deleted and the request refused. */
    private Validated validate(Pending upload) {
        ObjectInfo info = storageCall(() -> storage.head(upload.key())).orElseThrow(() -> new ApiException(
                HttpStatus.CONFLICT, "UPLOAD_INCOMPLETE", "The file hasn't finished uploading. Try again."));
        if (info.size() != upload.size()) {
            reject(upload, invalid("The uploaded file isn't the size that was declared."));
        }
        byte[] data;
        try {
            data = storageCall(() -> storage.read(upload.key(), props.maxBytes()));
        } catch (ObjectStorage.TooLargeException e) {
            reject(upload, tooLarge());
            return null; // unreachable
        }
        AttachmentInspector.Result result;
        try {
            result = inspector.inspect(data);
        } catch (InvalidFileException e) {
            reject(upload, invalid(e.getMessage()));
            return null;
        }
        if (result.type() != upload.type()) {
            reject(upload, invalid("The file's contents don't match its type ("
                    + upload.type().mimeType + "). It may have been renamed."));
        }
        // The size checked is the size read: storage may report one length and serve another.
        if (data.length != upload.size()) reject(upload, invalid("The uploaded file isn't the size that was declared."));
        return new Validated(data, result, sha256(data));
    }

    /**
     * Queues an upload's key for deletion once its URL has expired: until then the uploader can put
     * bytes there again, and with the pending row gone nothing else would ever delete them.
     */
    private void queueUploadKey(String key, Instant urlGone) {
        jdbc.update("insert into storage_deletions (object_key, next_try_at) values (?, ?)", key,
                Timestamp.from(urlGone));
    }

    // ------------------------------------------------------------------------------- deletion

    public void delete(UUID workspaceId, UUID documentId, UUID attachmentId, RequestContext ctx) {
        tx.executeWithoutResult(s -> {
            AccessContext a = access.require(workspaceId, WorkspacePermission.VIEW);
            Document d = documents.lockInWorkspace(workspaceId, documentId).orElseThrow(DocumentErrors::notFound);
            requireAccess(a, d, true);
            List<String> keys = jdbc.queryForList("""
                    delete from attachments where id = ? and workspace_id = ? and document_id = ?
                    returning object_key""", String.class, attachmentId, workspaceId, documentId);
            if (keys.isEmpty()) throw notFound();
            audit.record(AuditEvent.inWorkspace("attachment.deleted", workspaceId, a.userId(), ctx.ipHash())
                    .on("ATTACHMENT", attachmentId).with(Map.of("documentId", documentId.toString())));
            // The trigger queued the object; try it right after commit, the sweep retries on failure.
            TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
                @Override
                public void afterCommit() {
                    for (String key : keys) {
                        try {
                            storage.delete(key);
                            jdbc.update("delete from storage_deletions where object_key = ?", key);
                        } catch (RuntimeException e) {
                            log.warn("Attachment object {} not deleted yet (queued): {}", key, e.getMessage());
                        }
                    }
                }
            });
        });
    }

    // ------------------------------------------------------------------------------- copying (M8)

    /** A file of a page being copied: its source, and the id and storage key its copy gets. */
    public record CopiedFile(UUID sourceId, UUID id, String key, String filename, String mimeType, long size,
            String sha256, Integer width, Integer height) {}

    /**
     * Copies every file of {@code sourceDocumentId} to a new storage key (a server-side copy), for a
     * page being duplicated. Nothing is recorded yet: {@link #recordCopies} does that in the new
     * page's transaction. Each new key is queued for deletion before it is written, so a failure or
     * crash at any point leaves no untracked object; the caller discards the copies if the page is
     * not created. Limits are checked first, so nothing is copied that couldn't be kept.
     */
    public List<CopiedFile> copyFiles(UUID workspaceId, UUID sourceDocumentId) {
        record Source(UUID id, String key, String filename, String mime, long size, String sha256, Integer width,
                Integer height) {}
        List<Source> sources = readTx.execute(s -> jdbc.query("""
                select id, object_key, filename, mime_type, size_bytes, sha256, width, height from attachments
                 where workspace_id = ? and document_id = ? order by created_at, id""",
                (rs, i) -> new Source((UUID) rs.getObject(1), rs.getString(2), rs.getString(3), rs.getString(4),
                        rs.getLong(5), rs.getString(6), (Integer) rs.getObject(7), (Integer) rs.getObject(8)),
                workspaceId, sourceDocumentId));
        if (sources == null || sources.isEmpty()) return List.of();
        long total = sources.stream().mapToLong(Source::size).sum();
        if (sources.size() > props.maxPerDocument()) throw tooManyAttachments();
        Long used = readTx.execute(s -> usedBytes(workspaceId));
        if (used != null && used + total > props.workspaceQuotaBytes()) throw quotaExceeded();

        List<CopiedFile> copies = new java.util.ArrayList<>();
        try {
            for (Source src : sources) {
                String key = "ws/" + workspaceId + "/att/" + Ids.newId();
                jdbc.update("insert into storage_deletions (object_key, next_try_at) values (?, ?)", key,
                        Timestamp.from(clock.instant().plus(STRAY_OBJECT_GRACE)));
                storageCall(() -> {
                    storage.copy(src.key(), key);
                    return null;
                });
                copies.add(new CopiedFile(src.id(), Ids.newId(), key, src.filename(), src.mime(), src.size(),
                        src.sha256(), src.width(), src.height()));
            }
        } catch (RuntimeException e) {
            discardCopies(copies);
            throw e;
        }
        return copies;
    }

    /**
     * Records copied files as attachments of the new page, inside the caller's transaction (the one
     * that creates the page): the quota is checked again under the workspace's quota lock, then the
     * rows are inserted and their keys taken off the deletion queue. If that transaction rolls back,
     * the queue entries come back with it and the copies are deleted.
     */
    public void recordCopies(UUID workspaceId, UUID documentId, UUID userId, List<CopiedFile> files) {
        if (files.isEmpty()) return;
        lockQuota(workspaceId);
        long total = files.stream().mapToLong(CopiedFile::size).sum();
        if (usedBytes(workspaceId) + total > props.workspaceQuotaBytes()) throw quotaExceeded();
        Timestamp now = Timestamp.from(clock.instant());
        for (CopiedFile f : files) {
            jdbc.update("""
                    insert into attachments (id, workspace_id, document_id, upload_id, uploader_id, object_key, filename,
                                             mime_type, size_bytes, sha256, width, height, created_at,
                                             source_attachment_id)
                    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""", f.id(), workspaceId, documentId, Ids.newId(),
                    userId, f.key(), f.filename(), f.mimeType(), f.size(), f.sha256(), f.width(), f.height(), now,
                    f.sourceId());
            jdbc.update("delete from storage_deletions where object_key = ?", f.key());
        }
    }

    /** Deletes copies that won't be recorded (best effort; their queue entries are the backstop). */
    public void discardCopies(List<CopiedFile> files) {
        files.forEach(f -> deleteQuietly(f.key()));
    }

    // ------------------------------------------------------------------------------- helpers

    /**
     * The page, if the caller can read it (and edit it, if asked). Not readable, trashed or in
     * another workspace: 404, so existence never leaks; readable but not editable: 403 (audited).
     */
    private Document readable(AccessContext a, UUID documentId, boolean edit) {
        Document d = documents.findInWorkspace(a.workspaceId(), documentId).orElseThrow(DocumentErrors::notFound);
        requireAccess(a, d, edit);
        return d;
    }

    private void requireAccess(AccessContext a, Document d, boolean edit) {
        DocumentAccess level = DocumentAccessPolicy.access(a.role(), a.userId(), d.facts(),
                grants.findAccess(d.getId(), a.userId()).orElse(null));
        if (!level.canRead()) throw DocumentErrors.notFound();
        if (edit && !level.canEdit()) {
            Map<String, Object> meta = new LinkedHashMap<>();
            meta.put("action", "attachment.upload_or_delete");
            meta.put("documentId", d.getId().toString());
            denials.record("document.action_denied", a, meta);
            throw DocumentErrors.forbidden();
        }
    }

    private long usedBytes(UUID workspaceId) {
        Long used = jdbc.queryForObject("""
                select coalesce((select sum(size_bytes) from attachments where workspace_id = ?), 0)
                     + coalesce((select sum(declared_size) from storage_uploads where workspace_id = ? and purpose = ?
                                   and confirmed_at is null and expires_at > ?), 0)""",
                Long.class, workspaceId, workspaceId, PURPOSE, Timestamp.from(clock.instant()));
        return used == null ? 0 : used;
    }

    private void lockQuota(UUID workspaceId) {
        int key = (int) (workspaceId.getMostSignificantBits() ^ workspaceId.getLeastSignificantBits()
                ^ (workspaceId.getLeastSignificantBits() >>> 32));
        jdbc.query("select pg_advisory_xact_lock(?, ?)", rs -> {}, QUOTA_LOCK_CLASS, key);
    }

    private Pending findPending(UUID workspaceId, UUID documentId, UUID uploadId, UUID userId) {
        return jdbc.query("""
                select id, object_key, content_type, declared_size, filename, expires_at from storage_uploads
                 where id = ? and purpose = ? and workspace_id = ? and document_id = ? and created_by = ?
                   and confirmed_at is null and expires_at > ?""",
                (rs, i) -> new Pending((UUID) rs.getObject(1), rs.getString(2),
                        AttachmentType.fromMimeType(rs.getString(3)).orElseThrow(), rs.getLong(4), rs.getString(5),
                        rs.getTimestamp(6).toInstant()),
                uploadId, PURPOSE, workspaceId, documentId, userId, Timestamp.from(clock.instant()))
                .stream().findFirst().orElseThrow(AttachmentService::uploadNotFound);
    }

    /** The page is gone or the caller may no longer edit it (not a missing upload: that's the sweep's). */
    private static boolean isDenial(ApiException e) {
        return "DOCUMENT_NOT_FOUND".equals(e.getCode()) || "DOCUMENT_FORBIDDEN".equals(e.getCode());
    }

    /** Deletes the caller's own pending upload (row now, object right after commit). */
    private void discardPending(UUID workspaceId, UUID documentId, UUID uploadId, UUID userId) {
        List<Map<String, Object>> rows = jdbc.queryForList("""
                delete from storage_uploads where id = ? and purpose = ? and workspace_id = ? and document_id = ?
                   and created_by = ? and confirmed_at is null returning object_key, expires_at""",
                uploadId, PURPOSE, workspaceId, documentId, userId);
        if (rows.isEmpty()) return;
        List<String> keys = rows.stream().map(r -> (String) r.get("object_key")).toList();
        rows.forEach(r -> queueUploadKey((String) r.get("object_key"), ((Timestamp) r.get("expires_at")).toInstant()));
        TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
            @Override
            public void afterCommit() {
                keys.forEach(AttachmentService.this::deleteQuietly);
            }
        });
    }

    private Optional<AttachmentView> byUpload(UUID workspaceId, UUID documentId, UUID uploadId, UUID userId) {
        return jdbc.query("""
                select * from attachments where upload_id = ? and workspace_id = ? and document_id = ?
                   and uploader_id = ?""", AttachmentService::view, uploadId, workspaceId, documentId, userId)
                .stream().findFirst();
    }

    private Optional<AttachmentView> find(UUID workspaceId, UUID documentId, UUID id) {
        return jdbc.query("select * from attachments where id = ? and workspace_id = ? and document_id = ?",
                AttachmentService::view, id, workspaceId, documentId).stream().findFirst();
    }

    private record Row(String key, String mimeType, String filename) {}

    private Optional<Row> findRow(UUID workspaceId, UUID documentId, UUID id) {
        return jdbc.query("""
                select object_key, mime_type, filename from attachments
                 where id = ? and workspace_id = ? and document_id = ?""",
                (rs, i) -> new Row(rs.getString(1), rs.getString(2), rs.getString(3)), id, workspaceId, documentId)
                .stream().findFirst();
    }

    private static AttachmentView view(ResultSet rs, int i) throws SQLException {
        String mime = rs.getString("mime_type");
        return new AttachmentView((UUID) rs.getObject("id"), (UUID) rs.getObject("document_id"),
                rs.getString("filename"), mime, "application/pdf".equals(mime) ? "PDF" : "IMAGE",
                rs.getLong("size_bytes"), (Integer) rs.getObject("width"), (Integer) rs.getObject("height"),
                (UUID) rs.getObject("uploader_id"), rs.getTimestamp("created_at").toInstant());
    }

    /** Throws {@code error} after deleting the rejected object and its pending row. */
    private void reject(Pending upload, ApiException error) {
        deleteQuietly(upload.key());
        tx.executeWithoutResult(s -> {
            if (jdbc.update("delete from storage_uploads where id = ? and confirmed_at is null", upload.id()) == 1) {
                queueUploadKey(upload.key(), upload.expiresAt());
            }
        });
        throw error;
    }

    private void deleteQuietly(String key) {
        try {
            storage.delete(key);
        } catch (RuntimeException e) {
            log.warn("Could not delete object {} (the upload sweep will retry): {}", key, e.getMessage());
        }
    }

    /** Storage errors become a clear, retryable 503 instead of a generic 500. */
    private static <T> T storageCall(Supplier<T> call) {
        try {
            return call.get();
        } catch (SdkException e) {
            log.warn("Object storage unavailable: {}", e.getMessage());
            throw new ApiException(HttpStatus.SERVICE_UNAVAILABLE, "STORAGE_UNAVAILABLE",
                    "File storage isn't reachable right now. Try again in a moment.");
        }
    }

    private static String sha256(byte[] data) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(data));
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    private static String mb(long bytes) {
        return bytes >= 1024L * 1024 * 1024 ? (bytes / (1024L * 1024 * 1024)) + " GB" : (bytes / (1024 * 1024)) + " MB";
    }

    static ApiException notFound() {
        return new ApiException(HttpStatus.NOT_FOUND, "ATTACHMENT_NOT_FOUND", "File not found.");
    }

    private static ApiException unsupported() {
        return new ApiException(HttpStatus.UNSUPPORTED_MEDIA_TYPE, "UNSUPPORTED_FILE_TYPE",
                "Only PNG, JPEG and WebP images and PDF files can be attached.");
    }

    private ApiException tooLarge() {
        return new ApiException(HttpStatus.PAYLOAD_TOO_LARGE, "FILE_TOO_LARGE",
                "Files can be at most " + mb(props.maxBytes()) + ".");
    }

    private ApiException tooManyAttachments() {
        return new ApiException(HttpStatus.CONFLICT, "TOO_MANY_ATTACHMENTS",
                "This page has the most attachments it can hold (" + props.maxPerDocument() + ").");
    }

    private ApiException quotaExceeded() {
        return new ApiException(HttpStatus.PAYLOAD_TOO_LARGE, "QUOTA_EXCEEDED",
                "This workspace has used its file storage (" + mb(props.workspaceQuotaBytes())
                        + "). Delete files you no longer need, or ask an admin.");
    }

    private static ApiException invalid(String message) {
        return new ApiException(HttpStatus.UNPROCESSABLE_ENTITY, "INVALID_FILE", message);
    }

    private static ApiException uploadNotFound() {
        return new ApiException(HttpStatus.NOT_FOUND, "UPLOAD_NOT_FOUND", "Upload not found or expired. Try again.");
    }
}
