package com.syncspace.document;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.syncspace.common.id.Ids;
import com.syncspace.document.domain.Document;
import com.syncspace.document.domain.DocumentAccess;
import com.syncspace.document.domain.DocumentPermission;
import com.syncspace.document.domain.DocumentTree;
import com.syncspace.document.domain.DocumentVisibility;
import com.syncspace.document.domain.Positions;
import com.syncspace.document.repository.DocumentPermissionRepository;
import com.syncspace.document.repository.DocumentRepository;
import com.syncspace.support.IntegrationTestBase;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.orm.ObjectOptimisticLockingFailureException;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * V8 invariants enforced by the database itself, exercised with raw SQL as each role (the app as
 * {@code syncspace_app}, Hocuspocus as {@code syncspace_collab}) so the service layer can't mask a
 * missing constraint or privilege.
 */
class DocumentSchemaIntegrationTest extends IntegrationTestBase {

    @Autowired
    JdbcTemplate jdbc; // connected as syncspace_app

    @Autowired
    TransactionTemplate tx;

    @Autowired
    DocumentRepository documents;

    @Autowired
    DocumentPermissionRepository grants;

    private UUID user() {
        UUID id = Ids.newId();
        jdbc.update("insert into users (id, email, username, password_hash, status) values (?, ?, ?, 'x', 'ACTIVE')",
                id, "u" + id + "@example.com", "u" + id.toString().replace("-", "").substring(20));
        return id;
    }

    private UUID workspace(UUID owner) {
        UUID ws = Ids.newId();
        tx.executeWithoutResult(s -> {
            jdbc.update("insert into workspaces (id, name, slug, owner_id, created_by) values (?, 'W', ?, ?, ?)",
                    ws, "ws-" + ws.toString().substring(24), owner, owner);
            jdbc.update("insert into workspace_memberships (workspace_id, user_id, role) values (?, ?, 'OWNER')", ws, owner);
        });
        return ws;
    }

    private void member(UUID ws, UUID user, String role) {
        jdbc.update("insert into workspace_memberships (workspace_id, user_id, role) values (?, ?, ?)", ws, user, role);
    }

    private UUID doc(UUID ws, UUID owner, UUID parent) {
        return doc(ws, owner, parent, "V");
    }

    private UUID doc(UUID ws, UUID owner, UUID parent, String position) {
        UUID id = Ids.newId();
        jdbc.update("insert into documents (id, workspace_id, parent_id, title, owner_id, created_by, position)"
                + " values (?, ?, ?, 'Doc', ?, ?, ?)", id, ws, parent, owner, owner, position);
        return id;
    }

    private static Connection collab() throws SQLException {
        return DriverManager.getConnection(syncspaceJdbcUrl(), "syncspace_collab", COLLAB_PW);
    }

    private static int update(Connection c, String sql, Object... args) throws SQLException {
        try (PreparedStatement ps = c.prepareStatement(sql)) {
            for (int i = 0; i < args.length; i++) ps.setObject(i + 1, args[i]);
            return ps.executeUpdate();
        }
    }

    // ---- migration ----------------------------------------------------------------------------

    @Test
    void v8IsAppliedByTheMigrator() {
        assertThat(jdbc.queryForList("select installed_by from flyway_schema_history where version = '8' and success",
                String.class)).containsExactly("syncspace_migrator");
    }

    // ---- tree invariants ----------------------------------------------------------------------

    @Test
    void parentMustBeInTheSameWorkspace() {
        UUID owner = user();
        UUID wsA = workspace(owner);
        UUID wsB = workspace(owner);
        UUID inA = doc(wsA, owner, null);
        assertThatThrownBy(() -> doc(wsB, owner, inA))
                .isInstanceOf(DataIntegrityViolationException.class)
                .rootCause().hasMessageContaining("documents_parent_fk");
        // Same rule when moving an existing document.
        UUID inB = doc(wsB, owner, null);
        assertThatThrownBy(() -> jdbc.update("update documents set parent_id = ? where id = ?", inA, inB))
                .rootCause().hasMessageContaining("documents_parent_fk");
    }

    @Test
    void aDocumentCannotBeItsOwnParent() {
        UUID owner = user();
        UUID ws = workspace(owner);
        UUID d = doc(ws, owner, null);
        assertThatThrownBy(() -> jdbc.update("update documents set parent_id = id where id = ?", d))
                .rootCause().hasMessageContaining("documents_not_own_parent");
    }

