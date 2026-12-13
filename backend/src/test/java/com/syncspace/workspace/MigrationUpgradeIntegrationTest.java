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
 * Later migrations applied to existing databases with data in them (Phase 2 → latest, Phase 3 →
 * latest), each in a separate database set up exactly like Compose's init script does.
 */
class MigrationUpgradeIntegrationTest extends IntegrationTestBase {

    private static final String DB = "syncspace_upgrade";

    private static String url(String db) {
        return "jdbc:postgresql://" + POSTGRES.getHost() + ":" + POSTGRES.getMappedPort(5432) + "/" + db;
    }

    private static Connection superuser(String db) throws Exception {
        return DriverManager.getConnection(url(db), "postgres", "postgres_test_pw");
    }

    /** A fresh database set up exactly like infra/postgres/init/01-roles.sh does. */
    private static void createDatabase(String db) throws Exception {
        try (Connection c = superuser("postgres"); Statement s = c.createStatement()) {
            s.execute("drop database if exists " + db);
            s.execute("create database " + db + " owner syncspace_migrator");
            s.execute("grant connect on database " + db + " to syncspace_app, syncspace_collab");
        }
        try (Connection c = superuser(db); Statement s = c.createStatement()) {
            s.execute("alter schema public owner to syncspace_migrator");
            s.execute("revoke create on schema public from public");
            s.execute("grant usage on schema public to syncspace_app, syncspace_collab");
            s.execute("alter default privileges for role syncspace_migrator in schema public "
                    + "grant select, insert, update, delete on tables to syncspace_app");
            s.execute("alter default privileges for role syncspace_migrator in schema public "
                    + "grant usage, select on sequences to syncspace_app");
        }
    }

