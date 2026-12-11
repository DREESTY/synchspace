package com.syncspace.workspace.service;

import com.syncspace.activity.AuditService;
import com.syncspace.common.revocation.RevocationPublisher;
import com.syncspace.activity.AuditService.AuditEvent;
import com.syncspace.auth.service.RequestContext;
import com.syncspace.common.error.ApiException;
import com.syncspace.common.outbox.OutboxService;
import com.syncspace.common.security.PasswordHasher;
import com.syncspace.common.security.RateLimiter;
import com.syncspace.user.repository.UserRepository;
import com.syncspace.user.service.UserDirectory;
import com.syncspace.user.service.UserDirectory.Person;
import com.syncspace.workspace.access.WorkspaceAccess;
import com.syncspace.workspace.access.DeniedActionRecorder;
import com.syncspace.workspace.access.WorkspaceAccess.AccessContext;
import com.syncspace.workspace.access.WorkspaceErrors;
import com.syncspace.workspace.access.WorkspacePermission;
import com.syncspace.workspace.access.WorkspacePolicy;
import com.syncspace.workspace.access.WorkspacePolicy.RoleChangeRefusal;
import com.syncspace.workspace.api.MemberDtos.ChangeRoleRequest;
import com.syncspace.workspace.api.MemberDtos.MemberView;
import com.syncspace.workspace.api.MemberDtos.TransferOwnershipRequest;
import com.syncspace.workspace.api.WorkspaceDtos.WorkspaceDetail;
import com.syncspace.workspace.domain.Workspace;
import com.syncspace.workspace.domain.WorkspaceMembership;
import com.syncspace.workspace.domain.WorkspaceRole;
import com.syncspace.workspace.repository.WorkspaceMembershipRepository;
import com.syncspace.workspace.repository.WorkspaceRepository;
import java.time.Clock;
import java.time.Instant;
import java.util.HashMap;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * Role changes, member removal and ownership transfer.
 *
 * <p>Every operation runs in one transaction that first locks the workspace row (through
 * {@link WorkspaceAccess#requireLocked}, which also re-reads the caller's role after the lock is
 * held), then the affected membership rows. Concurrent membership changes in one workspace
 * therefore run one after another, and each sees the roles the previous one committed. Optimistic
 * versions (membership version for role changes, workspace version for transfers) additionally
 * reject requests made from a stale screen. Audit rows and notification emails (outbox rows) are
 * written in the same transaction, so they exist exactly when the change commits.
 */
@Service
public class MemberManagementService {

    public static final String EMAIL_ROLE_CHANGED = "workspace.role_changed";
    public static final String EMAIL_REMOVED = "workspace.member_removed";
    public static final String EMAIL_OWNERSHIP_RECEIVED = "workspace.ownership_received";
    public static final String EMAIL_OWNERSHIP_GIVEN = "workspace.ownership_given";

    private final WorkspaceAccess access;
    private final WorkspaceRepository workspaces;
    private final WorkspaceMembershipRepository memberships;
    private final MembershipService directory;
    private final WorkspaceViews views;
    private final UserDirectory users;
    private final UserRepository userRepo;
    private final PasswordHasher hasher;
    private final RateLimiter limiter;
    private final AuditService audit;
    private final OutboxService outbox;
    private final DeniedActionRecorder denials;
    private final Clock clock;
    private final JdbcTemplate jdbc;
    private final RevocationPublisher revocations;

    public MemberManagementService(WorkspaceAccess access, WorkspaceRepository workspaces,
            WorkspaceMembershipRepository memberships, MembershipService directory, WorkspaceViews views,
            UserDirectory users, UserRepository userRepo, PasswordHasher hasher, RateLimiter limiter,
            AuditService audit, OutboxService outbox, DeniedActionRecorder denials, Clock clock, JdbcTemplate jdbc,
            RevocationPublisher revocations) {
        this.access = access;
        this.workspaces = workspaces;
        this.memberships = memberships;
        this.directory = directory;
        this.views = views;
        this.users = users;
        this.userRepo = userRepo;
        this.hasher = hasher;
        this.limiter = limiter;
        this.audit = audit;
        this.outbox = outbox;
        this.denials = denials;
        this.clock = clock;
        this.jdbc = jdbc;
        this.revocations = revocations;
    }

    // ---------------------------------------------------------------- role change

    @Transactional
    public MemberView changeRole(UUID workspaceId, UUID userId, ChangeRoleRequest req, RequestContext ctx) {
        AccessContext a = access.requireLocked(workspaceId, WorkspacePermission.MANAGE_MEMBERS);
        WorkspaceMembership target = memberships.lock(workspaceId, userId).orElseThrow(MembershipService::memberNotFound);
        if (target.getVersion() != req.version()) throw WorkspaceErrors.versionConflict();
        Optional<RoleChangeRefusal> refusal = WorkspacePolicy.roleChangeRefusal(a.role(), a.userId(), target.getRole(),
                userId, req.role());
        if (refusal.isPresent()) {
            if (refusal.get() == RoleChangeRefusal.UNCHANGED) return directory.get(workspaceId, userId); // idempotent
            denials.record("member.role_change_denied", a, Map.of("reason", refusal.get().name(),
                    "targetUserId", userId.toString(), "from", target.getRole().name(), "to", req.role().name()));
            throw refused(refusal.get());
        }
        WorkspaceRole from = target.getRole();
        target.changeRole(req.role(), clock.instant());
        memberships.saveAndFlush(target);
        revocations.member(workspaceId, userId);
        audit.record(AuditEvent.inWorkspace("member.role_changed", workspaceId, a.userId(), ctx.ipHash())
                .on("USER", userId).with(Map.of("from", from.name(), "to", req.role().name())));
        notify(EMAIL_ROLE_CHANGED, a.workspace(), userId, a.userId(), Map.of("role", req.role().name()));
        return directory.get(workspaceId, userId);
    }

    // ---------------------------------------------------------------- removal

    @Transactional
    public void remove(UUID workspaceId, UUID userId, RequestContext ctx) {
        AccessContext a = access.requireLocked(workspaceId, WorkspacePermission.MANAGE_MEMBERS);
        WorkspaceMembership target = memberships.lock(workspaceId, userId).orElseThrow(MembershipService::memberNotFound);
        if (!WorkspacePolicy.canRemove(a.role(), a.userId(), target.getRole(), userId)) {
            denials.record("member.remove_denied", a, Map.of("targetUserId", userId.toString(),
                    "targetRole", target.getRole().name()));
            if (a.userId().equals(userId)) {
                throw new ApiException(HttpStatus.BAD_REQUEST, "CANNOT_REMOVE_SELF",
                        "To leave this workspace, use Leave instead.");
            }
            if (target.getRole() == WorkspaceRole.OWNER) {
                throw WorkspaceErrors.forbidden("CANNOT_REMOVE_OWNER", "The owner can't be removed.");
            }
            throw WorkspaceErrors.forbidden("ADMIN_IS_OWNER_ONLY", "Only the owner can remove admins.");
        }
        DepartureCounts left = DepartureCounts.of(jdbc, workspaceId, userId);
        memberships.delete(target); // the member's document grants go with it (FK cascade)
        memberships.flush();
        revocations.member(workspaceId, userId);
        users.lastWorkspaceId(userId).filter(workspaceId::equals).ifPresent(x -> users.setLastWorkspace(userId, null));
        audit.record(AuditEvent.inWorkspace("member.removed", workspaceId, a.userId(), ctx.ipHash())
                .on("USER", userId).with(left.withRole(target.getRole())));
        notify(EMAIL_REMOVED, a.workspace(), userId, a.userId(), Map.of());
    }

    // ---------------------------------------------------------------- ownership transfer

    /**
     * Makes another current member the owner; the previous owner becomes ADMIN. Requires the
     * owner's password and the workspace version they saw. The OWNER row is demoted and flushed
     * before the new owner is promoted (the one-owner unique index is checked per statement); the
     * deferred owner-consistency triggers then check {@code owner_id} at commit.
     */
    @Transactional
    public WorkspaceDetail transferOwnership(UUID workspaceId, TransferOwnershipRequest req, RequestContext ctx) {
        AccessContext a = access.requireLocked(workspaceId, WorkspacePermission.TRANSFER_OWNERSHIP);
        limiter.enforce("workspace-transfer-user", a.userId().toString());
        Workspace w = a.workspace();
        String hash = userRepo.findById(a.userId()).map(u -> u.getPasswordHash()).orElse(null);
        if (hash == null || !hasher.matches(req.password(), hash)) {
            audit.recordIndependently(AuditEvent.inWorkspace("workspace.ownership_transfer_denied", workspaceId,
                    a.userId(), ctx.ipHash()).on("USER", req.newOwnerId()).with(Map.of("reason", "password")));
            throw WorkspaceErrors.field(HttpStatus.BAD_REQUEST, "INVALID_CURRENT_PASSWORD", "Your password is incorrect.",
                    "password", "INVALID_CURRENT_PASSWORD");
        }
        if (w.getVersion() != req.version()) throw WorkspaceErrors.versionConflict();
        if (a.userId().equals(req.newOwnerId())) {
            throw new ApiException(HttpStatus.BAD_REQUEST, "ALREADY_OWNER", "You already own this workspace.");
        }
        WorkspaceMembership target = memberships.lock(workspaceId, req.newOwnerId())
                .orElseThrow(MembershipService::memberNotFound);
        if (!WorkspacePolicy.canTransferOwnership(a.role(), a.userId(), target.getRole(), req.newOwnerId())) {
            throw WorkspaceErrors.forbidden();
        }
        Person newOwner = users.find(req.newOwnerId()).orElseThrow(MembershipService::memberNotFound);
        if (!newOwner.active()) {
            throw WorkspaceErrors.conflict("NEW_OWNER_INACTIVE", "That member's account isn't active, so they can't own the workspace.");
        }
        WorkspaceMembership current = memberships.lock(workspaceId, a.userId()).orElseThrow(WorkspaceErrors::notFound);

        Instant now = clock.instant();
        WorkspaceRole targetPrevious = target.getRole();
        current.changeRole(WorkspacePolicy.roleAfterTransferringOwnership(), now);
        memberships.saveAndFlush(current);
        target.changeRole(WorkspaceRole.OWNER, now);
        memberships.saveAndFlush(target);
        w.transferOwnershipTo(req.newOwnerId(), now);
        workspaces.saveAndFlush(w);

        revocations.member(workspaceId, a.userId()); // OWNER → ADMIN
        revocations.member(workspaceId, req.newOwnerId());
        audit.record(AuditEvent.inWorkspace("workspace.ownership_transferred", workspaceId, a.userId(), ctx.ipHash())
                .on("USER", req.newOwnerId()).with(Map.of("from", a.userId().toString(), "to", req.newOwnerId().toString(),
                        "newOwnerPreviousRole", targetPrevious.name(),
                        "previousOwnerRole", WorkspacePolicy.roleAfterTransferringOwnership().name())));
        notify(EMAIL_OWNERSHIP_RECEIVED, w, req.newOwnerId(), a.userId(), Map.of());
        notify(EMAIL_OWNERSHIP_GIVEN, w, a.userId(), req.newOwnerId(), Map.of());
        return views.detail(w, WorkspacePolicy.roleAfterTransferringOwnership());
    }

    // ---------------------------------------------------------------- helpers

    /** Queues a notice to {@code recipientId}; {@code otherId} is named in it (the actor or new owner). */
    private void notify(String type, Workspace w, UUID recipientId, UUID otherId, Map<String, Object> extra) {
        Optional<Person> to = users.find(recipientId);
        if (to.isEmpty() || !to.get().active()) return;
        Map<String, Object> payload = new HashMap<>(extra);
        payload.put("to", to.get().email());
        payload.put("name", to.get().fullName());
        payload.put("workspaceName", w.getName());
        payload.put("otherName", users.find(otherId).map(Person::fullName).orElse("A teammate"));
        outbox.enqueue("WORKSPACE", w.getId(), type, payload);
    }

    private static ApiException refused(RoleChangeRefusal r) {
        return switch (r) {
            case SELF -> WorkspaceErrors.forbidden("CANNOT_CHANGE_OWN_ROLE", "You can't change your own role.");
            case OWNER_IS_TRANSFER_ONLY -> new ApiException(HttpStatus.BAD_REQUEST, "OWNER_ROLE_NOT_ASSIGNABLE",
                    "The owner role changes only through ownership transfer.");
            case ADMIN_IS_OWNER_ONLY -> WorkspaceErrors.forbidden("ADMIN_IS_OWNER_ONLY",
                    "Only the owner can grant or remove the admin role.");
            case UNCHANGED, NOT_PERMITTED -> WorkspaceErrors.forbidden();
        };
    }
}
