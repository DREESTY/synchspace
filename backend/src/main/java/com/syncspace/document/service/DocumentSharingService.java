package com.syncspace.document.service;

import com.syncspace.activity.AuditService;
import com.syncspace.activity.AuditService.AuditEvent;
import com.syncspace.auth.service.RequestContext;
import com.syncspace.common.error.ApiException;
import com.syncspace.common.revocation.RevocationPublisher;
import com.syncspace.common.security.RateLimiter;
import com.syncspace.document.access.DocumentAccessPolicy;
import com.syncspace.document.access.DocumentErrors;
import com.syncspace.document.api.SharingDtos.AccessView;
import com.syncspace.document.api.SharingDtos.GrantView;
import com.syncspace.document.api.SharingDtos.DocumentPersonRef;
import com.syncspace.document.api.SharingDtos.PrivateDocumentItem;
import com.syncspace.document.api.SharingDtos.PrivateDocumentPage;
import com.syncspace.document.api.SharingDtos.TransferRequest;
import com.syncspace.document.api.SharingDtos.TransferResult;
import com.syncspace.document.api.SharingDtos.VisibilityRequest;
import com.syncspace.document.domain.Document;
import com.syncspace.document.domain.DocumentAccess;
import com.syncspace.document.domain.DocumentPermission;
import com.syncspace.document.domain.DocumentVisibility;
import com.syncspace.document.repository.DocumentPermissionRepository;
import com.syncspace.document.repository.DocumentRepository;
import com.syncspace.user.service.UserDirectory;
import com.syncspace.user.service.UserDirectory.Person;
import com.syncspace.workspace.access.DeniedActionRecorder;
import com.syncspace.workspace.access.WorkspaceAccess;
import com.syncspace.workspace.access.WorkspaceAccess.AccessContext;
import com.syncspace.workspace.access.WorkspacePermission;
import com.syncspace.workspace.domain.WorkspaceRole;
import java.nio.charset.StandardCharsets;
import java.sql.Timestamp;
import java.time.Clock;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * Who can reach a page: member grants (VIEW / COMMENT / EDIT), visibility, ownership, and the
 * admin list of private pages (decision C).
 *
 * <p>Every change re-checks membership ({@link WorkspaceAccess}) and the document policy inside
 * its transaction, holding the document's row lock, so concurrent changes to one page's sharing run
 * one at a time. Grants exist only for current members of the page's workspace: the service checks
 * it, and the database enforces it (FK to the membership, ON DELETE CASCADE), so a grant can never
 * outlive a membership, even one removed while the grant was being written. Every change that can
 * shrink someone's access publishes a revocation event after commit.
 */
@Service
public class DocumentSharingService {

    /** Individual grants per page; beyond that, the page should be shared with the workspace. */
    public static final int MAX_GRANTS = 200;
    private static final int MAX_PAGE = 100;

    private final WorkspaceAccess access;
    private final DocumentRepository documents;
    private final DocumentPermissionRepository grants;
    private final JdbcTemplate jdbc;
    private final UserDirectory users;
    private final AuditService audit;
    private final DeniedActionRecorder denials;
    private final RateLimiter limiter;
    private final RevocationPublisher revocations;
    private final Clock clock;

    public DocumentSharingService(WorkspaceAccess access, DocumentRepository documents,
            DocumentPermissionRepository grants, JdbcTemplate jdbc, UserDirectory users, AuditService audit,
            DeniedActionRecorder denials, RateLimiter limiter, RevocationPublisher revocations, Clock clock) {
        this.access = access;
        this.documents = documents;
        this.grants = grants;
        this.jdbc = jdbc;
        this.users = users;
        this.audit = audit;
        this.denials = denials;
        this.limiter = limiter;
        this.revocations = revocations;
        this.clock = clock;
    }

    // ------------------------------------------------------------------------------- read

    /** Visibility, owner and your access for anyone who can read the page; the grant list only for those who share it. */
    @Transactional(readOnly = true)
    public AccessView view(UUID workspaceId, UUID documentId) {
        AccessContext a = access.require(workspaceId, WorkspacePermission.VIEW);
        Document d = documents.findInWorkspace(workspaceId, documentId).orElseThrow(DocumentErrors::notFound);
        requireReadableOrHidden(a, d);
        return accessView(a, d);
    }

