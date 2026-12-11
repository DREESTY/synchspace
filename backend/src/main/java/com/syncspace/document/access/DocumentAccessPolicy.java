package com.syncspace.document.access;

import static com.syncspace.workspace.domain.WorkspaceRole.ADMIN;
import static com.syncspace.workspace.domain.WorkspaceRole.OWNER;
import static com.syncspace.workspace.domain.WorkspaceRole.VIEWER;

import com.syncspace.document.domain.DocumentAccess;
import com.syncspace.document.domain.DocumentVisibility;
import com.syncspace.workspace.domain.WorkspaceRole;
import java.util.Objects;
import java.util.UUID;

/**
 * The single source of truth for document authorization (docs/ARCHITECTURE.md §3), used by the
 * REST API and by the collab server's authorize call alike. Pure functions: no I/O, so every rule
 * is unit-tested exhaustively.
 *
 * <p>Rules, in order:
 * <ol>
 *   <li>Not a member of the document's workspace → NONE.</li>
 *   <li>In the trash → NONE (restore first). Trash management has its own rule, {@link #canDelete}.</li>
 *   <li>The base level: the document's owner gets MANAGE. On a WORKSPACE document, workspace
 *       OWNER/ADMIN get MANAGE, EDITOR gets EDIT and VIEWER gets VIEW. On a PRIVATE document
 *       nobody else gets anything, <b>workspace OWNER/ADMIN included</b>: an admin role never
 *       grants access to private content.</li>
 *   <li>An explicit grant (VIEW, COMMENT or EDIT) can only raise the base level, never lower it.
 *       To restrict, the owner makes the document PRIVATE.</li>
 *   <li>A workspace VIEWER is capped at COMMENT, whatever the ownership or grant, so the workspace
 *       role stays meaningful.</li>
 * </ol>
 */
public final class DocumentAccessPolicy {

    /** The facts about a document the policy needs, independent of persistence. */
    public record DocumentFacts(UUID ownerId, DocumentVisibility visibility, boolean inTrash) {
        public DocumentFacts {
            Objects.requireNonNull(ownerId, "ownerId");
            Objects.requireNonNull(visibility, "visibility");
        }
    }

    private DocumentAccessPolicy() {}

    /**
     * Effective access of a user to a document.
     *
     * @param role  the user's role in the document's workspace, {@code null} if not a member
     * @param grant the user's explicit grant on this document, {@code null} if none
     */
    public static DocumentAccess access(WorkspaceRole role, UUID userId, DocumentFacts doc, DocumentAccess grant) {
        if (role == null || doc.inTrash()) return DocumentAccess.NONE;
        return accessIgnoringTrash(role, userId, doc, grant);
    }

    /**
     * May this member create a top-level page (or move one to the top level)? Members who can edit,
     * not VIEWERs. A child page needs EDIT on its parent instead, which a VIEWER never has.
     */
    public static boolean canCreateAtRoot(WorkspaceRole role) {
        return role == OWNER || role == ADMIN || role == WorkspaceRole.EDITOR;
    }

    /**
     * May this user move the document to the trash, restore it, or delete it for good? Whoever
     * manages it, plus workspace OWNER/ADMIN for PRIVATE documents (they can clean up a
     * private document they can't read, e.g. one left behind by a former member; audited).
     */
    public static boolean canDelete(WorkspaceRole role, UUID userId, DocumentFacts doc, DocumentAccess grant) {
        if (role == null) return false;
        if (accessIgnoringTrash(role, userId, doc, grant).canManage()) return true;
        return doc.visibility() == DocumentVisibility.PRIVATE && isWorkspaceAdmin(role);
    }

    /**
     * May this user hand the document to a new owner? The owner, and workspace OWNER/ADMIN for any
     * document (never by reading it). The new owner must be a current member who can edit:
     * not a VIEWER. An admin may not hand someone else's PRIVATE document to <b>themselves</b>:
     * that would be reading it by another route (decision C). They can give it to another member
     * or delete it, both audited.
     */
    public static boolean canTransferOwnership(WorkspaceRole role, UUID userId, DocumentFacts doc,
            WorkspaceRole newOwnerRole, UUID newOwnerId) {
        if (role == null || newOwnerRole == null || newOwnerRole == VIEWER) return false;
        if (newOwnerId.equals(doc.ownerId()) || !mayTransferOwnership(role, userId, doc)) return false;
        boolean isOwner = userId.equals(doc.ownerId());
        return isOwner || doc.visibility() != DocumentVisibility.PRIVATE || !newOwnerId.equals(userId);
    }

    /** May this user transfer the document at all (to some eligible member)? The owner, unless capped as a VIEWER, and workspace OWNER/ADMIN. */
    public static boolean mayTransferOwnership(WorkspaceRole role, UUID userId, DocumentFacts doc) {
        if (role == null) return false;
        return (userId.equals(doc.ownerId()) && role != VIEWER) || isWorkspaceAdmin(role);
    }

    /**
     * May this user share the document, change or revoke grants, and change its visibility? Only
     * whoever manages it: its owner (not when capped as a VIEWER), and workspace OWNER/ADMIN on
     * WORKSPACE documents. Never a grantee, whose grant stops at EDIT; never an admin on a PRIVATE
     * document.
     */
    public static boolean canShare(WorkspaceRole role, UUID userId, DocumentFacts doc, DocumentAccess grant) {
        return access(role, userId, doc, grant).canManage();
    }

    /**
     * May this user see that a PRIVATE document exists (title, owner and dates: never content) in
     * the admin list, to transfer or delete it?
     */
    public static boolean canListAsPrivateDocument(WorkspaceRole role, DocumentFacts doc) {
        return doc.visibility() == DocumentVisibility.PRIVATE && isWorkspaceAdmin(role);
    }

    /** Whether a grant level may be given to a member with this workspace role. */
    public static boolean isGrantable(DocumentAccess level, WorkspaceRole granteeRole) {
        if (granteeRole == null || level == null || !DocumentAccess.GRANTABLE.contains(level)) return false;
        return granteeRole != VIEWER || !level.atLeast(DocumentAccess.EDIT);
    }

    private static DocumentAccess accessIgnoringTrash(WorkspaceRole role, UUID userId, DocumentFacts doc,
            DocumentAccess grant) {
        DocumentAccess base;
        if (userId.equals(doc.ownerId())) {
            base = DocumentAccess.MANAGE;
        } else if (doc.visibility() == DocumentVisibility.WORKSPACE) {
            base = switch (role) {
                case OWNER, ADMIN -> DocumentAccess.MANAGE;
                case EDITOR -> DocumentAccess.EDIT;
                case VIEWER -> DocumentAccess.VIEW;
            };
        } else {
            base = DocumentAccess.NONE; // PRIVATE: no role reaches it, admins included
        }
        if (grant != null && DocumentAccess.GRANTABLE.contains(grant)) base = DocumentAccess.max(base, grant);
        return role == VIEWER ? DocumentAccess.min(base, DocumentAccess.COMMENT) : base;
    }

    private static boolean isWorkspaceAdmin(WorkspaceRole role) {
        return role == OWNER || role == ADMIN;
    }
}
