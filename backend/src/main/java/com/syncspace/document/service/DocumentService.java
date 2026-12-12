package com.syncspace.document.service;

import com.syncspace.activity.AuditService.AuditEvent;
import com.syncspace.activity.AuditService;
import com.syncspace.auth.service.RequestContext;
import com.syncspace.common.error.ApiException;
import com.syncspace.common.id.Ids;
import com.syncspace.common.revocation.RevocationPublisher;
import com.syncspace.common.security.RateLimiter;
import com.syncspace.document.access.DocumentAccessPolicy.DocumentFacts;
import com.syncspace.document.access.DocumentAccessPolicy;
import com.syncspace.document.access.DocumentErrors;
import com.syncspace.document.api.DocumentDtos.BuiltInTemplateSummary;
import com.syncspace.document.api.DocumentDtos.CreateDocumentRequest;
import com.syncspace.document.api.DocumentDtos.DocumentDetail;
import com.syncspace.document.api.DocumentDtos.DocumentPage;
import com.syncspace.document.api.DocumentDtos.DocumentSummary;
import com.syncspace.document.api.DocumentDtos.MoveDocumentRequest;
import com.syncspace.document.api.DocumentDtos.PathItem;
import com.syncspace.document.api.DocumentDtos.TemplateList;
import com.syncspace.document.api.DocumentDtos.TemplateSummary;
import com.syncspace.document.api.DocumentDtos.RecentItem;
import com.syncspace.document.api.DocumentDtos.RecentList;
import com.syncspace.document.api.DocumentDtos.TrashItem;
import com.syncspace.document.api.DocumentDtos.TrashPage;
import com.syncspace.document.api.DocumentDtos.UpdateDocumentRequest;
import com.syncspace.document.domain.BuiltInTemplate;
import com.syncspace.document.domain.ContentSourceType;
import com.syncspace.document.domain.Document;
import com.syncspace.document.domain.DocumentAccess;
import com.syncspace.document.domain.DocumentTree;
import com.syncspace.document.domain.DocumentVisibility;
import com.syncspace.document.domain.Positions;
import com.syncspace.document.repository.DocumentPermissionRepository;
import com.syncspace.document.repository.DocumentRepository;
import com.syncspace.workspace.access.DeniedActionRecorder;
import com.syncspace.workspace.access.WorkspaceAccess.AccessContext;
import com.syncspace.workspace.access.WorkspaceAccess;
import com.syncspace.workspace.access.WorkspacePermission;
import jakarta.persistence.EntityManager;
import java.nio.charset.StandardCharsets;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.UUID;
import java.util.function.ToIntFunction;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.jdbc.core.namedparam.MapSqlParameterSource;
import org.springframework.jdbc.core.namedparam.NamedParameterJdbcTemplate;
import org.springframework.orm.ObjectOptimisticLockingFailureException;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * The document tree: create, read, rename, move, trash, restore, purge, recent.
 *
 * <p>Every method re-checks access inside its own transaction: {@link WorkspaceAccess} (active
 * workspace, current membership, read from the database) and then {@link DocumentAccessPolicy} on
 * the very rows being changed. Lists filter in SQL with the same rule and again in Java, so a row
 * the policy refuses never leaves the service. Structural changes (create, move, trash, restore,
 * purge) take a per-workspace advisory lock first, so two concurrent moves can't together form a
 * cycle or exceed the depth limit: each one validates against the tree the other left behind.
 */
@Service
public class DocumentService {

    public static final int RECENT_LIMIT = 50;
    private static final int MAX_PAGE = 100;
    private static final int DEFAULT_PAGE = 50;
    /** Namespace for the two-key advisory lock, so it can't collide with single-key locks elsewhere. */
    private static final int TREE_LOCK_CLASS = 0x53534454; // "SSDT"

    /** A member sees: WORKSPACE documents, their own, and those granted to them. Same as policy != NONE. */
    private static final String VISIBLE = "(d.visibility = 'WORKSPACE' or d.owner_id = :me or exists ("
            + "select 1 from document_permissions g where g.document_id = d.id and g.user_id = :me))";
    private static final String GRANT = "(select g.access from document_permissions g"
            + " where g.document_id = d.id and g.user_id = :me) as grant_access";
    private static final String HAS_CHILDREN = "exists (select 1 from documents c where c.workspace_id = d.workspace_id"
            + " and c.parent_id = d.id and c.deleted_at is null and (c.visibility = 'WORKSPACE' or c.owner_id = :me"
            + " or exists (select 1 from document_permissions cg where cg.document_id = c.id and cg.user_id = :me)))"
            + " as has_children";

    /** Result of a create: {@code created} is false when an identical earlier create is being repeated. */
    public record Created(DocumentDetail document, boolean created) {}

    private final WorkspaceAccess access;
    private final DocumentRepository documents;
    private final DocumentPermissionRepository grants;
    private final NamedParameterJdbcTemplate sql;
    private final EntityManager em;
    private final AuditService audit;
    private final DeniedActionRecorder denials;
    private final RateLimiter limiter;
    private final Clock clock;
    private final Duration trashRetention;
    private final RevocationPublisher revocations;

    public DocumentService(WorkspaceAccess access, DocumentRepository documents, DocumentPermissionRepository grants,
            NamedParameterJdbcTemplate sql, EntityManager em, AuditService audit, DeniedActionRecorder denials,
            RateLimiter limiter, Clock clock,
            @Value("${syncspace.documents.trash-retention:P30D}") Duration trashRetention,
            RevocationPublisher revocations) {
        this.access = access;
        this.documents = documents;
        this.grants = grants;
        this.sql = sql;
        this.em = em;
        this.audit = audit;
        this.denials = denials;
        this.limiter = limiter;
        this.clock = clock;
        this.trashRetention = trashRetention;
        this.revocations = revocations;
    }