    @Test
    void columnChecks() {
        UUID owner = user();
        UUID ws = workspace(owner);
        UUID d = doc(ws, owner, null);
        // Client-supplied ids must be UUIDv7.
        assertThatThrownBy(() -> jdbc.update("insert into documents (id, workspace_id, owner_id, created_by, position)"
                + " values (?, ?, ?, ?, 'V')", UUID.randomUUID(), ws, owner, owner))
                .rootCause().hasMessageContaining("documents_id_v7_chk");
        assertThatThrownBy(() -> jdbc.update("update documents set title = ' padded' where id = ?", d))
                .rootCause().hasMessageContaining("documents_title_chk");
        assertThatThrownBy(() -> jdbc.update("update documents set visibility = 'PUBLIC' where id = ?", d))
                .rootCause().hasMessageContaining("documents_visibility_chk");
        for (String bad : List.of("", "V0", "a-b", "é")) {
            assertThatThrownBy(() -> jdbc.update("update documents set position = ? where id = ?", bad, d))
                    .as(bad).rootCause().hasMessageContaining("documents_position_chk");
        }
        UUID child = doc(ws, owner, d);
        assertThatThrownBy(() -> jdbc.update("update documents set is_template = true where id = ?", child))
                .rootCause().hasMessageContaining("documents_template_chk");
    }

    @Test
    void trashStateIsAllOrNothing() {
        UUID owner = user();
        UUID ws = workspace(owner);
        UUID d = doc(ws, owner, null);
        assertThatThrownBy(() -> jdbc.update("update documents set deleted_at = now() where id = ?", d))
                .rootCause().hasMessageContaining("documents_trash_chk");
        assertThatThrownBy(() -> jdbc.update("update documents set deleted_at = now(), deleted_by = ?, trash_root_id = id,"
                + " purge_after = now() - interval '1 day' where id = ?", owner, d))
                .rootCause().hasMessageContaining("documents_trash_chk");
        assertThat(jdbc.update("update documents set deleted_at = now(), deleted_by = ?, trash_root_id = id,"
                + " purge_after = now() + interval '30 days' where id = ?", owner, d)).isOne();
    }

    /** Sibling order in SQL is byte order, the same as Java's — not the database's locale collation. */
    @Test
    void positionsSortByteWiseLikeJava() {
        UUID owner = user();
        UUID ws = workspace(owner);
        UUID parent = doc(ws, owner, null);
        List<String> keys = new ArrayList<>(List.of("a", "B", "Z", "b", "1", "A", "zz", "V", "aV"));
        for (String k : keys) doc(ws, owner, parent, k);
        keys.sort(String::compareTo);
        assertThat(jdbc.queryForList("select position from documents where parent_id = ? order by position",
                String.class, parent)).containsExactlyElementsOf(keys);
    }

    @Test
    void ancestorQueryWalksTheChainAndIsBoundedEvenOnACorruptedCycle() {
        UUID owner = user();
        UUID ws = workspace(owner);
        UUID a = doc(ws, owner, null);
        UUID b = doc(ws, owner, a);
        UUID c = doc(ws, owner, b);
        UUID d = doc(ws, owner, c);
        assertThat(documents.ancestorIds(ws, d, DocumentTree.MAX_DEPTH)).containsExactly(c, b, a);
        assertThat(documents.ancestorIds(ws, a, DocumentTree.MAX_DEPTH)).isEmpty();
        assertThat(documents.subtreeHeight(ws, a, DocumentTree.MAX_DEPTH)).isEqualTo(3);
        assertThat(documents.subtreeHeight(ws, d, DocumentTree.MAX_DEPTH)).isZero();
        // Scoped by workspace: another workspace's id resolves to nothing.
        UUID other = workspace(owner);
        assertThat(documents.ancestorIds(other, d, DocumentTree.MAX_DEPTH)).isEmpty();
        assertThat(documents.findInWorkspace(other, d)).isEmpty();
        assertThat(documents.findInWorkspace(ws, d)).isPresent();
        // The service prevents cycles; if one ever existed, the queries still terminate.
        jdbc.update("update documents set parent_id = ? where id = ?", d, a);
        assertThat(documents.ancestorIds(ws, d, DocumentTree.MAX_DEPTH)).hasSize(DocumentTree.MAX_DEPTH);
        assertThat(documents.subtreeHeight(ws, a, DocumentTree.MAX_DEPTH)).isEqualTo(DocumentTree.MAX_DEPTH);
    }

    // ---- grants ---------------------------------------------------------------------------------

