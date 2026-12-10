package com.syncspace.workspace;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.syncspace.common.id.Ids;
import com.syncspace.support.IntegrationTestBase;
import com.syncspace.workspace.domain.IconColor;
import com.syncspace.workspace.domain.Workspace;
import com.syncspace.workspace.domain.WorkspaceMembership;
import com.syncspace.workspace.domain.WorkspacePreferences;
import com.syncspace.workspace.domain.WorkspaceRole;
import com.syncspace.workspace.repository.WorkspaceMembershipRepository;
import com.syncspace.workspace.repository.WorkspaceRepository;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.Statement;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * V4 invariants enforced by the database itself, exercised as the app role with raw SQL so the
 * service layer can't mask a missing constraint.
 */
class WorkspaceSchemaIntegrationTest extends IntegrationTestBase {

    @Autowired
    JdbcTemplate jdbc;

    @Autowired
    TransactionTemplate tx;

    @Autowired
    WorkspaceRepository workspaces;

    @Autowired
    WorkspaceMembershipRepository memberships;

    private UUID user() {
        UUID id = Ids.newId();
        jdbc.update("insert into users (id, email, username, password_hash, status) values (?, ?, ?, 'x', 'ACTIVE')",
                id, "u" + id + "@example.com", "u" + id.toString().replace("-", "").substring(20));
        return id;
    }

    private String slug() {
        return "ws-" + Ids.newId().toString().substring(24);
    }

    /** Workspace + OWNER membership in one transaction (the only valid way to create one). */
    private UUID workspace(UUID owner) {
        UUID ws = Ids.newId();
        tx.executeWithoutResult(s -> {
            jdbc.update("insert into workspaces (id, name, slug, owner_id, created_by) values (?, 'W', ?, ?, ?)",
                    ws, slug(), owner, owner);
            jdbc.update("insert into workspace_memberships (workspace_id, user_id, role) values (?, ?, 'OWNER')", ws, owner);
        });
        return ws;
    }

    private void member(UUID ws, UUID user, String role) {
        jdbc.update("insert into workspace_memberships (workspace_id, user_id, role) values (?, ?, ?)", ws, user, role);
    }

    @Test
    void v4IsAppliedByTheMigrator() {
        assertThat(jdbc.queryForList("select installed_by from flyway_schema_history where version = '4' and success",
                String.class)).containsExactly("syncspace_migrator");
    }

    @Test
    void workspaceWithoutOwnerMembershipIsRejectedAtCommit() {
        UUID owner = user();
        assertThatThrownBy(() -> tx.executeWithoutResult(s -> jdbc.update(
                        "insert into workspaces (id, name, slug, owner_id, created_by) values (?, 'W', ?, ?, ?)",
                        Ids.newId(), slug(), owner, owner)))
                .rootCause().hasMessageContaining("must have exactly one OWNER");
    }

    @Test
    void ownerIdMustMatchTheOwnerMembership() {
        UUID owner = user();
        UUID someoneElse = user();
        UUID ws = Ids.newId();
        assertThatThrownBy(() -> tx.executeWithoutResult(s -> {
                    jdbc.update("insert into workspaces (id, name, slug, owner_id, created_by) values (?, 'W', ?, ?, ?)",
                            ws, slug(), owner, owner);
                    member(ws, someoneElse, "OWNER");
                }))
                .rootCause().hasMessageContaining("must have exactly one OWNER");
    }

    @Test
    void secondOwnerMembershipViolatesTheUniqueIndex() {
        UUID owner = user();
        UUID ws = workspace(owner);
        UUID other = user();
        assertThatThrownBy(() -> member(ws, other, "OWNER"))
                .isInstanceOf(DataIntegrityViolationException.class)
                .rootCause().hasMessageContaining("workspace_memberships_one_owner_uq");
    }

    @Test
    void ownerMembershipCannotBeDeletedOrDemoted() {
        UUID owner = user();
        UUID ws = workspace(owner);
        assertThatThrownBy(() -> tx.executeWithoutResult(s -> jdbc.update(
                        "delete from workspace_memberships where workspace_id = ? and user_id = ?", ws, owner)))
                .rootCause().hasMessageContaining("must have exactly one OWNER");
        assertThatThrownBy(() -> tx.executeWithoutResult(s -> jdbc.update(
                        "update workspace_memberships set role = 'ADMIN' where workspace_id = ? and user_id = ?", ws, owner)))
                .rootCause().hasMessageContaining("must have exactly one OWNER");
        assertThat(jdbc.queryForObject("select role from workspace_memberships where workspace_id = ? and user_id = ?",
                String.class, ws, owner)).isEqualTo("OWNER");
    }