    // ------------------------------------------------------------------------------- create

    @Transactional
    public Created create(UUID workspaceId, CreateDocumentRequest req, RequestContext ctx) {
        return createFrom(workspaceId, req, null, ctx);
    }

    /**
     * Where a new page's content comes from (M8), and what else must happen in its transaction.
     *
     * @param sourceId      a workspace template or the page copied (null for a built-in template)
     * @param key           a built-in template's key
     * @param asTemplate    the new document is a workspace template ("Save as template")
     * @param inTransaction runs after the document row exists, in the same transaction (records the
     *                      copied files); returns how many files it copied, for the audit log
     */
    public record Source(ContentSourceType type, UUID sourceId, String key, boolean asTemplate,
            ToIntFunction<Document> inTransaction) {}

    /**
     * Creates a page, optionally from a {@link Source}. The source is re-checked here, in the same
     * transaction: the caller must still be able to read it (VIEW), and a template must be a
     * template. A copy of a PRIVATE source is PRIVATE (decision 4 of M8): asking for WORKSPACE is
     * refused. Grants are never copied.
     */
    @Transactional
    public Created createFrom(UUID workspaceId, CreateDocumentRequest req, Source source, RequestContext ctx) {
        AccessContext a = access.require(workspaceId, WorkspacePermission.VIEW);
        UUID id = req.id() != null ? req.id() : Ids.newId();
        if (id.version() != 7) throw DocumentErrors.invalidId();
        lockTree(workspaceId);

        // Idempotent retry: the same user repeating a create with the same id in the same workspace.
        Optional<Document> existing = documents.findById(id);
        if (existing.isPresent()) return repeatedCreate(a, existing.get());

        boolean asTemplate = source != null && source.asTemplate();
        Document from = null;
        if (source != null && source.sourceId() != null) {
            from = documents.findInWorkspace(workspaceId, source.sourceId())
                    .filter(s -> !s.isInTrash() && accessTo(a, s).canRead())
                    .orElseThrow(DocumentErrors::notFound);
            if ((source.type() == ContentSourceType.TEMPLATE) != from.isTemplate()) throw DocumentErrors.notFound();
        }
        if (asTemplate && req.parentId() != null) throw DocumentErrors.templateNotInTree();

        Document parent = null;
        if (req.parentId() != null) {
            parent = documents.findInWorkspace(workspaceId, req.parentId()).orElseThrow(DocumentErrors::parentNotFound);
            DocumentAccess onParent = accessTo(a, parent);
            if (!onParent.canRead()) throw DocumentErrors.parentNotFound();
            if (!onParent.canEdit()) throw denied(a, "create", parent.getId());
            if (parent.isTemplate()) throw DocumentErrors.templateNotInTree();
            int depth = documents.ancestorIds(workspaceId, parent.getId(), DocumentTree.MAX_DEPTH).size() + 2;
            if (depth > DocumentTree.MAX_DEPTH) throw DocumentErrors.depthLimit();
        } else if (!DocumentAccessPolicy.canCreateAtRoot(a.role())) {
            throw denied(a, "create", null);
        }
        limiter.enforce("document-create-user", a.userId().toString());

        DocumentVisibility visibility = req.visibility() != null ? req.visibility()
                : parent != null ? parent.getVisibility() : DocumentVisibility.WORKSPACE;
        if (from != null && from.getVisibility() == DocumentVisibility.PRIVATE) {
            // A copy of a private page stays private; its owner can share it afterwards.
            if (req.visibility() == DocumentVisibility.WORKSPACE) throw DocumentErrors.privateSource();
            visibility = DocumentVisibility.PRIVATE;
        }
        // A duplicate goes right after the page it copies when they share a parent.
        UUID after = source != null && source.type() == ContentSourceType.DUPLICATE && !asTemplate && from != null
                && Objects.equals(from.getParentId(), req.parentId()) ? from.getId() : null;
        String position = positionFor(workspaceId, req.parentId(), id, after, null);
        Instant now = clock.instant();
        Document d;
        try {
            d = Document.create(id, workspaceId, req.parentId(), a.userId(), titleFor(req, source, from), visibility,
                    asTemplate, position, now);
            if (source != null) d.startFrom(source.type(), source.sourceId(), source.key());
        } catch (IllegalArgumentException e) {
            throw new ApiException(org.springframework.http.HttpStatus.BAD_REQUEST, "INVALID_DOCUMENT", e.getMessage());
        }
        em.persist(d);
        try {
            em.flush();
        } catch (jakarta.persistence.PersistenceException | DataIntegrityViolationException e) {
            throw DocumentErrors.idConflict(); // the id was taken in another workspace concurrently
        }
        int copiedFiles = source != null && source.inTransaction() != null ? source.inTransaction().applyAsInt(d) : 0;
        Map<String, Object> meta = new HashMap<>();
        meta.put("visibility", visibility.name());
        if (req.parentId() != null) meta.put("parentId", req.parentId().toString());
        if (source != null) {
            meta.put("source", source.type().name());
            if (source.sourceId() != null) meta.put("sourceId", source.sourceId().toString());
            if (source.key() != null) meta.put("templateKey", source.key());
            if (asTemplate) meta.put("template", true);
            meta.put("filesCopied", copiedFiles);
        }
        audit.record(AuditEvent.inWorkspace("document.created", workspaceId, a.userId(), ctx.ipHash())
                .on("DOCUMENT", id).with(meta));
        return new Created(detail(a, d), true);
    }