    // ------------------------------------------------------------------------------- grants

    /** Gives a member VIEW, COMMENT or EDIT on the page, or changes the level they have. Idempotent. */
    @Transactional
    public AccessView grant(UUID workspaceId, UUID documentId, UUID userId, DocumentAccess level, RequestContext ctx) {
        AccessContext a = access.require(workspaceId, WorkspacePermission.VIEW);
        Document d = lockShareable(a, documentId, "grant");
        if (level == null || !DocumentAccess.GRANTABLE.contains(level)) throw DocumentErrors.invalidGrant();
        if (userId.equals(a.userId())) throw DocumentErrors.cannotGrantSelf();
        if (userId.equals(d.getOwnerId())) throw DocumentErrors.cannotGrantOwner();
        WorkspaceRole granteeRole = roleOf(workspaceId, userId).orElseThrow(DocumentErrors::notAMember);
        if (!DocumentAccessPolicy.isGrantable(level, granteeRole)) throw DocumentErrors.grantExceedsRole();
        limiter.enforce("document-share-user", a.userId().toString());

        Instant now = clock.instant();
        Optional<DocumentPermission> existing = grants.findById(new DocumentPermission.Key(documentId, userId));
        if (existing.isPresent() && existing.get().getAccess() == level) return accessView(a, d); // unchanged
        String action;
        Map<String, Object> meta = new LinkedHashMap<>();
        meta.put("userId", userId.toString());
        meta.put("access", level.name());
        if (existing.isPresent()) {
            meta.put("from", existing.get().getAccess().name());
            existing.get().change(level, a.userId(), now);
            action = "document.access_changed";
        } else {
            Integer count = jdbc.queryForObject("select count(*) from document_permissions where document_id = ?",
                    Integer.class, documentId);
            if (count != null && count >= MAX_GRANTS) throw DocumentErrors.grantLimitReached(MAX_GRANTS);
            grants.save(DocumentPermission.grant(workspaceId, documentId, userId, level, a.userId(), now));
            action = "document.access_granted";
        }
        try {
            grants.flush();
        } catch (DataIntegrityViolationException e) {
            throw DocumentErrors.notAMember(); // the membership went away while we were writing
        }
        audit.record(AuditEvent.inWorkspace(action, workspaceId, a.userId(), ctx.ipHash()).on("DOCUMENT", documentId)
                .with(meta));
        revocations.grant(workspaceId, documentId, userId);
        return accessView(a, d);
    }

    /** Removes a member's grant. Idempotent: revoking a grant that isn't there changes nothing. */
    @Transactional
    public AccessView revoke(UUID workspaceId, UUID documentId, UUID userId, RequestContext ctx) {
        AccessContext a = access.require(workspaceId, WorkspacePermission.VIEW);
        Document d = lockShareable(a, documentId, "revoke");
        Optional<DocumentPermission> existing = grants.findById(new DocumentPermission.Key(documentId, userId));
        if (existing.isPresent()) {
            grants.delete(existing.get());
            grants.flush();
            audit.record(AuditEvent.inWorkspace("document.access_revoked", workspaceId, a.userId(), ctx.ipHash())
                    .on("DOCUMENT", documentId)
                    .with(Map.of("userId", userId.toString(), "from", existing.get().getAccess().name())));
            revocations.grant(workspaceId, documentId, userId);
        }
        return accessView(a, d);
    }

    // ------------------------------------------------------------------------------- visibility