    @Test
    void ownershipTransferInOneTransactionSatisfiesTheInvariant() {
        UUID owner = user();
        UUID next = user();
        UUID ws = workspace(owner);
        member(ws, next, "ADMIN");
        tx.executeWithoutResult(s -> {
            // Demote first, then promote, then move owner_id: valid only because the check is deferred.
            jdbc.update("update workspace_memberships set role = 'ADMIN' where workspace_id = ? and user_id = ?", ws, owner);
            jdbc.update("update workspace_memberships set role = 'OWNER' where workspace_id = ? and user_id = ?", ws, next);
            jdbc.update("update workspaces set owner_id = ? where id = ?", next, ws);
        });
        assertThat(jdbc.queryForObject("select owner_id from workspaces where id = ?", UUID.class, ws)).isEqualTo(next);
        assertThat(jdbc.queryForList("select user_id from workspace_memberships where workspace_id = ? and role = 'OWNER'",
                UUID.class, ws)).containsExactly(next);
    }

    @Test
    void membershipRoleIsConstrained() {
        UUID ws = workspace(user());
        assertThatThrownBy(() -> member(ws, user(), "GUEST")).isInstanceOf(DataIntegrityViolationException.class);
        UUID u = user();
        member(ws, u, "EDITOR");
        assertThatThrownBy(() -> member(ws, u, "VIEWER")).as("one membership per user")
                .isInstanceOf(DataIntegrityViolationException.class);
    }

    @Test
    void statusColumnsMustBeConsistent() {
        UUID ws = workspace(user());
        assertThatThrownBy(() -> jdbc.update("update workspaces set archived_at = now() where id = ?", ws))
                .isInstanceOf(DataIntegrityViolationException.class);
        assertThatThrownBy(() -> jdbc.update("update workspaces set status = 'DELETED' where id = ?", ws))
                .as("DELETED needs deleted_at and purge_after").isInstanceOf(DataIntegrityViolationException.class);
        assertThatThrownBy(() -> jdbc.update("update workspaces set status = 'GONE' where id = ?", ws))
                .isInstanceOf(DataIntegrityViolationException.class);
        assertThatThrownBy(() -> jdbc.update("update workspaces set slug = null where id = ?", ws))
                .as("only purged tombstones lose their slug").isInstanceOf(DataIntegrityViolationException.class);
    }

    @Test
    void slugFormatAndUniqueness() {
        UUID owner = user();
        UUID ws = workspace(owner);
        String taken = jdbc.queryForObject("select slug from workspaces where id = ?", String.class, ws);
        for (String bad : List.of("ab", "-abc", "abc-", "a--b", "Upper", "has space")) {
            assertThatThrownBy(() -> jdbc.update("update workspaces set slug = ? where id = ?", bad, ws))
                    .as(bad).isInstanceOf(DataIntegrityViolationException.class);
        }
        UUID other = workspace(user());
        assertThatThrownBy(() -> jdbc.update("update workspaces set slug = ? where id = ?", taken, other))
                .isInstanceOf(DataIntegrityViolationException.class).rootCause().hasMessageContaining("workspaces_slug_uq");
    }

    @Test
    void onePendingInvitationPerEmailCaseInsensitive() {
        UUID owner = user();
        UUID ws = workspace(owner);
        String insert = """
                insert into workspace_invitations (id, workspace_id, email, role, token_hash, invited_by, expires_at)
                values (?, ?, ?, 'EDITOR', ?, ?, now() + interval '7 days')""";
        UUID first = Ids.newId();
        jdbc.update(insert, first, ws, "Bee@Example.com", random32(), owner);
        assertThatThrownBy(() -> jdbc.update(insert, Ids.newId(), ws, "bee@example.COM", random32(), owner))
                .rootCause().hasMessageContaining("workspace_invitations_pending_uq");
        // Once the first is answered, a new invitation to the same address is allowed.
        jdbc.update("update workspace_invitations set status = 'REVOKED', responded_at = now() where id = ?", first);
        jdbc.update(insert, Ids.newId(), ws, "bee@example.com", random32(), owner);
    }

