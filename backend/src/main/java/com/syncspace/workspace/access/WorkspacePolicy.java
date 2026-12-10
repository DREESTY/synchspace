package com.syncspace.workspace.access;

import static com.syncspace.workspace.domain.WorkspaceRole.ADMIN;
import static com.syncspace.workspace.domain.WorkspaceRole.EDITOR;
import static com.syncspace.workspace.domain.WorkspaceRole.OWNER;
import static com.syncspace.workspace.domain.WorkspaceRole.VIEWER;

import com.syncspace.workspace.domain.WorkspacePreferences;
import com.syncspace.workspace.domain.WorkspaceRole;
import java.util.EnumMap;
import java.util.EnumSet;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

/**
 * The single source of truth for workspace authorization (docs/ARCHITECTURE.md §3a).
 * Pure functions: no I/O, so every rule is unit-tested exhaustively.
 *
 * <p>Two layers: {@link #has} is the role → permission matrix; the {@code can*} methods add the
 * actor/target rules (an admin manages only editors and viewers, nobody changes their own role,
 * OWNER is never assigned except by ownership transfer).
 */
public final class WorkspacePolicy {

    private static final Set<WorkspaceRole> MANAGED_BY_ADMIN = EnumSet.of(EDITOR, VIEWER);

    private static final Map<WorkspaceRole, Set<WorkspacePermission>> MATRIX = new EnumMap<>(WorkspaceRole.class);

    static {
        MATRIX.put(OWNER, EnumSet.complementOf(EnumSet.of(WorkspacePermission.LEAVE)));
        MATRIX.put(ADMIN, EnumSet.of(WorkspacePermission.VIEW, WorkspacePermission.UPDATE_SETTINGS,
                WorkspacePermission.MANAGE_INVITATIONS, WorkspacePermission.MANAGE_MEMBERS,
                WorkspacePermission.VIEW_AUDIT_LOG, WorkspacePermission.LEAVE));
        MATRIX.put(EDITOR, EnumSet.of(WorkspacePermission.VIEW, WorkspacePermission.LEAVE));
        MATRIX.put(VIEWER, EnumSet.of(WorkspacePermission.VIEW, WorkspacePermission.LEAVE));
    }

    private WorkspacePolicy() {}

    public static boolean has(WorkspaceRole role, WorkspacePermission permission) {
        return role != null && MATRIX.get(role).contains(permission);
    }

    public static Set<WorkspacePermission> permissionsOf(WorkspaceRole role) {
        return Set.copyOf(MATRIX.get(role));
    }

    /** Roles this actor may put on a new invitation (and therefore resend or revoke). */
    public static Set<WorkspaceRole> invitableRoles(WorkspaceRole actor, WorkspacePreferences prefs) {
        if (actor == OWNER) return EnumSet.of(ADMIN, EDITOR, VIEWER);
        if (actor == ADMIN && prefs.adminsCanInvite()) return EnumSet.copyOf(MANAGED_BY_ADMIN);
        return EnumSet.noneOf(WorkspaceRole.class);
    }

    public static boolean canInvite(WorkspaceRole actor, WorkspaceRole invitedRole, WorkspacePreferences prefs) {
        return invitedRole != null && invitableRoles(actor, prefs).contains(invitedRole);
    }

    /** Resend/revoke follow the same rule as creating an invitation with that role. */
    public static boolean canManageInvitation(WorkspaceRole actor, WorkspaceRole invitationRole,
            WorkspacePreferences prefs) {
        return canInvite(actor, invitationRole, prefs);
    }

    public static boolean canChangeRole(WorkspaceRole actor, UUID actorId, WorkspaceRole target, UUID targetId,
            WorkspaceRole newRole) {
        if (actor == null || target == null || newRole == null) return false;
        if (actorId.equals(targetId)) return false; // no self-promotion or self-demotion
        if (target == OWNER || newRole == OWNER) return false; // only via ownership transfer
        if (target == newRole) return false;
        return switch (actor) {
            case OWNER -> true;
            case ADMIN -> MANAGED_BY_ADMIN.contains(target) && MANAGED_BY_ADMIN.contains(newRole);
            default -> false;
        };
    }

    /**
     * Why a role change is refused, for a specific error; empty exactly when {@link #canChangeRole}
     * allows it. {@code UNCHANGED} only when the actor could otherwise make that change (an idempotent no-op).
     */
    public enum RoleChangeRefusal { SELF, OWNER_IS_TRANSFER_ONLY, UNCHANGED, ADMIN_IS_OWNER_ONLY, NOT_PERMITTED }

    public static java.util.Optional<RoleChangeRefusal> roleChangeRefusal(WorkspaceRole actor, UUID actorId,
            WorkspaceRole target, UUID targetId, WorkspaceRole newRole) {
        if (canChangeRole(actor, actorId, target, targetId, newRole)) return java.util.Optional.empty();
        RoleChangeRefusal r;
        if (actorId != null && actorId.equals(targetId)) r = RoleChangeRefusal.SELF;
        else if (target == OWNER || newRole == OWNER) r = RoleChangeRefusal.OWNER_IS_TRANSFER_ONLY;
        else if (actor != OWNER && actor != ADMIN) r = RoleChangeRefusal.NOT_PERMITTED;
        else if (actor == ADMIN && (target == ADMIN || newRole == ADMIN)) r = RoleChangeRefusal.ADMIN_IS_OWNER_ONLY;
        else if (target != null && target == newRole) r = RoleChangeRefusal.UNCHANGED;
        else r = RoleChangeRefusal.NOT_PERMITTED;
        return java.util.Optional.of(r);
    }

    public static boolean canRemove(WorkspaceRole actor, UUID actorId, WorkspaceRole target, UUID targetId) {
        if (actor == null || target == null) return false;
        if (actorId.equals(targetId)) return false; // leaving is a separate action
        if (target == OWNER) return false;
        return switch (actor) {
            case OWNER -> true;
            case ADMIN -> MANAGED_BY_ADMIN.contains(target);
            default -> false;
        };
    }

    /** The owner must transfer ownership before leaving; everyone else may leave. */
    public static boolean canLeave(WorkspaceRole role) {
        return has(role, WorkspacePermission.LEAVE);
    }

    /** Ownership may go to any other current member; the old owner becomes ADMIN. */
    public static boolean canTransferOwnership(WorkspaceRole actor, UUID actorId, WorkspaceRole target,
            UUID targetId) {
        return actor == OWNER && target != null && !actorId.equals(targetId);
    }

    public static WorkspaceRole roleAfterTransferringOwnership() {
        return ADMIN;
    }
}