    /**
     * PRIVATE ↔ WORKSPACE. Making a page private keeps only the grants its owner gave: grants last
     * set by someone else (e.g. an admin while the page was shared with the workspace) are removed,
     * so "private" means the owner and the people the owner chose.
     */
    @Transactional
    public AccessView changeVisibility(UUID workspaceId, UUID documentId, VisibilityRequest req, RequestContext ctx) {
        AccessContext a = access.require(workspaceId, WorkspacePermission.VIEW);
        Document d = lockShareable(a, documentId, "change_visibility");
        if (d.getVersion() != req.version()) throw DocumentErrors.versionConflict();
        DocumentVisibility from = d.getVisibility();
        if (from == req.visibility()) return accessView(a, d);
        d.changeVisibility(req.visibility(), a.userId(), clock.instant());
        documents.flush();
        int removed = 0;
        if (req.visibility() == DocumentVisibility.PRIVATE) {
            removed = jdbc.update("delete from document_permissions where document_id = ? and granted_by <> ?",
                    documentId, d.getOwnerId());
        }
        audit.record(AuditEvent.inWorkspace("document.visibility_changed", workspaceId, a.userId(), ctx.ipHash())
                .on("DOCUMENT", documentId).with(Map.of("from", from.name(), "to", req.visibility().name(),
                        "grantsRemoved", removed)));
        revocations.documents(workspaceId, List.of(documentId));
        return accessView(a, d);
    }

    // ------------------------------------------------------------------------------- ownership

    /**
     * Hands the page to another member who can edit. The owner may do it, and so may workspace
     * OWNER/ADMIN for any page, PRIVATE ones included, but never to themselves for someone else's
     * private page (decision C). The answer carries identifiers only.
     */
    @Transactional
    public TransferResult transferOwnership(UUID workspaceId, UUID documentId, TransferRequest req, RequestContext ctx) {
        AccessContext a = access.require(workspaceId, WorkspacePermission.VIEW);
        Document d = documents.lockInWorkspace(workspaceId, documentId).orElseThrow(DocumentErrors::notFound);
        DocumentAccess grant = grantOf(a, d);
        DocumentAccess mine = DocumentAccessPolicy.access(a.role(), a.userId(), d.facts(), grant);
        boolean listed = DocumentAccessPolicy.canListAsPrivateDocument(a.role(), d.facts());
        if (d.isInTrash()) {
            boolean canDelete = DocumentAccessPolicy.canDelete(a.role(), a.userId(), d.facts(), grant);
            throw canDelete ? DocumentErrors.inTrash() : DocumentErrors.notFound();
        }
        if (!mine.canRead() && !listed) throw DocumentErrors.notFound();
        if (d.getVersion() != req.version()) throw DocumentErrors.versionConflict();
        if (req.newOwnerId().equals(d.getOwnerId())) throw DocumentErrors.alreadyOwner();
        if (!DocumentAccessPolicy.mayTransferOwnership(a.role(), a.userId(), d.facts())) {
            throw denied(a, "transfer_owner", documentId);
        }
        WorkspaceRole newRole = roleOf(workspaceId, req.newOwnerId()).orElseThrow(DocumentErrors::notAMember);
        if (newRole == WorkspaceRole.VIEWER) throw DocumentErrors.newOwnerCannotEdit();
        if (!DocumentAccessPolicy.canTransferOwnership(a.role(), a.userId(), d.facts(), newRole, req.newOwnerId())) {
            throw denied(a, "transfer_owner", documentId); // an admin taking someone's private page for themselves
        }
        DocumentAccess keep = req.previousOwnerAccess();
        UUID previousOwner = d.getOwnerId();
        if (keep != null) {
            if (!DocumentAccess.GRANTABLE.contains(keep)) throw DocumentErrors.invalidGrant();
            WorkspaceRole prevRole = roleOf(workspaceId, previousOwner).orElseThrow(DocumentErrors::notAMember);
            if (!DocumentAccessPolicy.isGrantable(keep, prevRole)) throw DocumentErrors.grantExceedsRole();
        }
        Instant now = clock.instant();
        d.transferOwnership(req.newOwnerId(), now);
        documents.flush();
        // The new owner has MANAGE now: a grant of theirs would only be noise in the list.
        jdbc.update("delete from document_permissions where document_id = ? and user_id = ?", documentId,
                req.newOwnerId());
        if (keep != null) {
            jdbc.update("""
                    insert into document_permissions (document_id, workspace_id, user_id, access, granted_by,
                        granted_at, updated_at) values (?, ?, ?, ?, ?, ?, ?)
                    on conflict (document_id, user_id) do update set access = excluded.access,
                        granted_by = excluded.granted_by, updated_at = excluded.updated_at, version = document_permissions.version + 1
                    """, documentId, workspaceId, previousOwner, keep.name(), req.newOwnerId(), Timestamp.from(now),
                    Timestamp.from(now));
        }
        Map<String, Object> meta = new HashMap<>();
        meta.put("from", previousOwner.toString());
        meta.put("to", req.newOwnerId().toString());
        meta.put("visibility", d.getVisibility().name());
        if (keep != null) meta.put("previousOwnerAccess", keep.name());
        audit.record(AuditEvent.inWorkspace("document.owner_transferred", workspaceId, a.userId(), ctx.ipHash())
                .on("DOCUMENT", documentId).with(meta));
        revocations.documents(workspaceId, List.of(documentId));
        return new TransferResult(documentId, req.newOwnerId(), d.getVersion());
    }