    @Test
    void grantsOnlyForMembersOfTheDocumentsWorkspaceAndTheyGoWithTheMembership() {
        UUID owner = user();
        UUID ws = workspace(owner);
        UUID d = doc(ws, owner, null);
        UUID outsider = user();
        assertThatThrownBy(() -> jdbc.update("insert into document_permissions (document_id, workspace_id, user_id,"
                + " access, granted_by) values (?, ?, ?, 'VIEW', ?)", d, ws, outsider, owner))
                .rootCause().hasMessageContaining("document_permissions_member_fk");
        // A member of another workspace can't be granted by naming their workspace instead.
        UUID otherWs = workspace(outsider);
        assertThatThrownBy(() -> jdbc.update("insert into document_permissions (document_id, workspace_id, user_id,"
                + " access, granted_by) values (?, ?, ?, 'VIEW', ?)", d, otherWs, outsider, owner))
                .rootCause().hasMessageContaining("document_permissions_document_fk");

        UUID colleague = user();
        member(ws, colleague, "EDITOR");
        assertThatThrownBy(() -> jdbc.update("insert into document_permissions (document_id, workspace_id, user_id,"
                + " access, granted_by) values (?, ?, ?, 'MANAGE', ?)", d, ws, colleague, owner))
                .rootCause().hasMessageContaining("document_permissions_access_chk");
        grants.saveAndFlush(DocumentPermission.grant(ws, d, colleague, DocumentAccess.EDIT, owner, Instant.now()));
        assertThat(grants.findAccess(d, colleague)).contains(DocumentAccess.EDIT);

        // Removing the member removes the grant: nothing to clean up, nothing left to leak.
        jdbc.update("delete from workspace_memberships where workspace_id = ? and user_id = ?", ws, colleague);
        assertThat(grants.findAccess(d, colleague)).isEmpty();
    }

    // ---- JPA mapping ----------------------------------------------------------------------------

    @Test
    void entityRoundTripAndOptimisticLocking() {
        UUID owner = user();
        UUID ws = workspace(owner);
        Instant now = Instant.now().truncatedTo(ChronoUnit.MICROS);
        UUID id = Ids.newId();
        Document created = Document.create(id, ws, null, owner, " Plan ", DocumentVisibility.PRIVATE, false,
                Positions.first(), now);
        documents.saveAndFlush(created);
        Document loaded = documents.findInWorkspace(ws, id).orElseThrow();
        assertThat(loaded.getTitle()).isEqualTo("Plan");
        assertThat(loaded.getVisibility()).isEqualTo(DocumentVisibility.PRIVATE);
        assertThat(loaded.getCreatedAt()).isEqualTo(now);
        assertThat(loaded.facts().ownerId()).isEqualTo(owner);

        Document first = documents.findById(id).orElseThrow();
        Document stale = documents.findById(id).orElseThrow();
        first.rename("One", owner, now);
        documents.saveAndFlush(first);
        stale.rename("Two", owner, now);
        assertThatThrownBy(() -> documents.saveAndFlush(stale)).isInstanceOf(ObjectOptimisticLockingFailureException.class);
    }

    // ---- V9 document_visits ---------------------------------------------------------------------

    @Test
    void v9IsAppliedByTheMigrator() {
        assertThat(jdbc.queryForList("select installed_by from flyway_schema_history where version = '9' and success",
                String.class)).containsExactly("syncspace_migrator");
    }

    @Test
    void visitsBelongToMembersAndGoWithTheDocumentOrTheMembership() {
        UUID owner = user();
        UUID member = user();
        UUID stranger = user();
        UUID ws = workspace(owner);
        UUID otherWs = workspace(stranger);
        member(ws, member, "EDITOR");
        UUID d1 = doc(ws, owner, null);
        UUID d2 = doc(ws, owner, null);
        String visit = "insert into document_visits (user_id, document_id, workspace_id) values (?, ?, ?)";
        jdbc.update(visit, owner, d1, ws);
        jdbc.update(visit, member, d1, ws);
        jdbc.update(visit, member, d2, ws);
        // Only members of the document's own workspace.
        assertThatThrownBy(() -> jdbc.update(visit, stranger, d1, ws)).isInstanceOf(DataIntegrityViolationException.class);
        assertThatThrownBy(() -> jdbc.update(visit, stranger, d1, otherWs))
                .isInstanceOf(DataIntegrityViolationException.class);
        String count = "select count(*) from document_visits where workspace_id = ?";
        jdbc.update("delete from documents where id = ?", d2);
        assertThat(jdbc.queryForObject(count, Integer.class, ws)).isEqualTo(2);
        jdbc.update("delete from workspace_memberships where workspace_id = ? and user_id = ?", ws, member);
        assertThat(jdbc.queryForObject(count, Integer.class, ws)).isEqualTo(1);
    }

    @Test
    void collabRoleCannotReadVisits() throws Exception {
        try (Connection c = collab(); Statement s = c.createStatement()) {
            assertThatThrownBy(() -> s.executeQuery("select count(*) from document_visits"))
                    .hasMessageContaining("permission denied");
        }
    }

    // ---- roles ----------------------------------------------------------------------------------