    /** The title asked for, or: "Copy of …" for a duplicate, the template's own title otherwise. */
    private static String titleFor(CreateDocumentRequest req, Source source, Document from) {
        if (req.title() != null || source == null) return req.title();
        String base = switch (source.type()) {
            case BUILT_IN_TEMPLATE -> BuiltInTemplate.byKey(source.key()).map(t -> t.title).orElse("");
            case TEMPLATE -> from.getTitle();
            case DUPLICATE -> source.asTemplate() ? from.getTitle() : "Copy of " + from.getTitle().strip();
        };
        String t = base.strip();
        return t.length() > Document.TITLE_MAX ? t.substring(0, Document.TITLE_MAX).strip() : t;
    }

    private Created repeatedCreate(AccessContext a, Document d) {
        if (!d.getWorkspaceId().equals(a.workspaceId()) || !d.getCreatedBy().equals(a.userId())) {
            throw DocumentErrors.idConflict();
        }
        if (d.isInTrash()) throw DocumentErrors.inTrash();
        if (!accessTo(a, d).canRead()) throw DocumentErrors.idConflict(); // e.g. handed to someone else since
        return new Created(detail(a, d), false);
    }

    // ------------------------------------------------------------------------------- read

    /** Whether any document (any workspace, live or not) has this id: for idempotent retries. */
    @Transactional(readOnly = true)
    public boolean exists(UUID documentId) {
        return documents.existsById(documentId);
    }

    @Transactional(readOnly = true)
    public DocumentDetail get(UUID workspaceId, UUID documentId) {
        AccessContext a = access.require(workspaceId, WorkspacePermission.VIEW);
        Document d = readable(a, documentId);
        return detail(a, d);
    }

    @Transactional(readOnly = true)
    public DocumentPage children(UUID workspaceId, UUID parentId, String cursor, Integer limit) {
        AccessContext a = access.require(workspaceId, WorkspacePermission.VIEW);
        if (parentId != null) readable(a, parentId); // children of a page you can't read: 404, no hints
        int size = limit == null ? DEFAULT_PAGE : Math.max(1, Math.min(MAX_PAGE, limit));
        MapSqlParameterSource p = new MapSqlParameterSource().addValue("ws", workspaceId).addValue("me", a.userId())
                .addValue("parent", parentId).addValue("limit", size + 1);
        StringBuilder q = new StringBuilder("select d.id, d.parent_id, d.title, d.icon_emoji, d.visibility, d.position,"
                + " d.owner_id, d.updated_at, d.version, " + GRANT + ", " + HAS_CHILDREN
                + " from documents d where d.workspace_id = :ws and d.deleted_at is null and " + VISIBLE);
        q.append(parentId == null ? " and d.parent_id is null and not d.is_template" : " and d.parent_id = :parent");
        if (cursor != null) {
            String[] c = decodeCursor(cursor);
            if (!Positions.isValid(c[0])) throw DocumentErrors.invalidCursor();
            p.addValue("cpos", c[0]).addValue("cid", parseUuid(c[1]));
            q.append(" and (d.position > :cpos or (d.position = :cpos and d.id > :cid))");
        }
        q.append(" order by d.position, d.id limit :limit");
        List<Row> rows = sql.query(q.toString(), p, Row::map);
        boolean more = rows.size() > size;
        if (more) rows = rows.subList(0, size);
        List<DocumentSummary> items = new ArrayList<>();
        for (Row r : rows) {
            DocumentAccess acc = DocumentAccessPolicy.access(a.role(), a.userId(), r.facts(), r.grant());
            if (!acc.canRead()) continue; // backstop: SQL and policy must agree
            items.add(new DocumentSummary(r.id(), r.parentId(), r.title(), r.iconEmoji(), r.visibility(), acc,
                    r.hasChildren(), r.ownerId(), r.updatedAt(), r.version()));
        }
        String next = more ? encodeCursor(rows.get(rows.size() - 1).position(), rows.get(rows.size() - 1).id().toString())
                : null;
        return new DocumentPage(items, next);
    }

    // ------------------------------------------------------------------------------- templates (M8)

    /** Most workspace templates listed (they are few; a workspace with more sees the newest). */
    public static final int TEMPLATE_LIMIT = 200;

    /**
     * Built-in templates, and the workspace templates the caller can read: WORKSPACE ones, their own
     * PRIVATE ones, and those shared with them. Admins don't see others' private templates.
     */
    @Transactional(readOnly = true)
    public TemplateList templates(UUID workspaceId) {
        AccessContext a = access.require(workspaceId, WorkspacePermission.VIEW);
        MapSqlParameterSource p = new MapSqlParameterSource().addValue("ws", workspaceId).addValue("me", a.userId())
                .addValue("limit", TEMPLATE_LIMIT);
        List<TemplateSummary> items = new ArrayList<>();
        sql.query("select d.id, d.title, d.icon_emoji, d.visibility, d.owner_id, d.updated_at, d.version, " + GRANT
                + " from documents d where d.workspace_id = :ws and d.is_template and d.deleted_at is null and "
                + VISIBLE + " order by d.updated_at desc, d.id limit :limit", p, rs -> {
                    UUID owner = rs.getObject("owner_id", UUID.class);
                    DocumentVisibility vis = DocumentVisibility.valueOf(rs.getString("visibility"));
                    DocumentAccess acc = DocumentAccessPolicy.access(a.role(), a.userId(),
                            new DocumentFacts(owner, vis, false), grantFrom(rs));
                    if (!acc.canRead()) return; // backstop: SQL and policy must agree
                    items.add(new TemplateSummary(rs.getObject("id", UUID.class), rs.getString("title"),
                            rs.getString("icon_emoji"), vis, acc, owner, rs.getTimestamp("updated_at").toInstant(),
                            rs.getLong("version")));
                });
        List<BuiltInTemplateSummary> builtIn = Arrays.stream(BuiltInTemplate.values())
                .map(t -> new BuiltInTemplateSummary(t.key, t.title, t.description)).toList();
        return new TemplateList(builtIn, items);
    }