    @Test
    void invitationConstraints() {
        UUID owner = user();
        UUID ws = workspace(owner);
        String insert = """
                insert into workspace_invitations (id, workspace_id, email, role, token_hash, invited_by, expires_at)
                values (?, ?, ?, ?, ?, ?, now() + interval '7 days')""";
        assertThatThrownBy(() -> jdbc.update(insert, Ids.newId(), ws, "a@example.com", "OWNER", random32(), owner))
                .as("OWNER is never invitable").isInstanceOf(DataIntegrityViolationException.class);
        assertThatThrownBy(() -> jdbc.update(insert, Ids.newId(), ws, "b@example.com", "EDITOR", new byte[] {1, 2}, owner))
                .as("hash length").isInstanceOf(DataIntegrityViolationException.class);
        byte[] dup = random32();
        jdbc.update(insert, Ids.newId(), ws, "c@example.com", "EDITOR", dup, owner);
        assertThatThrownBy(() -> jdbc.update(insert, Ids.newId(), ws, "d@example.com", "EDITOR", dup, owner))
                .as("token hash unique").isInstanceOf(DataIntegrityViolationException.class);
        assertThatThrownBy(() -> jdbc.update(
                        "update workspace_invitations set status = 'ACCEPTED' where email = 'c@example.com'"))
                .as("answered invitations record when").isInstanceOf(DataIntegrityViolationException.class);
    }

    @Test
    void auditLogLinksToWorkspacesRecordsTraceIdAndStaysAppendOnly() throws Exception {
        UUID ws = workspace(user());
        UUID id = Ids.newId();
        jdbc.update("insert into audit_logs (id, workspace_id, action, trace_id) values (?, ?, 'workspace.created', 'trace-1')",
                id, ws);
        assertThat(jdbc.queryForObject("select trace_id from audit_logs where id = ?", String.class, id)).isEqualTo("trace-1");
        assertThatThrownBy(() -> jdbc.update("insert into audit_logs (id, workspace_id, action) values (?, ?, 'x')",
                        Ids.newId(), UUID.randomUUID()))
                .rootCause().hasMessageContaining("audit_logs_workspace_fk");
        assertThatThrownBy(() -> jdbc.update("update audit_logs set action = 'tampered' where id = ?", id))
                .rootCause().hasMessageContaining("permission denied for table audit_logs");
        try (Connection c = DriverManager.getConnection(syncspaceJdbcUrl(), "syncspace_migrator", MIGRATOR_PW);
                Statement s = c.createStatement()) {
            assertThatThrownBy(() -> s.executeUpdate("delete from audit_logs where id = '" + id + "'"))
                    .hasMessageContaining("append-only");
        }
    }

    @Test
    void appRoleCannotDropOrAlterTheNewTables() {
        assertThatThrownBy(() -> jdbc.execute("alter table workspaces drop constraint workspaces_status_chk"))
                .rootCause().hasMessageContaining("must be owner");
        assertThatThrownBy(() -> jdbc.execute("drop index workspace_memberships_one_owner_uq"))
                .rootCause().hasMessageContaining("must be owner");
    }

    @Test
    void jpaMappingRoundTripsPreferencesAndMemberships() {
        UUID owner = user();
        Workspace saved = tx.execute(s -> {
            Workspace w = Workspace.create("Acme", slug(), "Desc", "🚀", IconColor.TEAL, owner, Instant.now());
            w.changePreferences(new WorkspacePreferences(false, List.of("acme.com"), 14, WorkspaceRole.VIEWER), Instant.now());
            workspaces.save(w);
            memberships.save(WorkspaceMembership.join(w.getId(), owner, WorkspaceRole.OWNER, null, Instant.now()));
            return w;
        });
        Workspace loaded = workspaces.findById(saved.getId()).orElseThrow();
        assertThat(loaded.getPreferences()).isEqualTo(
                new WorkspacePreferences(false, List.of("acme.com"), 14, WorkspaceRole.VIEWER));
        assertThat(loaded.getIconEmoji()).isEqualTo("🚀");
        assertThat(loaded.getIconColor()).isEqualTo(IconColor.TEAL);
        assertThat(memberships.findRole(saved.getId(), owner)).contains(WorkspaceRole.OWNER);
        assertThat(memberships.countByWorkspace(saved.getId())).isEqualTo(1);
    }

    private static byte[] random32() {
        byte[] b = new byte[32];
        new java.security.SecureRandom().nextBytes(b);
        return b;
    }
}