    @Test
    void appRoleHasNoAccessToYjsState() {
        UUID owner = user();
        UUID ws = workspace(owner);
        UUID d = doc(ws, owner, null);
        for (String sql : List.of(
                "select count(*) from document_snapshots",
                "select count(*) from document_updates",
                "insert into document_snapshots (document_id, state, state_vector) values ('" + d + "', '\\x01', '\\x01')",
                "insert into document_updates (document_id, \"update\") values ('" + d + "', '\\x01')",
                "delete from document_updates",
                "select nextval('document_updates_seq_seq')")) {
            assertThatThrownBy(() -> jdbc.execute(sql)).as(sql).rootCause().hasMessageContaining("permission denied");
        }
    }

    @Test
    void collabRoleReadsOnlyIdentifyingColumnsAndOwnsYjsState() throws Exception {
        UUID owner = user();
        UUID ws = workspace(owner);
        UUID d = doc(ws, owner, null);
        try (Connection c = collab()) {
            try (PreparedStatement ps = c.prepareStatement(
                    "select id, workspace_id, deleted_at from documents where id = ?")) {
                ps.setObject(1, d);
                try (ResultSet rs = ps.executeQuery()) {
                    assertThat(rs.next()).isTrue();
                    assertThat(rs.getObject(2)).isEqualTo(ws);
                }
            }
            // Never titles, owners, visibility, grants or anything else.
            for (String sql : List.of(
                    "select title from documents",
                    "select owner_id from documents",
                    "select visibility from documents",
                    "select * from documents",
                    "select * from document_permissions",
                    "select * from workspace_memberships",
                    "select * from users",
                    "update documents set deleted_at = now()",
                    "delete from documents",
                    "insert into documents (id, workspace_id, owner_id, created_by, position) values ('" + Ids.newId()
                            + "', '" + ws + "', '" + owner + "', '" + owner + "', 'V')")) {
                assertThatThrownBy(() -> update(c, sql)).as(sql).hasMessageContaining("permission denied");
            }
            // Full control of the Yjs tables: append updates, compact into a snapshot, trim the log.
            update(c, "insert into document_updates (document_id, \"update\") values (?, ?)", d, new byte[] {1, 2});
            update(c, "insert into document_updates (document_id, \"update\") values (?, ?)", d, new byte[] {3});
            long lastSeq;
            try (PreparedStatement ps = c.prepareStatement("select max(seq) from document_updates where document_id = ?")) {
                ps.setObject(1, d);
                try (ResultSet rs = ps.executeQuery()) {
                    rs.next();
                    lastSeq = rs.getLong(1);
                }
            }
            update(c, "insert into document_snapshots (document_id, state, state_vector, last_seq) values (?, ?, ?, ?)",
                    d, new byte[] {9}, new byte[] {8}, lastSeq);
            update(c, "update document_snapshots set last_seq = ? where document_id = ?", lastSeq, d);
            assertThat(update(c, "delete from document_updates where document_id = ? and seq <= ?", d, lastSeq))
                    .isEqualTo(2);
            // The FK still holds for the collab role: no state for a document that doesn't exist.
            assertThatThrownBy(() -> update(c, "insert into document_updates (document_id, \"update\") values (?, ?)",
                    Ids.newId(), new byte[] {1})).hasMessageContaining("document_updates_document_id_fkey");
            assertThatThrownBy(() -> update(c, "insert into document_updates (document_id, \"update\") values (?, ?)",
                    d, new byte[0])).hasMessageContaining("document_updates_size_chk");
        }
    }

    /** Purging a document as the app role removes its Yjs state too, though the app can't touch it directly. */
    @Test
    void purgingADocumentCascadesToItsYjsState() throws Exception {
        UUID owner = user();
        UUID ws = workspace(owner);
        UUID parent = doc(ws, owner, null);
        UUID child = doc(ws, owner, parent);
        try (Connection c = collab()) {
            for (UUID id : List.of(parent, child)) {
                update(c, "insert into document_updates (document_id, \"update\") values (?, ?)", id, new byte[] {1});
                update(c, "insert into document_snapshots (document_id, state, state_vector) values (?, ?, ?)",
                        id, new byte[] {1}, new byte[] {1});
            }
        }
        // A parent can't be purged out from under a child...
        assertThatThrownBy(() -> jdbc.update("delete from documents where id = ?", parent))
                .rootCause().hasMessageContaining("documents_parent_fk");
        // ...but a trashed subtree goes in one statement, with its state.
        assertThat(jdbc.update("delete from documents where id in (?, ?)", parent, child)).isEqualTo(2);
        try (Connection c = collab(); PreparedStatement ps = c.prepareStatement(
                "select (select count(*) from document_updates where document_id in (?, ?))"
                        + " + (select count(*) from document_snapshots where document_id in (?, ?))")) {
            ps.setObject(1, parent);
            ps.setObject(2, child);
            ps.setObject(3, parent);
            ps.setObject(4, child);
            try (ResultSet rs = ps.executeQuery()) {
                rs.next();
                assertThat(rs.getLong(1)).isZero();
            }
        }
    }
}