    // ------------------------------------------------------------------------------- admin list

    /**
     * Private pages in the workspace, for OWNER/ADMIN to transfer or delete (decision C): title,
     * owner and dates, never content. {@code formerMembersOnly} narrows it to pages whose owner has
     * left or been removed.
     */
    @Transactional(readOnly = true)
    public PrivateDocumentPage privateDocuments(UUID workspaceId, boolean formerMembersOnly, String cursor,
            Integer limit) {
        AccessContext a = access.require(workspaceId, WorkspacePermission.VIEW);
        if (a.role() != WorkspaceRole.OWNER && a.role() != WorkspaceRole.ADMIN) {
            throw denied(a, "list_private", null);
        }
        int size = limit == null ? 50 : Math.max(1, Math.min(MAX_PAGE, limit));
        List<Object> args = new ArrayList<>(List.of(workspaceId));
        StringBuilder q = new StringBuilder("""
                select d.id, d.title, d.icon_emoji, d.owner_id, d.created_at, d.updated_at, d.version,
                       exists (select 1 from workspace_memberships m
                                where m.workspace_id = d.workspace_id and m.user_id = d.owner_id) as owner_is_member
                  from documents d
                 where d.workspace_id = ? and d.visibility = 'PRIVATE' and d.deleted_at is null
                """);
        if (formerMembersOnly) {
            q.append(" and not exists (select 1 from workspace_memberships m"
                    + " where m.workspace_id = d.workspace_id and m.user_id = d.owner_id)");
        }
        if (cursor != null) {
            String[] c = decodeCursor(cursor);
            try {
                args.add(Timestamp.from(Instant.parse(c[0])));
                args.add(Timestamp.from(Instant.parse(c[0])));
                args.add(UUID.fromString(c[1]));
            } catch (RuntimeException e) {
                throw DocumentErrors.invalidCursor();
            }
            q.append(" and (d.updated_at < ? or (d.updated_at = ? and d.id < ?))");
        }
        q.append(" order by d.updated_at desc, d.id desc limit ?");
        args.add(size + 1);
        record Row(UUID id, String title, String icon, UUID ownerId, Instant createdAt, Instant updatedAt, long version,
                boolean ownerIsMember) {}
        List<Row> rows = jdbc.query(q.toString(), (rs, i) -> new Row(rs.getObject("id", UUID.class),
                rs.getString("title"), rs.getString("icon_emoji"), rs.getObject("owner_id", UUID.class),
                rs.getTimestamp("created_at").toInstant(), rs.getTimestamp("updated_at").toInstant(),
                rs.getLong("version"), rs.getBoolean("owner_is_member")), args.toArray());
        boolean more = rows.size() > size;
        if (more) rows = rows.subList(0, size);
        Map<UUID, Person> people = users.findAll(rows.stream().map(Row::ownerId).distinct().toList());
        List<PrivateDocumentItem> items = rows.stream().map(r -> new PrivateDocumentItem(r.id(), r.title(), r.icon(),
                ref(r.ownerId(), people), r.ownerIsMember(), r.createdAt(), r.updatedAt(), r.version())).toList();
        String next = more ? encodeCursor(rows.get(rows.size() - 1).updatedAt().toString(),
                rows.get(rows.size() - 1).id().toString()) : null;
        return new PrivateDocumentPage(items, next);
    }

    // ------------------------------------------------------------------------------- helpers

