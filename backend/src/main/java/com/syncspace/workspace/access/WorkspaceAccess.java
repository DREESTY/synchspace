package com.syncspace.workspace.access;

import com.syncspace.common.security.AuthenticatedUser;
import com.syncspace.common.security.CurrentUser;
import com.syncspace.workspace.domain.Workspace;
import com.syncspace.workspace.domain.WorkspaceRole;
import com.syncspace.workspace.domain.WorkspaceStatus;
import com.syncspace.workspace.repository.WorkspaceMembershipRepository;
import com.syncspace.workspace.repository.WorkspaceRepository;
import java.util.Optional;
import java.util.UUID;
import org.springframework.stereotype.Component;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

/**
 * Centralised, server-side workspace authorization. Every workspace-scoped request passes through
 * here twice:
 * <ol>
 *   <li>at the controller boundary, via Spring Security method security
 *       ({@code @PreAuthorize("@workspaceAccess.check(#id, 'PERMISSION')")});</li>
 *   <li>inside the service transaction ({@link #require}/{@link #requireLocked}), so the role used
 *       for the decision is the one the change is committed against (no check-then-act gap).</li>
 * </ol>
 * Membership is read from the database on every call — roles are never cached or put in the JWT,
 * so a removed member loses access on their very next request.
 *
 * <p>Errors: not a member, or the workspace is archived/deleted/missing → 404 (no existence leak);
 * member without the permission → 403.
 */
@Component("workspaceAccess")
public class WorkspaceAccess {

    /** The authorization result passed into service code. */
    public record AccessContext(Workspace workspace, WorkspaceRole role, UUID userId) {

        public boolean can(WorkspacePermission p) {
            return WorkspacePolicy.has(role, p);
        }

        public UUID workspaceId() {
            return workspace.getId();
        }
    }

    private final WorkspaceRepository workspaces;
    private final WorkspaceMembershipRepository memberships;
    private final DeniedActionRecorder denials;

    public WorkspaceAccess(WorkspaceRepository workspaces, WorkspaceMembershipRepository memberships,
            DeniedActionRecorder denials) {
        this.workspaces = workspaces;
        this.memberships = memberships;
        this.denials = denials;
    }

    /** Method-security entry point: true, false (→ 403), or throws 404 for non-members. */
    @Transactional(readOnly = true, propagation = Propagation.SUPPORTS)
    public boolean check(UUID workspaceId, String permission) {
        WorkspacePermission p = WorkspacePermission.valueOf(permission);
        AccessContext ctx = resolve(workspaceId, CurrentUser.require(), false, p == WorkspacePermission.ARCHIVE_AND_RESTORE
                || p == WorkspacePermission.DELETE);
        boolean allowed = ctx.can(p);
        // A member reaching for a permission their role lacks is worth a record in the workspace's log.
        if (!allowed) denials.record("workspace.permission_denied", ctx, java.util.Map.of("permission", p.name()));
        return allowed;
    }

    /** For reads and for writes guarded by optimistic versions. Active workspaces only. */
    @Transactional(propagation = Propagation.MANDATORY)
    public AccessContext require(UUID workspaceId, WorkspacePermission p) {
        return requirePermission(resolve(workspaceId, CurrentUser.require(), false, false), p);
    }

    /** Locks the workspace row: owner-level and membership-changing operations serialise on it. */
    @Transactional(propagation = Propagation.MANDATORY)
    public AccessContext requireLocked(UUID workspaceId, WorkspacePermission p) {
        return requirePermission(resolve(workspaceId, CurrentUser.require(), true, false), p);
    }

    /**
     * For archive/restore/delete: also finds archived and deleted (not purged) workspaces, but only
     * for their owner — everyone else still gets 404. Always locks.
     */
    @Transactional(propagation = Propagation.MANDATORY)
    public AccessContext requireOwnerAnyStatus(UUID workspaceId, WorkspacePermission p) {
        AccessContext ctx = resolve(workspaceId, CurrentUser.require(), true, true);
        return requirePermission(ctx, p);
    }

    /** The caller's role in an active workspace, if any — for list views that don't throw. */
    public Optional<WorkspaceRole> roleOf(UUID workspaceId, UUID userId) {
        return memberships.findRole(workspaceId, userId);
    }

    /**
     * The member's context in an active workspace, for callers that carry no security context (the
     * collab server's authorize call): the same rules as {@link #require}, but empty instead of
     * throwing. Archived, deleted, purged or unknown workspaces and non-members are all empty.
     */
    @Transactional(propagation = Propagation.MANDATORY)
    public Optional<AccessContext> activeFor(UUID workspaceId, UUID userId) {
        if (workspaceId == null || userId == null) return Optional.empty();
        Optional<Workspace> w = workspaces.findById(workspaceId)
                .filter(x -> x.getPurgedAt() == null && x.getStatus() == WorkspaceStatus.ACTIVE);
        if (w.isEmpty()) return Optional.empty();
        return memberships.findRole(workspaceId, userId).map(role -> new AccessContext(w.get(), role, userId));
    }

    private AccessContext resolve(UUID workspaceId, AuthenticatedUser user, boolean lock, boolean ownerAnyStatus) {
        if (workspaceId == null) throw WorkspaceErrors.notFound();
        Workspace w = (lock ? workspaces.lockById(workspaceId) : workspaces.findById(workspaceId))
                .orElseThrow(WorkspaceErrors::notFound);
        WorkspaceRole role = memberships.findRole(workspaceId, user.userId()).orElseThrow(WorkspaceErrors::notFound);
        if (w.getPurgedAt() != null) throw WorkspaceErrors.notFound();
        if (w.getStatus() != WorkspaceStatus.ACTIVE && !(ownerAnyStatus && role == WorkspaceRole.OWNER)) {
            throw WorkspaceErrors.notFound();
        }
        return new AccessContext(w, role, user.userId());
    }

    private static AccessContext requirePermission(AccessContext ctx, WorkspacePermission p) {
        if (!ctx.can(p)) throw WorkspaceErrors.forbidden();
        return ctx;
    }
}
