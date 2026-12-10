package com.syncspace;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.syncspace.common.id.Ids;
import com.syncspace.support.IntegrationTestBase;
import com.syncspace.user.domain.User;
import com.syncspace.user.domain.UserProfile;
import com.syncspace.user.repository.UserProfileRepository;
import com.syncspace.user.repository.UserRepository;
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

/** V2/V3 schema, role privileges and audit-log immutability, exercised as the real DB roles. */
class SchemaIntegrationTest extends IntegrationTestBase {

    @Autowired
    JdbcTemplate jdbc; // connected as syncspace_app

    @Autowired
    UserRepository users;

    @Autowired
    UserProfileRepository profiles;

    @Test
    void migrationsAppliedByMigratorRole() {
        List<String> rows = jdbc.queryForList(
                "select version || ':' || installed_by from flyway_schema_history where success order by installed_rank",
                String.class);
        assertThat(rows).startsWith("1:syncspace_migrator", "2:syncspace_migrator", "3:syncspace_migrator", "4:syncspace_migrator")
                .allMatch(r -> r.endsWith(":syncspace_migrator"));
        assertThat(jdbc.queryForObject("select current_user", String.class)).isEqualTo("syncspace_app");
    }

    @Test
    void emailIsCaseInsensitiveAndUnique() {
        Instant now = Instant.now();
        String email = "Case." + UUID.randomUUID() + "@Example.com";
        User u = users.saveAndFlush(User.register(email, "u" + Ids.newId().toString().substring(0, 8), "hash", now));
        profiles.saveAndFlush(UserProfile.create(u.getId(), "Case Test", now));

        assertThat(users.findActiveByEmail(email.toLowerCase())).map(User::getId).contains(u.getId());
        assertThat(users.findActiveByEmail(email.toUpperCase())).map(User::getId).contains(u.getId());
        assertThat(users.existsActiveByEmail(email.toLowerCase())).isTrue();
        assertThat(users.existsByUsername(u.getUsername().toUpperCase())).isTrue();
        assertThatThrownBy(() -> users.saveAndFlush(
                        User.register(email.toUpperCase(), "v" + Ids.newId().toString().substring(0, 8), "hash", now)))
                .isInstanceOf(DataIntegrityViolationException.class);
    }

    @Test
    void usernameFormatIsEnforcedByTheDatabase() {
        assertThatThrownBy(() -> users.saveAndFlush(
                        User.register("bad-" + UUID.randomUUID() + "@example.com", "no spaces!", "hash", Instant.now())))
                .isInstanceOf(DataIntegrityViolationException.class);
    }

    @Test
    void appRoleCanInsertButNeverUpdateOrDeleteAuditLogs() {
        UUID id = Ids.newId();
        jdbc.update("insert into audit_logs (id, action, metadata) values (?, 'test.event', '{}'::jsonb)", id);
        assertThat(jdbc.queryForObject("select count(*) from audit_logs where id = ?", Integer.class, id)).isEqualTo(1);

        assertThatThrownBy(() -> jdbc.update("update audit_logs set action = 'tampered' where id = ?", id))
                .rootCause().hasMessageContaining("permission denied for table audit_logs");
        assertThatThrownBy(() -> jdbc.update("delete from audit_logs where id = ?", id))
                .rootCause().hasMessageContaining("permission denied for table audit_logs");
    }

    @Test
    void triggerBlocksAuditMutationEvenForTheTableOwner() throws Exception {
        UUID id = Ids.newId();
        jdbc.update("insert into audit_logs (id, action, metadata) values (?, 'test.owner', '{}'::jsonb)", id);
        try (Connection c = DriverManager.getConnection(syncspaceJdbcUrl(), "syncspace_migrator", MIGRATOR_PW);
                Statement s = c.createStatement()) {
            assertThatThrownBy(() -> s.executeUpdate("update audit_logs set action = 'x' where id = '" + id + "'"))
                    .hasMessageContaining("append-only");
            assertThatThrownBy(() -> s.executeUpdate("delete from audit_logs where id = '" + id + "'"))
                    .hasMessageContaining("append-only");
        }
    }

    @Test
    void refreshTokenHashMustBe32Bytes() {
        assertThatThrownBy(() -> jdbc.update("""
                        insert into refresh_tokens (id, session_id, family_id, token_hash, expires_at)
                        values (?, ?, ?, ?, now())""", Ids.newId(), Ids.newId(), Ids.newId(), new byte[] {1, 2, 3}))
                .isInstanceOf(DataIntegrityViolationException.class);
    }

    @Test
    void collabRoleHasNoAccessToIdentityTables() throws Exception {
        try (Connection c = DriverManager.getConnection(syncspaceJdbcUrl(), "syncspace_collab", COLLAB_PW);
                Statement s = c.createStatement()) {
            assertThatThrownBy(() -> s.executeQuery("select * from users"))
                    .hasMessageContaining("permission denied");
        }
    }
}