    /** Locks a live page the caller may share; 404 if they can't read it, 403 (audited) if they can't share it. */
    private Document lockShareable(AccessContext a, UUID documentId, String action) {
        Document d = documents.lockInWorkspace(a.workspaceId(), documentId).orElseThrow(DocumentErrors::notFound);
        requireReadableOrHidden(a, d);
        if (!DocumentAccessPolicy.canShare(a.role(), a.userId(), d.facts(), grantOf(a, d))) {
            throw denied(a, action, documentId);
        }
        return d;
    }

    /** 404 for a page the caller can't read (409 for a trashed one they may restore). */
    private void requireReadableOrHidden(AccessContext a, Document d) {
        DocumentAccess grant = grantOf(a, d);
        if (d.isInTrash()) {
            throw DocumentAccessPolicy.canDelete(a.role(), a.userId(), d.facts(), grant) ? DocumentErrors.inTrash()
                    : DocumentErrors.notFound();
        }
        if (!DocumentAccessPolicy.access(a.role(), a.userId(), d.facts(), grant).canRead()) {
            throw DocumentErrors.notFound();
        }
    }

    private AccessView accessView(AccessContext a, Document d) {
        DocumentAccess grant = grantOf(a, d);
        DocumentAccess mine = DocumentAccessPolicy.access(a.role(), a.userId(), d.facts(), grant);
        boolean canShare = mine.canManage();
        boolean canTransfer = DocumentAccessPolicy.mayTransferOwnership(a.role(), a.userId(), d.facts());
        Optional<WorkspaceRole> ownerRole = roleOf(a.workspaceId(), d.getOwnerId());
        Map<UUID, Person> people = new HashMap<>(users.findAll(List.of(d.getOwnerId())));
        List<GrantView> list = null;
        if (canShare) {
            record G(UUID userId, DocumentAccess access, WorkspaceRole role, UUID grantedBy, Instant grantedAt,
                    Instant updatedAt) {}
            List<G> rows = jdbc.query("""
                    select g.user_id, g.access, m.role, g.granted_by, g.granted_at, g.updated_at
                      from document_permissions g
                      join workspace_memberships m on m.workspace_id = g.workspace_id and m.user_id = g.user_id
                     where g.document_id = ? order by g.granted_at, g.user_id""",
                    (rs, i) -> new G(rs.getObject("user_id", UUID.class), DocumentAccess.valueOf(rs.getString("access")),
                            WorkspaceRole.valueOf(rs.getString("role")), rs.getObject("granted_by", UUID.class),
                            rs.getTimestamp("granted_at").toInstant(), rs.getTimestamp("updated_at").toInstant()),
                    d.getId());
            people.putAll(users.findAll(rows.stream().map(G::userId).toList()));
            list = new ArrayList<>();
            for (G g : rows) {
                Person p = people.get(g.userId());
                list.add(new GrantView(g.userId(), p == null ? null : p.fullName(), p == null ? null : p.username(),
                        g.role(), g.access(), DocumentAccessPolicy.access(g.role(), g.userId(), d.facts(), g.access()),
                        g.grantedBy(), g.grantedAt(), g.updatedAt()));
            }
        }
        return new AccessView(d.getId(), d.getVisibility(), ref(d.getOwnerId(), people), ownerRole.isPresent(), mine,
                canShare, canTransfer, list, d.getVersion());
    }

    private static DocumentPersonRef ref(UUID id, Map<UUID, Person> people) {
        Person p = people.get(id);
        return new DocumentPersonRef(id, p == null ? null : p.fullName(), p == null ? null : p.username());
    }

    private Optional<WorkspaceRole> roleOf(UUID workspaceId, UUID userId) {
        return jdbc.query("select role from workspace_memberships where workspace_id = ? and user_id = ?",
                (rs, i) -> WorkspaceRole.valueOf(rs.getString(1)), workspaceId, userId).stream().findFirst();
    }

    private DocumentAccess grantOf(AccessContext a, Document d) {
        return grants.findAccess(d.getId(), a.userId()).orElse(null);
    }

    private ApiException denied(AccessContext a, String action, UUID documentId) {
        Map<String, Object> meta = new LinkedHashMap<>();
        meta.put("action", action);
        if (documentId != null) meta.put("documentId", documentId.toString());
        denials.record("document.action_denied", a, meta);
        return DocumentErrors.forbidden();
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
}