    // ------------------------------------------------------------------------------- update

    @Transactional
    public DocumentDetail update(UUID workspaceId, UUID documentId, UpdateDocumentRequest req, RequestContext ctx) {
        AccessContext a = access.require(workspaceId, WorkspacePermission.VIEW);
        Document d = readable(a, documentId);
        if (!accessTo(a, d).canEdit()) throw denied(a, "update", documentId);
        if (d.getVersion() != req.version()) throw DocumentErrors.versionConflict();
        List<String> fields = new ArrayList<>();
        Instant now = clock.instant();
        try {
            if (req.title() != null && !Document.normalizeTitle(req.title()).equals(d.getTitle())) {
                d.rename(req.title(), a.userId(), now);
                fields.add("title");
            }
            if (req.iconEmoji() != null) {
                String icon = req.iconEmoji().isBlank() ? null : req.iconEmoji().strip();
                if (!Objects.equals(icon, d.getIconEmoji())) {
                    d.changeIcon(icon, a.userId(), now);
                    fields.add("iconEmoji");
                }
            }
        } catch (IllegalArgumentException e) {
            throw new ApiException(org.springframework.http.HttpStatus.BAD_REQUEST, "INVALID_DOCUMENT", e.getMessage());
        }
        if (fields.isEmpty()) return detail(a, d);
        flushOrConflict();
        // Field names only: titles stay out of the audit log.
        audit.record(AuditEvent.inWorkspace("document.updated", workspaceId, a.userId(), ctx.ipHash())
                .on("DOCUMENT", documentId).with(Map.of("fields", fields)));
        return detail(a, d);
    }

    // ------------------------------------------------------------------------------- move

    @Transactional
    public DocumentDetail move(UUID workspaceId, UUID documentId, MoveDocumentRequest req, RequestContext ctx) {
        AccessContext a = access.require(workspaceId, WorkspacePermission.VIEW);
        lockTree(workspaceId);
        Document d = readable(a, documentId);
        if (!accessTo(a, d).canEdit()) throw denied(a, "move", documentId);
        if (d.getVersion() != req.version()) throw DocumentErrors.versionConflict();
        UUID from = d.getParentId();
        UUID to = req.parentId();
        if (d.isTemplate() && to != null) throw DocumentErrors.templateNotInTree();

        // EDIT on the page it leaves and on the page it joins (the top level: creation rights).
        requireEditOnContainer(a, from, documentId, "move");
        if (!Objects.equals(from, to)) requireEditOnContainer(a, to, documentId, "move");

        List<UUID> ancestors = to == null ? List.of() : documents.ancestorIds(workspaceId, to, DocumentTree.MAX_DEPTH);
        int height = documents.subtreeHeight(workspaceId, documentId, DocumentTree.MAX_DEPTH);
        Optional<DocumentTree.MoveRefusal> refusal = DocumentTree.moveRefusal(documentId, to, ancestors, height);
        if (refusal.isPresent()) {
            throw refusal.get() == DocumentTree.MoveRefusal.CYCLE ? DocumentErrors.cycle() : DocumentErrors.depthLimit();
        }
        String position = positionFor(workspaceId, to, documentId, req.afterId(), req.beforeId());
        if (!em.contains(d)) d = documents.findInWorkspace(workspaceId, documentId).orElseThrow(); // after a rebalance
        d.moveTo(to, position, a.userId(), clock.instant());
        flushOrConflict();
        if (!Objects.equals(from, to)) {
            Map<String, Object> meta = new HashMap<>();
            meta.put("fromParentId", from == null ? null : from.toString());
            meta.put("toParentId", to == null ? null : to.toString());
            audit.record(AuditEvent.inWorkspace("document.moved", workspaceId, a.userId(), ctx.ipHash())
                    .on("DOCUMENT", documentId).with(meta));
        }
        return detail(a, d);
    }

    private void requireEditOnContainer(AccessContext a, UUID parentId, UUID documentId, String action) {
        if (parentId == null) {
            if (!DocumentAccessPolicy.canCreateAtRoot(a.role())) throw denied(a, action, documentId);
            return;
        }
        Document parent = documents.findInWorkspace(a.workspaceId(), parentId).orElseThrow(DocumentErrors::parentNotFound);
        DocumentAccess acc = accessTo(a, parent);
        if (!acc.canRead()) throw DocumentErrors.parentNotFound();
        if (!acc.canEdit()) throw denied(a, action, documentId);
        if (parent.isTemplate()) throw DocumentErrors.templateNotInTree();
    }

    // ------------------------------------------------------------------------------- trash

