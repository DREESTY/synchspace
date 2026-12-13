package com.syncspace.document.service;

import com.syncspace.auth.service.RequestContext;
import com.syncspace.common.security.RateLimiter;
import com.syncspace.document.access.DocumentErrors;
import com.syncspace.document.api.DocumentDtos.CreateDocumentRequest;
import com.syncspace.document.api.DocumentDtos.DocumentDetail;
import com.syncspace.document.api.DocumentDtos.SaveAsTemplateRequest;
import com.syncspace.document.attachment.AttachmentService;
import com.syncspace.document.attachment.AttachmentService.CopiedFile;
import com.syncspace.document.domain.BuiltInTemplate;
import com.syncspace.document.domain.ContentSourceType;
import com.syncspace.document.service.DocumentService.Created;
import com.syncspace.document.service.DocumentService.Source;
import com.syncspace.workspace.access.WorkspaceAccess;
import com.syncspace.workspace.access.WorkspaceAccess.AccessContext;
import com.syncspace.workspace.access.WorkspacePermission;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * New pages from templates, duplicates and "Save as template" (Phase 4 M8). The backend never
 * reads page content: it records where the content comes from, and copies the source page's files
 * so the copy owns its own. The collab server writes the content when the page is first opened.
 *
 * <p>Copying files can't share a transaction with the database, so it goes in three steps:
 * <ol>
 *   <li>checks: the caller can read the source, and the copy fits the workspace's limits;</li>
 *   <li>each file is copied to a new storage key, queued for deletion first ({@link AttachmentService#copyFiles});</li>
 *   <li>one transaction creates the page, re-checks access and quota, records the files and takes
 *       their keys off the deletion queue ({@link DocumentService#createFrom}).</li>
 * </ol>
 * If step 3 doesn't commit (refused, a conflict, a retry that found the page already made), the
 * copies are deleted at once; if the server stops between steps, the queue deletes them. So a
 * failure never leaves an untracked object, and a retry with the same id is safe.
 */
@Service
public class DocumentCopyService {

    private final DocumentService documents;
    private final AttachmentService attachments;
    private final WorkspaceAccess access;
    private final RateLimiter limiter;
    private final TransactionTemplate readTx;

    public DocumentCopyService(DocumentService documents, AttachmentService attachments, WorkspaceAccess access,
            RateLimiter limiter, PlatformTransactionManager txm) {
        this.documents = documents;
        this.attachments = attachments;
        this.access = access;
        this.limiter = limiter;
        this.readTx = new TransactionTemplate(txm);
        this.readTx.setReadOnly(true);
    }

    /** {@code POST /documents}: a blank page, or one from a template or a copy of a page. */
    public Created create(UUID workspaceId, CreateDocumentRequest req, RequestContext ctx) {
        int sources = (req.templateKey() != null ? 1 : 0) + (req.templateId() != null ? 1 : 0)
                + (req.duplicateOf() != null ? 1 : 0);
        if (sources > 1) throw DocumentErrors.oneSource();
        if (req.templateKey() != null) {
            BuiltInTemplate t = BuiltInTemplate.byKey(req.templateKey()).orElseThrow(DocumentErrors::unknownTemplate);
            return documents.createFrom(workspaceId, req,
                    new Source(ContentSourceType.BUILT_IN_TEMPLATE, null, t.key, false, null), ctx);
        }
        if (req.templateId() != null) {
            return copying(workspaceId, req, ContentSourceType.TEMPLATE, req.templateId(), false, ctx);
        }
        if (req.duplicateOf() != null) {
            return copying(workspaceId, req, ContentSourceType.DUPLICATE, req.duplicateOf(), false, ctx);
        }
        return documents.create(workspaceId, req, ctx);
    }

    /**
     * {@code POST /documents/{docId}/save-as-template}: a new workspace template with a copy of the
     * page's content and files (decision 1 of M8: the page itself is unchanged). Same visibility
     * rules as a duplicate; creating one needs top-level creation rights (EDITOR and up).
     */
    public Created saveAsTemplate(UUID workspaceId, UUID documentId, SaveAsTemplateRequest req, RequestContext ctx) {
        CreateDocumentRequest create = new CreateDocumentRequest(req.id(), null, req.title(), null);
        return copying(workspaceId, create, ContentSourceType.DUPLICATE, documentId, true, ctx);
    }

    private Created copying(UUID workspaceId, CreateDocumentRequest req, ContentSourceType type, UUID sourceId,
            boolean asTemplate, RequestContext ctx) {
        AccessContext a = readTx.execute(s -> access.require(workspaceId, WorkspacePermission.VIEW));
        // A repeated create (same id) copies nothing: createFrom returns the page it made, or 409.
        boolean repeat = req.id() != null && documents.exists(req.id());
        List<CopiedFile> files = List.of();
        if (!repeat) {
            // Before anything is copied: the source must be a live page (or template) the caller can read.
            DocumentDetail source = documents.get(workspaceId, sourceId); // 404 if not readable
            if ((type == ContentSourceType.TEMPLATE) != source.template()) throw DocumentErrors.notFound();
            limiter.enforce("document-copy-user", a.userId().toString());
            files = attachments.copyFiles(workspaceId, sourceId);
        }
        List<CopiedFile> copied = files;
        AtomicBoolean recorded = new AtomicBoolean();
        boolean committed = false;
        try {
            Created c = documents.createFrom(workspaceId, req, new Source(type, sourceId, null, asTemplate, d -> {
                attachments.recordCopies(workspaceId, d.getId(), a.userId(), copied);
                recorded.set(true);
                return copied.size();
            }), ctx);
            committed = true;
            return c;
        } finally {
            // Not recorded (refused, rolled back, or a retry of a create that already happened): the
            // copies belong to nobody, so delete them now rather than waiting for the queue.
            if (!committed || !recorded.get()) attachments.discardCopies(copied);
        }
    }
}
