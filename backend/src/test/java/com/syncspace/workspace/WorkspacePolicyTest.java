package com.syncspace.workspace;

import static com.syncspace.workspace.access.WorkspacePermission.*;
import static com.syncspace.workspace.domain.WorkspaceRole.*;
import static org.assertj.core.api.Assertions.assertThat;

import com.syncspace.workspace.access.WorkspacePermission;
import com.syncspace.workspace.access.WorkspacePolicy;
import com.syncspace.workspace.domain.WorkspacePreferences;
import com.syncspace.workspace.domain.WorkspaceRole;
import java.util.EnumSet;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.EnumSource;

/** Exhaustive checks of the permission matrix and actor/target rules (docs/ARCHITECTURE.md §3a). */
class WorkspacePolicyTest {

    private static final UUID ME = UUID.randomUUID();
    private static final UUID OTHER = UUID.randomUUID();
    private static final WorkspacePreferences DEFAULTS = WorkspacePreferences.defaults();
    private static final WorkspacePreferences OWNER_ONLY_INVITES =
            new WorkspacePreferences(false, List.of(), 7, EDITOR);

    @Test
    void permissionMatrixIsExactlyAsDocumented() {
        assertThat(WorkspacePolicy.permissionsOf(OWNER)).isEqualTo(EnumSet.complementOf(EnumSet.of(LEAVE)));
        assertThat(WorkspacePolicy.permissionsOf(ADMIN)).containsExactlyInAnyOrder(
                VIEW, UPDATE_SETTINGS, MANAGE_INVITATIONS, MANAGE_MEMBERS, VIEW_AUDIT_LOG, LEAVE);
        assertThat(WorkspacePolicy.permissionsOf(EDITOR)).containsExactlyInAnyOrder(VIEW, LEAVE);
        assertThat(WorkspacePolicy.permissionsOf(VIEWER)).containsExactlyInAnyOrder(VIEW, LEAVE);
    }

    @ParameterizedTest
    @EnumSource(WorkspacePermission.class)
    void nonMembersHaveNoPermissions(WorkspacePermission p) {
        assertThat(WorkspacePolicy.has(null, p)).isFalse();
    }

    @Test
    void onlyTheOwnerArchivesDeletesAndTransfers() {
        for (WorkspaceRole r : WorkspaceRole.values()) {
            boolean owner = r == OWNER;
            assertThat(WorkspacePolicy.has(r, ARCHIVE_AND_RESTORE)).as(r.name()).isEqualTo(owner);
            assertThat(WorkspacePolicy.has(r, DELETE)).as(r.name()).isEqualTo(owner);
            assertThat(WorkspacePolicy.has(r, TRANSFER_OWNERSHIP)).as(r.name()).isEqualTo(owner);
        }
    }

    @Test
    void invitableRoles() {
        assertThat(WorkspacePolicy.invitableRoles(OWNER, DEFAULTS)).containsExactlyInAnyOrder(ADMIN, EDITOR, VIEWER);
        assertThat(WorkspacePolicy.invitableRoles(ADMIN, DEFAULTS)).containsExactlyInAnyOrder(EDITOR, VIEWER);
        assertThat(WorkspacePolicy.invitableRoles(ADMIN, OWNER_ONLY_INVITES)).isEmpty();
        assertThat(WorkspacePolicy.invitableRoles(OWNER, OWNER_ONLY_INVITES)).containsExactlyInAnyOrder(ADMIN, EDITOR, VIEWER);
        assertThat(WorkspacePolicy.invitableRoles(EDITOR, DEFAULTS)).isEmpty();
        assertThat(WorkspacePolicy.invitableRoles(VIEWER, DEFAULTS)).isEmpty();
        for (WorkspaceRole actor : WorkspaceRole.values()) {
            assertThat(WorkspacePolicy.canInvite(actor, OWNER, DEFAULTS)).as("nobody invites an OWNER").isFalse();
            assertThat(WorkspacePolicy.canInvite(actor, null, DEFAULTS)).isFalse();
        }
    }

    /** Every (actor, target, newRole) combination against the expected allow-list. */
    @Test
    void roleChangeTransitionsExhaustive() {
        Set<String> allowed = Set.of(
                "OWNER:ADMIN->EDITOR", "OWNER:ADMIN->VIEWER",
                "OWNER:EDITOR->ADMIN", "OWNER:EDITOR->VIEWER",
                "OWNER:VIEWER->ADMIN", "OWNER:VIEWER->EDITOR",
                "ADMIN:EDITOR->VIEWER", "ADMIN:VIEWER->EDITOR");
        for (WorkspaceRole actor : WorkspaceRole.values()) {
            for (WorkspaceRole target : WorkspaceRole.values()) {
                for (WorkspaceRole to : WorkspaceRole.values()) {
                    String key = actor + ":" + target + "->" + to;
                    assertThat(WorkspacePolicy.canChangeRole(actor, ME, target, OTHER, to)).as(key)
                            .isEqualTo(allowed.contains(key));
                    assertThat(WorkspacePolicy.canChangeRole(actor, ME, target, ME, to)).as("self " + key).isFalse();
                }
            }
        }
    }

    @Test
    void removalRulesExhaustive() {
        Set<String> allowed = Set.of("OWNER:ADMIN", "OWNER:EDITOR", "OWNER:VIEWER", "ADMIN:EDITOR", "ADMIN:VIEWER");
        for (WorkspaceRole actor : WorkspaceRole.values()) {
            for (WorkspaceRole target : WorkspaceRole.values()) {
                String key = actor + ":" + target;
                assertThat(WorkspacePolicy.canRemove(actor, ME, target, OTHER)).as(key).isEqualTo(allowed.contains(key));
                assertThat(WorkspacePolicy.canRemove(actor, ME, target, ME)).as("self " + key).isFalse();
            }
        }
    }

    @Test
    void ownerCannotLeaveEveryoneElseCan() {
        assertThat(WorkspacePolicy.canLeave(OWNER)).isFalse();
        assertThat(WorkspacePolicy.canLeave(ADMIN)).isTrue();
        assertThat(WorkspacePolicy.canLeave(EDITOR)).isTrue();
        assertThat(WorkspacePolicy.canLeave(VIEWER)).isTrue();
        assertThat(WorkspacePolicy.canLeave(null)).isFalse();
    }

    @Test
    void ownershipTransfer() {
        for (WorkspaceRole target : List.of(ADMIN, EDITOR, VIEWER)) {
            assertThat(WorkspacePolicy.canTransferOwnership(OWNER, ME, target, OTHER)).isTrue();
            assertThat(WorkspacePolicy.canTransferOwnership(ADMIN, ME, target, OTHER)).isFalse();
            assertThat(WorkspacePolicy.canTransferOwnership(EDITOR, ME, target, OTHER)).isFalse();
        }
        assertThat(WorkspacePolicy.canTransferOwnership(OWNER, ME, OWNER, ME)).as("to self").isFalse();
        assertThat(WorkspacePolicy.canTransferOwnership(OWNER, ME, null, OTHER)).as("to non-member").isFalse();
        assertThat(WorkspacePolicy.roleAfterTransferringOwnership()).isEqualTo(ADMIN);
    }
}