    /** Moves a page and every page below it to the trash, as one batch. */
    @Transactional
    public void trash(UUID workspaceId, UUID documentId, RequestContext ctx) {
        AccessContext a = access.require(workspaceId, WorkspacePermission.VIEW);
        lockTree(workspaceId);
        Document d = documents.findInWorkspace(workspaceId, documentId).orElseThrow(DocumentErrors::notFound);
        boolean canDelete = DocumentAccessPolicy.canDelete(a.role(), a.userId(), d.facts(), grantOf(a, d));
        if (d.isInTrash()) throw canDelete ? DocumentErrors.inTrash() : DocumentErrors.notFound();
        if (!canDelete) {
            if (!accessTo(a, d).canRead()) throw DocumentErrors.notFound();
            throw denied(a, "trash", documentId);
        }
        Instant now = clock.instant();
        List<UUID> ids = new ArrayList<>(liveDescendants(workspaceId, documentId));
        ids.add(0, documentId);
        em.flush();
        em.detach(d);
        int n = sql.update("update documents set deleted_at = :now, deleted_by = :me, purge_after = :purge,"
                + " trash_root_id = :root, updated_at = :now, version = version + 1"
                + " where workspace_id = :ws and id in (:ids) and deleted_at is null",
                new MapSqlParameterSource().addValue("now", Timestamp.from(now)).addValue("me", a.userId())
                        .addValue("purge", Timestamp.from(now.plus(trashRetention))).addValue("root", documentId)
                        .addValue("ws", workspaceId).addValue("ids", ids));
        revocations.documents(workspaceId, ids);
        audit.record(AuditEvent.inWorkspace("document.trashed", workspaceId, a.userId(), ctx.ipHash())
                .on("DOCUMENT", documentId).with(Map.of("count", n)));
    }

    /**
     * Brings a page back with every page that was trashed together with it and is still below it.
     * If its old parent is gone (still in the trash, or deeper than the depth limit allows now), it
     * comes back at the top level.
     */
    @Transactional
    public void restore(UUID workspaceId, UUID documentId, RequestContext ctx) {
        AccessContext a = access.require(workspaceId, WorkspacePermission.VIEW);
        lockTree(workspaceId);
        Document d = trashedDeletable(a, documentId);
        List<UUID> ids = new ArrayList<>(sql.queryForList("""
                with recursive sub (id, depth) as (
                    select d.id, 0 from documents d where d.workspace_id = :ws and d.id = :id
                    union all
                    select c.id, s.depth + 1 from sub s join documents c
                        on c.workspace_id = :ws and c.parent_id = s.id and c.trash_root_id = :root
                     where s.depth < :max
                )
                select id from sub where depth > 0""", new MapSqlParameterSource().addValue("ws", workspaceId)
                .addValue("id", documentId).addValue("root", d.getTrashRootId()).addValue("max", DocumentTree.MAX_DEPTH),
                UUID.class));
        ids.add(0, documentId);

        UUID parentId = d.getParentId();
        boolean toTopLevel = false;
        if (parentId != null) {
            Document parent = documents.findInWorkspace(workspaceId, parentId).orElse(null);
            int height = documents.subtreeHeight(workspaceId, documentId, DocumentTree.MAX_DEPTH);
            toTopLevel = parent == null || parent.isInTrash() || DocumentTree.moveRefusal(documentId, parentId,
                    documents.ancestorIds(workspaceId, parentId, DocumentTree.MAX_DEPTH), height).isPresent();
        }
        Instant now = clock.instant();
        String position = toTopLevel ? positionFor(workspaceId, null, documentId, null, null) : d.getPosition();
        em.flush();
        em.detach(d);
        MapSqlParameterSource p = new MapSqlParameterSource().addValue("now", Timestamp.from(now))
                .addValue("ws", workspaceId).addValue("ids", ids).addValue("id", documentId)
                .addValue("position", position);
        int n = sql.update("update documents set deleted_at = null, deleted_by = null, purge_after = null,"
                + " trash_root_id = null, updated_at = :now, version = version + 1"
                + " where workspace_id = :ws and id in (:ids) and deleted_at is not null", p);
        if (toTopLevel) {
            sql.update("update documents set parent_id = null, position = :position where workspace_id = :ws and id = :id", p);
        }
        audit.record(AuditEvent.inWorkspace("document.restored", workspaceId, a.userId(), ctx.ipHash())
                .on("DOCUMENT", documentId).with(Map.of("count", n, "toTopLevel", toTopLevel)));
    }

    /** Deletes a trashed page and everything below it for good, Yjs state included (FK cascade). */
    @Transactional
    public void purge(UUID workspaceId, UUID documentId, RequestContext ctx) {
        AccessContext a = access.require(workspaceId, WorkspacePermission.VIEW);
        lockTree(workspaceId);
        Document d = trashedDeletable(a, documentId);
        List<UUID> ids = new ArrayList<>(allDescendants(workspaceId, documentId));
        ids.add(0, documentId);
        em.flush();
        em.detach(d);
        int n = sql.update("delete from documents where workspace_id = :ws and id in (:ids) and deleted_at is not null",
                new MapSqlParameterSource().addValue("ws", workspaceId).addValue("ids", ids));
        if (n != ids.size()) throw DocumentErrors.inTrash(); // a live page below it: never expected, roll back
        revocations.documents(workspaceId, ids);
        audit.record(AuditEvent.inWorkspace("document.purged", workspaceId, a.userId(), ctx.ipHash())
                .on("DOCUMENT", documentId).with(Map.of("count", n)));
    }