    @Test
    void phase2DatabaseUpgradesCleanlyAndKeepsItsData() throws Exception {
        createDatabase(DB);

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

    /**
     * Phase 4's V8 applied to a Phase 3 database (V1–V7) holding workspaces and members: the data
     * survives, documents can be created in existing workspaces, and the role split holds.
     */
    @Test
    void phase3DatabaseUpgradesToDocuments() throws Exception {
        String db = "syncspace_upgrade_v8";
        createDatabase(db);
        Flyway.configure().dataSource(url(db), "syncspace_migrator", MIGRATOR_PW)
                .locations("classpath:db/migration").target("7").load().migrate();

        UUID owner = Ids.newId();
        UUID editor = Ids.newId();
        UUID ws = Ids.newId();
        try (Connection c = DriverManager.getConnection(url(db), "syncspace_app", APP_PW); Statement s = c.createStatement()) {
            c.setAutoCommit(false);
            for (UUID u : new UUID[] {owner, editor}) {
                s.executeUpdate("insert into users (id, email, username, password_hash, status) values ('" + u + "', '"
                        + u + "@example.com', 'u" + u.toString().replace("-", "").substring(20) + "', 'x', 'ACTIVE')");
            }
            s.executeUpdate("insert into workspaces (id, name, slug, owner_id, created_by) values ('" + ws
                    + "', 'Phase three', 'phase-three', '" + owner + "', '" + owner + "')");
            s.executeUpdate("insert into workspace_memberships (workspace_id, user_id, role) values ('" + ws + "', '"
                    + owner + "', 'OWNER'), ('" + ws + "', '" + editor + "', 'EDITOR')");
            c.commit();
        }

        var result = Flyway.configure().dataSource(url(db), "syncspace_migrator", MIGRATOR_PW)
                .locations("classpath:db/migration").load().migrate();
        assertThat(result.success).isTrue();
        // V8 documents, V9 visits, V10 attachments, V11 content sources
        assertThat(result.targetSchemaVersion).isEqualTo("11");

        UUID doc = Ids.newId();
        try (Connection c = DriverManager.getConnection(url(db), "syncspace_app", APP_PW); Statement s = c.createStatement()) {
            try (ResultSet rs = s.executeQuery("select count(*) from workspace_memberships where workspace_id = '" + ws + "'")) {
                rs.next();
                assertThat(rs.getInt(1)).isEqualTo(2);
            }
            s.executeUpdate("insert into documents (id, workspace_id, title, owner_id, created_by, visibility, position)"
                    + " values ('" + doc + "', '" + ws + "', 'First page', '" + owner + "', '" + owner + "', 'PRIVATE', 'V')");
            s.executeUpdate("insert into document_permissions (document_id, workspace_id, user_id, access, granted_by)"
                    + " values ('" + doc + "', '" + ws + "', '" + editor + "', 'EDIT', '" + owner + "')");
            assertThatThrownBy(() -> s.executeQuery("select * from document_snapshots"))
                    .hasMessageContaining("permission denied");
        }
        try (Connection c = DriverManager.getConnection(url(db), "syncspace_collab", COLLAB_PW);
                Statement s = c.createStatement()) {
            try (ResultSet rs = s.executeQuery("select workspace_id from documents where id = '" + doc + "'")) {
                assertThat(rs.next()).isTrue();
                assertThat(rs.getString(1)).isEqualTo(ws.toString());
            }
            assertThatThrownBy(() -> s.executeQuery("select title from documents"))
                    .hasMessageContaining("permission denied");
            s.executeUpdate("insert into document_updates (document_id, \"update\") values ('" + doc + "', '\\x01')");
        }
    }

    /**
     * Phase 4's V10 applied to an M6 database (V1–V9) with a pending avatar upload and a page: the
     * avatar upload stays valid, attachment uploads and attachments work for the app role, deleting
     * an attachment queues its object, and the collab role can't see any of it.
     */
    @Test
    void m6DatabaseUpgradesToAttachments() throws Exception {
        String db = "syncspace_upgrade_v10";
        createDatabase(db);
        Flyway.configure().dataSource(url(db), "syncspace_migrator", MIGRATOR_PW)
                .locations("classpath:db/migration").target("9").load().migrate();

        UUID owner = Ids.newId();
        UUID ws = Ids.newId();
        UUID doc = Ids.newId();
        UUID avatarUpload = Ids.newId();
        try (Connection c = DriverManager.getConnection(url(db), "syncspace_app", APP_PW); Statement s = c.createStatement()) {
            c.setAutoCommit(false);
            s.executeUpdate("insert into users (id, email, username, password_hash, status) values ('" + owner + "', '"
                    + owner + "@example.com', 'u" + owner.toString().replace("-", "").substring(20) + "', 'x', 'ACTIVE')");
            s.executeUpdate("insert into workspaces (id, name, slug, owner_id, created_by) values ('" + ws
                    + "', 'Phase four', 'phase-four', '" + owner + "', '" + owner + "')");
            s.executeUpdate("insert into workspace_memberships (workspace_id, user_id, role) values ('" + ws + "', '"
                    + owner + "', 'OWNER')");
            s.executeUpdate("insert into documents (id, workspace_id, title, owner_id, created_by, visibility, position)"
                    + " values ('" + doc + "', '" + ws + "', 'Page', '" + owner + "', '" + owner + "', 'WORKSPACE', 'V')");
            s.executeUpdate("insert into storage_uploads (id, purpose, workspace_id, object_key, content_type, declared_size,"
                    + " created_by, expires_at) values ('" + avatarUpload + "', 'WORKSPACE_AVATAR', '" + ws
                    + "', 'ws/" + ws + "/avatar/a', 'image/png', 10, '" + owner + "', now() + interval '1 hour')");
            c.commit();
        }

        var result = Flyway.configure().dataSource(url(db), "syncspace_migrator", MIGRATOR_PW)
                .locations("classpath:db/migration").load().migrate();
        assertThat(result.success).isTrue();
        assertThat(result.targetSchemaVersion).isEqualTo("11"); // V10 attachments, V11 content sources

        UUID upload = Ids.newId();
        UUID att = Ids.newId();
        String key = "ws/" + ws + "/att/" + Ids.newId();
        try (Connection c = DriverManager.getConnection(url(db), "syncspace_app", APP_PW); Statement s = c.createStatement()) {
            try (ResultSet rs = s.executeQuery("select purpose from storage_uploads where id = '" + avatarUpload + "'")) {
                assertThat(rs.next()).isTrue();
                assertThat(rs.getString(1)).isEqualTo("WORKSPACE_AVATAR");
            }
            s.executeUpdate("insert into storage_uploads (id, purpose, workspace_id, document_id, filename, object_key,"
                    + " content_type, declared_size, created_by, expires_at) values ('" + upload + "', 'DOCUMENT_ATTACHMENT', '"
                    + ws + "', '" + doc + "', 'report.pdf', '" + key + "', 'application/pdf', 598, '" + owner
                    + "', now() + interval '1 hour')");
            // An attachment upload needs its page and name.
            assertThatThrownBy(() -> s.executeUpdate("insert into storage_uploads (id, purpose, workspace_id, object_key,"
                    + " content_type, declared_size, created_by, expires_at) values ('" + Ids.newId()
                    + "', 'DOCUMENT_ATTACHMENT', '" + ws + "', 'k2', 'application/pdf', 1, '" + owner + "', now())"))
                    .hasMessageContaining("storage_uploads_attachment_chk");
            s.executeUpdate("insert into attachments (id, workspace_id, document_id, upload_id, uploader_id, object_key,"
                    + " filename, mime_type, size_bytes, sha256) values ('" + att + "', '" + ws + "', '" + doc + "', '"
                    + upload + "', '" + owner + "', '" + key + "', 'report.pdf', 'application/pdf', 598, '"
                    + "a".repeat(64) + "')");
            s.executeUpdate("delete from attachments where id = '" + att + "'");
            try (ResultSet rs = s.executeQuery("select object_key from storage_deletions")) {
                assertThat(rs.next()).isTrue();
                assertThat(rs.getString(1)).isEqualTo(key);
                assertThat(rs.next()).isFalse();
            }
        }
        try (Connection c = DriverManager.getConnection(url(db), "syncspace_collab", COLLAB_PW);
                Statement s = c.createStatement()) {
            assertThatThrownBy(() -> s.executeQuery("select * from attachments"))
                    .hasMessageContaining("permission denied");
        }
    }

    /**
     * Phase 4's V11 applied to an M7 database (V1–V10) with a page and an attachment: both are kept
     * as they were (no content source), the source columns only accept consistent values, an
     * attachment copy can be recorded once per page, and the legacy-content backups are the collab
     * role's alone.
     */
    @Test
    void m7DatabaseUpgradesToContentSources() throws Exception {
        String db = "syncspace_upgrade_v11";
        createDatabase(db);
        Flyway.configure().dataSource(url(db), "syncspace_migrator", MIGRATOR_PW)
                .locations("classpath:db/migration").target("10").load().migrate();

        UUID owner = Ids.newId();
        UUID ws = Ids.newId();
        UUID doc = Ids.newId();
        UUID upload = Ids.newId();
        UUID att = Ids.newId();
        try (Connection c = DriverManager.getConnection(url(db), "syncspace_app", APP_PW); Statement s = c.createStatement()) {
            c.setAutoCommit(false);
            s.executeUpdate("insert into users (id, email, username, password_hash, status) values ('" + owner + "', '"
                    + owner + "@example.com', 'u" + owner.toString().replace("-", "").substring(20) + "', 'x', 'ACTIVE')");
            s.executeUpdate("insert into workspaces (id, name, slug, owner_id, created_by) values ('" + ws
                    + "', 'M7', 'm-seven', '" + owner + "', '" + owner + "')");
            s.executeUpdate("insert into workspace_memberships (workspace_id, user_id, role) values ('" + ws + "', '"
                    + owner + "', 'OWNER')");
            s.executeUpdate("insert into documents (id, workspace_id, title, owner_id, created_by, visibility, position)"
                    + " values ('" + doc + "', '" + ws + "', 'Old page', '" + owner + "', '" + owner + "', 'WORKSPACE', 'V')");
            s.executeUpdate("insert into attachments (id, workspace_id, document_id, upload_id, uploader_id, object_key,"
                    + " filename, mime_type, size_bytes, sha256) values ('" + att + "', '" + ws + "', '" + doc + "', '"
                    + upload + "', '" + owner + "', 'ws/" + ws + "/att/a', 'a.pdf', 'application/pdf', 5, '"
                    + "a".repeat(64) + "')");
            c.commit();
        }

        var result = Flyway.configure().dataSource(url(db), "syncspace_migrator", MIGRATOR_PW)
                .locations("classpath:db/migration").load().migrate();
        assertThat(result.success).isTrue();
        assertThat(result.targetSchemaVersion).isEqualTo("11");

        try (Connection c = DriverManager.getConnection(url(db), "syncspace_app", APP_PW); Statement s = c.createStatement()) {
            try (ResultSet rs = s.executeQuery("select title, content_source_type, content_source_id, content_source_key"
                    + " from documents where id = '" + doc + "'")) {
                assertThat(rs.next()).isTrue();
                assertThat(rs.getString(1)).isEqualTo("Old page");
                assertThat(rs.getString(2)).isNull();
                assertThat(rs.getString(3)).isNull();
                assertThat(rs.getString(4)).isNull();
            }
            try (ResultSet rs = s.executeQuery("select source_attachment_id, object_key from attachments where id = '" + att + "'")) {
                assertThat(rs.next()).isTrue();
                assertThat(rs.getString(1)).isNull();
                assertThat(rs.getString(2)).isEqualTo("ws/" + ws + "/att/a");
            }
            String insert = "insert into documents (id, workspace_id, title, owner_id, created_by, visibility, position,"
                    + " content_source_type, content_source_id, content_source_key) values ('%s', '" + ws + "', 'New', '"
                    + owner + "', '" + owner + "', 'WORKSPACE', 'W', %s)";
            // Consistent sources are accepted…
            s.executeUpdate(insert.formatted(Ids.newId(), "'BUILT_IN_TEMPLATE', null, 'meeting-notes'"));
            UUID copy = Ids.newId();
            s.executeUpdate(insert.formatted(copy, "'DUPLICATE', '" + doc + "', null"));
            // …inconsistent ones are not.
            for (String bad : new String[] {"'BUILT_IN_TEMPLATE', '" + doc + "', 'meeting-notes'",
                    "'BUILT_IN_TEMPLATE', null, null", "'TEMPLATE', null, null", "'DUPLICATE', '" + doc + "', 'k'",
                    "'OTHER', '" + doc + "', null", "null, '" + doc + "', null"}) {
                assertThatThrownBy(() -> s.executeUpdate(insert.formatted(Ids.newId(), bad)))
                        .as(bad).hasMessageContaining("documents_content_source_chk");
            }
            UUID self = Ids.newId();
            assertThatThrownBy(() -> s.executeUpdate(insert.formatted(self, "'DUPLICATE', '" + self + "', null")))
                    .hasMessageContaining("documents_content_source_chk");
            // A file is copied to a page at most once.
            String copyFile = "insert into attachments (id, workspace_id, document_id, upload_id, uploader_id, object_key,"
                    + " filename, mime_type, size_bytes, sha256, source_attachment_id) values ('%s', '" + ws + "', '"
                    + copy + "', '%s', '" + owner + "', '%s', 'a.pdf', 'application/pdf', 5, '" + "a".repeat(64)
                    + "', '" + att + "')";
            s.executeUpdate(copyFile.formatted(Ids.newId(), Ids.newId(), "ws/" + ws + "/att/b"));
            assertThatThrownBy(() -> s.executeUpdate(copyFile.formatted(Ids.newId(), Ids.newId(), "ws/" + ws + "/att/c")))
                    .hasMessageContaining("attachments_copy_uq");
            // Legacy-content backups: not the application's.
            assertThatThrownBy(() -> s.executeQuery("select * from document_content_backups"))
                    .hasMessageContaining("permission denied");
        }
        try (Connection c = DriverManager.getConnection(url(db), "syncspace_collab", COLLAB_PW);
                Statement s = c.createStatement()) {
            s.executeUpdate("insert into document_content_backups (document_id, state, problems) values ('" + doc
                    + "', '\\x01', '{\"unknown-node\": 1}')");
            try (ResultSet rs = s.executeQuery("select problems::text from document_content_backups")) {
                assertThat(rs.next()).isTrue();
                assertThat(rs.getString(1)).contains("unknown-node");
            }
            // Insert and read only: a backup can't be changed or removed by the collab server.
            assertThatThrownBy(() -> s.executeUpdate("delete from document_content_backups"))
                    .hasMessageContaining("permission denied");
            assertThatThrownBy(() -> s.executeUpdate("update document_content_backups set state = ''"))
                    .hasMessageContaining("permission denied");
            // Still no access to the application's tables, nor to the new source columns.
            assertThatThrownBy(() -> s.executeQuery("select content_source_id from documents"))
                    .hasMessageContaining("permission denied");
        }
    }
}
