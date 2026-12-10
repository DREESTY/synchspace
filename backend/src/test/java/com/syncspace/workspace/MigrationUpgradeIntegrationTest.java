package com.syncspace.workspace;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.syncspace.common.id.Ids;
import com.syncspace.support.IntegrationTestBase;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.ResultSet;
import java.sql.Statement;
import java.util.UUID;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.Test;

/**
 * Phase 3 migrations applied to an existing Phase 2 database (V1–V3 with data in it), in a
 * separate database set up exactly like Compose's init script does.
 */
class MigrationUpgradeIntegrationTest extends IntegrationTestBase {

    private static final String DB = "syncspace_upgrade";

    private static String url(String db) {
        return "jdbc:postgresql://" + POSTGRES.getHost() + ":" + POSTGRES.getMappedPort(5432) + "/" + db;
    }

    private static Connection superuser(String db) throws Exception {
        return DriverManager.getConnection(url(db), "postgres", "postgres_test_pw");
    }

    @Test
    void phase2DatabaseUpgradesCleanlyAndKeepsItsData() throws Exception {
        try (Connection c = superuser("postgres"); Statement s = c.createStatement()) {
            s.execute("drop database if exists " + DB);
            s.execute("create database " + DB + " owner syncspace_migrator");
            s.execute("grant connect on database " + DB + " to syncspace_app, syncspace_collab");
        }
        try (Connection c = superuser(DB); Statement s = c.createStatement()) {
            s.execute("alter schema public owner to syncspace_migrator");
            s.execute("revoke create on schema public from public");
            s.execute("grant usage on schema public to syncspace_app, syncspace_collab");
            s.execute("alter default privileges for role syncspace_migrator in schema public "
                    + "grant select, insert, update, delete on tables to syncspace_app");
            s.execute("alter default privileges for role syncspace_migrator in schema public "
                    + "grant usage, select on sequences to syncspace_app");
        }

        Flyway.configure().dataSource(url(DB), "syncspace_migrator", MIGRATOR_PW)
                .locations("classpath:db/migration").target("3").load().migrate();

        UUID user = Ids.newId();
        UUID audit = Ids.newId();
        UUID session = Ids.newId();
        UUID family = Ids.newId();
        UUID rotatedToken = Ids.newId();
        UUID liveToken = Ids.newId();
        try (Connection c = DriverManager.getConnection(url(DB), "syncspace_app", APP_PW); Statement s = c.createStatement()) {
            s.executeUpdate("insert into users (id, email, username, password_hash, status) values ('" + user
                    + "', 'old@example.com', 'old_user', 'x', 'ACTIVE')");
            s.executeUpdate("insert into user_profiles (user_id, full_name) values ('" + user + "', 'Old User')");
            s.executeUpdate("insert into audit_logs (id, actor_id, action, metadata) values ('" + audit + "', '" + user
                    + "', 'auth.login.succeeded', '{\"k\":1}'::jsonb)");
            // A signed-in Phase 2 user: one rotated and one live refresh token (V7 adds columns here).
            s.executeUpdate("insert into user_sessions (id, user_id, remember_me) values ('" + session + "', '" + user
                    + "', true)");
            s.executeUpdate("insert into refresh_tokens (id, session_id, family_id, token_hash, expires_at, rotated_at,"
                    + " replaced_by_id) values ('" + rotatedToken + "', '" + session + "', '" + family
                    + "', sha256('old'::bytea), now() + interval '30 days', now(), '" + liveToken + "')");
            s.executeUpdate("insert into refresh_tokens (id, session_id, family_id, token_hash, expires_at) values ('"
                    + liveToken + "', '" + session + "', '" + family + "', sha256('live'::bytea), now() + interval '30 days')");
        }

        var result = Flyway.configure().dataSource(url(DB), "syncspace_migrator", MIGRATOR_PW)
                .locations("classpath:db/migration").load().migrate();
        assertThat(result.success).isTrue();
        assertThat(result.migrationsExecuted).isGreaterThanOrEqualTo(1);

        try (Connection c = DriverManager.getConnection(url(DB), "syncspace_app", APP_PW); Statement s = c.createStatement()) {
            try (ResultSet rs = s.executeQuery("select action, metadata->>'k', workspace_id, trace_id from audit_logs where id = '"
                    + audit + "'")) {
                assertThat(rs.next()).isTrue();
                assertThat(rs.getString(1)).isEqualTo("auth.login.succeeded");
                assertThat(rs.getString(2)).isEqualTo("1");
                assertThat(rs.getString(3)).isNull();
                assertThat(rs.getString(4)).isNull();
            }
            try (ResultSet rs = s.executeQuery("select last_workspace_id, full_name from user_profiles where user_id = '" + user + "'")) {
                assertThat(rs.next()).isTrue();
                assertThat(rs.getString(1)).isNull();
                assertThat(rs.getString(2)).isEqualTo("Old User");
            }
            // Existing refresh tokens survive V7 with no retry state: an old rotated token can't be retried.
            try (ResultSet rs = s.executeQuery("select count(*), count(successor_sealed), count(rotation_csrf_hash),"
                    + " count(rotated_at) from refresh_tokens where family_id = '" + family + "'")) {
                assertThat(rs.next()).isTrue();
                assertThat(rs.getInt(1)).isEqualTo(2);
                assertThat(rs.getInt(2)).isZero();
                assertThat(rs.getInt(3)).isZero();
                assertThat(rs.getInt(4)).isEqualTo(1);
            }
            // The pre-existing user can own a workspace in the upgraded schema, and the app role has DML on it.
            c.setAutoCommit(false);
            UUID ws = Ids.newId();
            s.executeUpdate("insert into workspaces (id, name, slug, owner_id, created_by) values ('" + ws
                    + "', 'Upgraded', 'upgraded', '" + user + "', '" + user + "')");
            s.executeUpdate("insert into workspace_memberships (workspace_id, user_id, role) values ('" + ws + "', '"
                    + user + "', 'OWNER')");
            c.commit();
            // Audit protections from V3 survived V4.
            assertThatThrownBy(() -> s.executeUpdate("update audit_logs set action = 'x' where id = '" + audit + "'"))
                    .hasMessageContaining("permission denied");
            c.rollback();
        }
        try (Connection c = DriverManager.getConnection(url(DB), "syncspace_migrator", MIGRATOR_PW);
                Statement s = c.createStatement()) {
            assertThatThrownBy(() -> s.executeUpdate("delete from audit_logs where id = '" + audit + "'"))
                    .hasMessageContaining("append-only");
        }
    }
}