    /**
     * The trash, newest first: documents you may restore or delete. A page trashed together with a
     * parent you may also delete is shown once, as that parent; a private page of yours inside
     * someone else's trashed page is shown on its own, so you can get it back.
     */
    @Transactional(readOnly = true)
    public TrashPage trashList(UUID workspaceId, String cursor, Integer limit) {
        AccessContext a = access.require(workspaceId, WorkspacePermission.VIEW);
        int size = limit == null ? DEFAULT_PAGE : Math.max(1, Math.min(MAX_PAGE, limit));
        // DocumentAccessPolicy.canDelete, as SQL: workspace OWNER/ADMIN, or the owner when an EDITOR.
        boolean admin = a.role() == com.syncspace.workspace.domain.WorkspaceRole.OWNER
                || a.role() == com.syncspace.workspace.domain.WorkspaceRole.ADMIN;
        boolean editor = a.role() == com.syncspace.workspace.domain.WorkspaceRole.EDITOR;
        if (!admin && !editor) return new TrashPage(List.of(), null);
        String deletable = admin ? "true" : "%s.owner_id = :me";
        MapSqlParameterSource p = new MapSqlParameterSource().addValue("ws", workspaceId).addValue("me", a.userId())
                .addValue("limit", size + 1);
        StringBuilder q = new StringBuilder("select d.id, d.title, d.icon_emoji, d.visibility, d.owner_id, d.deleted_by,"
                + " d.deleted_at, d.purge_after from documents d where d.workspace_id = :ws and d.deleted_at is not null"
                + " and " + deletable.formatted("d")
                + " and not exists (select 1 from documents p where p.id = d.parent_id and p.deleted_at is not null"
                + " and p.trash_root_id = d.trash_root_id and " + deletable.formatted("p") + ")");
        if (cursor != null) {
            String[] c = decodeCursor(cursor);
            try {
                p.addValue("cat", Timestamp.from(Instant.parse(c[0])));
            } catch (RuntimeException e) {
                throw DocumentErrors.invalidCursor();
            }
            p.addValue("cid", parseUuid(c[1]));
            q.append(" and (d.deleted_at < :cat or (d.deleted_at = :cat and d.id < :cid))");
        }
        q.append(" order by d.deleted_at desc, d.id desc limit :limit");
        List<TrashItem> rows = sql.query(q.toString(), p, (rs, i) -> new TrashItem(rs.getObject("id", UUID.class),
                rs.getString("title"), rs.getString("icon_emoji"), DocumentVisibility.valueOf(rs.getString("visibility")),
                rs.getObject("owner_id", UUID.class), rs.getObject("deleted_by", UUID.class),
                rs.getTimestamp("deleted_at").toInstant(), rs.getTimestamp("purge_after").toInstant()));
        boolean more = rows.size() > size;
        if (more) rows = rows.subList(0, size);
        String next = more ? encodeCursor(rows.get(rows.size() - 1).deletedAt().toString(),
                rows.get(rows.size() - 1).id().toString()) : null;
        return new TrashPage(rows, next);
    }

    // ------------------------------------------------------------------------------- recent

    /** Records that the caller opened a document (for the recent list). */
    @Transactional
    public void recordVisit(UUID workspaceId, UUID documentId) {
        AccessContext a = access.require(workspaceId, WorkspacePermission.VIEW);
        readable(a, documentId);
        MapSqlParameterSource p = new MapSqlParameterSource().addValue("ws", workspaceId).addValue("me", a.userId())
                .addValue("doc", documentId).addValue("now", Timestamp.from(clock.instant()))
                .addValue("keep", RECENT_LIMIT);
        sql.update("insert into document_visits (user_id, document_id, workspace_id, visited_at)"
                + " values (:me, :doc, :ws, :now) on conflict (user_id, document_id) do update set visited_at = :now", p);
        sql.update("delete from document_visits v where v.user_id = :me and v.workspace_id = :ws and v.document_id not in"
                + " (select k.document_id from document_visits k where k.user_id = :me and k.workspace_id = :ws"
                + " order by k.visited_at desc limit :keep)", p);
    }

    /** Documents the caller opened lately and can still read, most recent first. */
    @Transactional(readOnly = true)
    public RecentList recent(UUID workspaceId) {
        AccessContext a = access.require(workspaceId, WorkspacePermission.VIEW);
        MapSqlParameterSource p = new MapSqlParameterSource().addValue("ws", workspaceId).addValue("me", a.userId())
                .addValue("limit", RECENT_LIMIT);
        List<RecentItem> items = new ArrayList<>();
        sql.query("select d.id, d.title, d.icon_emoji, d.visibility, d.owner_id, d.updated_at, v.visited_at, " + GRANT
                + " from document_visits v join documents d on d.workspace_id = v.workspace_id and d.id = v.document_id"
                + " where v.user_id = :me and v.workspace_id = :ws and d.deleted_at is null and " + VISIBLE
                + " order by v.visited_at desc limit :limit", p, rs -> {
                    DocumentFacts f = new DocumentFacts(rs.getObject("owner_id", UUID.class),
                            DocumentVisibility.valueOf(rs.getString("visibility")), false);
                    DocumentAccess acc = DocumentAccessPolicy.access(a.role(), a.userId(), f, grantFrom(rs));
                    if (!acc.canRead()) return;
                    items.add(new RecentItem(rs.getObject("id", UUID.class), rs.getString("title"),
                            rs.getString("icon_emoji"), f.visibility(), acc, rs.getTimestamp("visited_at").toInstant(),
                            rs.getTimestamp("updated_at").toInstant()));
                });
        return new RecentList(items);
    }

    // ------------------------------------------------------------------------------- helpers

    /** Serialises structural changes within one workspace until the transaction ends. */
    private void lockTree(UUID workspaceId) {
        int key = (int) (workspaceId.getMostSignificantBits() ^ workspaceId.getLeastSignificantBits()
                ^ (workspaceId.getLeastSignificantBits() >>> 32));
        sql.query("select pg_advisory_xact_lock(:cls, :key)",
                new MapSqlParameterSource().addValue("cls", TREE_LOCK_CLASS).addValue("key", key), rs -> {});
    }

    private DocumentAccess grantOf(AccessContext a, Document d) {
        return grants.findAccess(d.getId(), a.userId()).orElse(null);
    }

    private DocumentAccess accessTo(AccessContext a, Document d) {
        return DocumentAccessPolicy.access(a.role(), a.userId(), d.facts(), grantOf(a, d));
    }

    /** A live document the caller can read; otherwise 404 (or 409 for their own trashed one). */
    private Document readable(AccessContext a, UUID documentId) {
        Document d = documents.findInWorkspace(a.workspaceId(), documentId).orElseThrow(DocumentErrors::notFound);
        if (d.isInTrash()) {
            boolean canDelete = DocumentAccessPolicy.canDelete(a.role(), a.userId(), d.facts(), grantOf(a, d));
            throw canDelete ? DocumentErrors.inTrash() : DocumentErrors.notFound();
        }
        if (!accessTo(a, d).canRead()) throw DocumentErrors.notFound();
        return d;
    }

    /** A trashed document the caller may restore or delete; 404 otherwise (409 if it's live and readable). */
    private Document trashedDeletable(AccessContext a, UUID documentId) {
        Document d = documents.findInWorkspace(a.workspaceId(), documentId).orElseThrow(DocumentErrors::notFound);
        if (!d.isInTrash()) {
            if (accessTo(a, d).canRead()) throw DocumentErrors.notInTrash();
            throw DocumentErrors.notFound();
        }
        if (!DocumentAccessPolicy.canDelete(a.role(), a.userId(), d.facts(), grantOf(a, d))) {
            throw DocumentErrors.notFound();
        }
        return d;
    }

    private ApiException denied(AccessContext a, String action, UUID documentId) {
        Map<String, Object> meta = new LinkedHashMap<>();
        meta.put("action", action);
        if (documentId != null) meta.put("documentId", documentId.toString());
        denials.record("document.action_denied", a, meta);
        return DocumentErrors.forbidden();
    }

    private void flushOrConflict() {
        try {
            em.flush();
        } catch (jakarta.persistence.OptimisticLockException | ObjectOptimisticLockingFailureException e) {
            throw DocumentErrors.versionConflict();
        }
    }

    private List<UUID> liveDescendants(UUID workspaceId, UUID documentId) {
        return descendants(workspaceId, documentId, " and c.deleted_at is null");
    }

    private List<UUID> allDescendants(UUID workspaceId, UUID documentId) {
        return descendants(workspaceId, documentId, "");
    }

    private List<UUID> descendants(UUID workspaceId, UUID documentId, String filter) {
        return sql.queryForList("""
                with recursive sub (id, depth) as (
                    select d.id, 0 from documents d where d.workspace_id = :ws and d.id = :id
                    union all
                    select c.id, s.depth + 1 from sub s join documents c on c.workspace_id = :ws and c.parent_id = s.id%s
                     where s.depth < :max
                )
                select id from sub where depth > 0""".formatted(filter),
                new MapSqlParameterSource().addValue("ws", workspaceId).addValue("id", documentId)
                        .addValue("max", DocumentTree.MAX_DEPTH), UUID.class);
    }

    /**
     * A position among the live children of {@code parentId} (excluding {@code self}): right after
     * {@code afterId}, right before {@code beforeId}, or at the end. Rebalances the siblings once if
     * the keys between two neighbours have grown too long.
     */
    private String positionFor(UUID workspaceId, UUID parentId, UUID self, UUID afterId, UUID beforeId) {
        if (self.equals(afterId) || self.equals(beforeId)) throw DocumentErrors.siblingNotFound();
        try {
            return computePosition(workspaceId, parentId, self, afterId, beforeId);
        } catch (IllegalStateException tooLong) {
            rebalance(workspaceId, parentId, self);
            return computePosition(workspaceId, parentId, self, afterId, beforeId);
        }
    }

    private String computePosition(UUID workspaceId, UUID parentId, UUID self, UUID afterId, UUID beforeId) {
        String after = afterId == null ? null : siblingPosition(workspaceId, parentId, afterId);
        String before = beforeId == null ? null : siblingPosition(workspaceId, parentId, beforeId);
        if (afterId != null && beforeId == null) before = neighbour(workspaceId, parentId, self, after, true);
        else if (afterId == null && beforeId != null) after = neighbour(workspaceId, parentId, self, before, false);
        else if (afterId == null) after = neighbour(workspaceId, parentId, self, null, false); // the end
        if (after != null && before != null && after.compareTo(before) >= 0) throw DocumentErrors.siblingNotFound();
        return Positions.between(after, before);
    }

    private String siblingPosition(UUID workspaceId, UUID parentId, UUID siblingId) {
        List<String> found = sql.queryForList("select position from documents where workspace_id = :ws and id = :id"
                + " and deleted_at is null and " + (parentId == null ? "parent_id is null and not is_template" : "parent_id = :parent"),
                new MapSqlParameterSource().addValue("ws", workspaceId).addValue("id", siblingId)
                        .addValue("parent", parentId), String.class);
        if (found.isEmpty()) throw DocumentErrors.siblingNotFound();
        return found.get(0);
    }

    /** The next key after (or the previous before) {@code from} among the siblings; null at the edge. */
    private String neighbour(UUID workspaceId, UUID parentId, UUID self, String from, boolean next) {
        String parentClause = parentId == null ? "parent_id is null and not is_template" : "parent_id = :parent";
        String q = next
                ? "select min(position) from documents where workspace_id = :ws and " + parentClause
                        + " and deleted_at is null and id <> :self and position > :from"
                : "select max(position) from documents where workspace_id = :ws and " + parentClause
                        + " and deleted_at is null and id <> :self" + (from == null ? "" : " and position < :from");
        return sql.queryForObject(q, new MapSqlParameterSource().addValue("ws", workspaceId).addValue("parent", parentId)
                .addValue("self", self).addValue("from", from), String.class);
    }

    /** Re-spaces the live siblings' keys (in their current order); one statement per sibling, under the tree lock. */
    private void rebalance(UUID workspaceId, UUID parentId, UUID self) {
        String parentClause = parentId == null ? "parent_id is null and not is_template" : "parent_id = :parent";
        MapSqlParameterSource p = new MapSqlParameterSource().addValue("ws", workspaceId).addValue("parent", parentId)
                .addValue("self", self);
        List<UUID> ordered = sql.queryForList("select id from documents where workspace_id = :ws and " + parentClause
                + " and deleted_at is null and id <> :self order by position, id", p, UUID.class);
        em.flush();
        String key = null;
        for (UUID id : ordered) {
            key = key == null ? Positions.first() : Positions.between(key, null);
            sql.update("update documents set position = :pos where id = :id",
                    new MapSqlParameterSource().addValue("pos", key).addValue("id", id));
        }
        em.clear();
    }

    private DocumentDetail detail(AccessContext a, Document d) {
        DocumentAccess acc = accessTo(a, d);
        List<UUID> ancestors = d.getParentId() == null ? List.of()
                : documents.ancestorIds(a.workspaceId(), d.getId(), DocumentTree.MAX_DEPTH);
        List<PathItem> path = new ArrayList<>();
        for (int i = ancestors.size() - 1; i >= 0; i--) { // top level first
            Document anc = documents.findInWorkspace(a.workspaceId(), ancestors.get(i)).orElse(null);
            if (anc != null && !anc.isInTrash() && accessTo(a, anc).canRead()) {
                path.add(new PathItem(anc.getId(), anc.getTitle(), anc.getIconEmoji()));
            }
        }
        Boolean hasChildren = sql.queryForObject("select " + HAS_CHILDREN + " from documents d where d.id = :id",
                new MapSqlParameterSource().addValue("id", d.getId()).addValue("me", a.userId()), Boolean.class);
        boolean canTrash = DocumentAccessPolicy.canDelete(a.role(), a.userId(), d.facts(), grantOf(a, d));
        return new DocumentDetail(d.getId(), d.getWorkspaceId(), d.getParentId(), d.getTitle(), d.getIconEmoji(),
                d.getVisibility(), d.isTemplate(), acc, canTrash, Boolean.TRUE.equals(hasChildren), path, d.getOwnerId(),
                d.getCreatedBy(), d.getLastEditorId(), d.getCreatedAt(), d.getUpdatedAt(), d.getVersion());
    }

    private static DocumentAccess grantFrom(ResultSet rs) throws SQLException {
        String g = rs.getString("grant_access");
        return g == null ? null : DocumentAccess.valueOf(g);
    }

    private static String encodeCursor(String a, String b) {
        return Base64.getUrlEncoder().withoutPadding().encodeToString((a + "|" + b).getBytes(StandardCharsets.UTF_8));
    }

    private static String[] decodeCursor(String cursor) {
        try {
            String[] parts = new String(Base64.getUrlDecoder().decode(cursor), StandardCharsets.UTF_8).split("\\|", -1);
            if (parts.length != 2) throw DocumentErrors.invalidCursor();
            return parts;
        } catch (IllegalArgumentException e) {
            throw DocumentErrors.invalidCursor();
        }
    }

    private static UUID parseUuid(String s) {
        try {
            return UUID.fromString(s);
        } catch (IllegalArgumentException e) {
            throw DocumentErrors.invalidCursor();
        }
    }

    /** One row of a children list. */
    private record Row(UUID id, UUID parentId, String title, String iconEmoji, DocumentVisibility visibility,
            String position, UUID ownerId, Instant updatedAt, long version, DocumentAccess grant, boolean hasChildren) {

        static Row map(ResultSet rs, int i) throws SQLException {
            return new Row(rs.getObject("id", UUID.class), rs.getObject("parent_id", UUID.class), rs.getString("title"),
                    rs.getString("icon_emoji"), DocumentVisibility.valueOf(rs.getString("visibility")),
                    rs.getString("position"), rs.getObject("owner_id", UUID.class),
                    rs.getTimestamp("updated_at").toInstant(), rs.getLong("version"), grantFrom(rs),
                    rs.getBoolean("has_children"));
        }

        DocumentFacts facts() {
            return new DocumentFacts(ownerId, visibility, false);
        }
    }
}
