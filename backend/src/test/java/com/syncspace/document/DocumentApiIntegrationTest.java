package com.syncspace.document;

import static org.assertj.core.api.Assertions.assertThat;

import com.syncspace.common.id.Ids;
import com.syncspace.document.domain.DocumentTree;
import com.syncspace.document.service.DocumentMaintenance;
import com.syncspace.document.service.DocumentService;
import com.syncspace.support.AuthTestClient.Res;
import com.syncspace.workspace.service.WorkspaceMaintenance;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;

/** The document tree through the real API: create, list, rename, move, trash, restore, purge, recent, audit. */
class DocumentApiIntegrationTest extends DocumentApiTestBase {

    @Autowired DocumentMaintenance documentMaintenance;
    @Autowired WorkspaceMaintenance workspaceMaintenance;

    // ---- create -------------------------------------------------------------------------------

    @Test
    void nestedPagesAreCreatedInOrderWithPathAndChildFlags() {
        Actor owner = actor("Olive Owner");
        UUID ws = newWorkspace(owner, "Docs");
        UUID guide = create(owner, ws, null, "  Guide  ");
        UUID intro = create(owner, ws, guide, "Intro");
        UUID setup = create(owner, ws, guide, "Setup");
        UUID linux = create(owner, ws, setup, "Linux");
        create(owner, ws, null, "Notes");

        assertThat(children(owner, ws, null)).containsExactly("Guide", "Notes");
        assertThat(children(owner, ws, guide)).containsExactly("Intro", "Setup");
        Map<String, Object> guideItem = items(owner.get(docs(ws))).get(0);
        assertThat(guideItem.get("hasChildren")).isEqualTo(true);
        assertThat(guideItem.get("access")).isEqualTo("MANAGE");
        assertThat(items(owner.get(docs(ws) + "?parentId=" + guide)).get(0).get("hasChildren")).isEqualTo(false);

        Res d = owner.get(doc(ws, linux));
        assertThat(d.str("title")).isEqualTo("Linux");
        assertThat(d.str("parentId")).isEqualTo(setup.toString());
        assertThat(pathTitles(d)).containsExactly("Guide", "Setup");
        assertThat(d.str("visibility")).isEqualTo("WORKSPACE");
        assertThat(d.body().get("canTrash")).isEqualTo(true);
        assertThat(owner.get(doc(ws, intro)).str("createdBy")).isEqualTo(owner.id().toString());
    }

    @Test
    void childPagesInheritTheParentsVisibilityUnlessToldOtherwise() {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Inherit");
        UUID secret = createPrivate(owner, ws, null, "Secret");
        UUID under = create(owner, ws, secret, "Under");
        assertThat(owner.get(doc(ws, under)).str("visibility")).isEqualTo("PRIVATE");
        Res shared = owner.post(docs(ws), body("parentId", secret, "title", "Shared", "visibility", "WORKSPACE"));
        assertThat(shared.str("visibility")).isEqualTo("WORKSPACE");
    }

    @Test
    void createWithAClientIdIsIdempotentForItsCreatorOnly() {
        Actor owner = actor();
        Actor colleague = actor();
        UUID ws = newWorkspace(owner, "Offline");
        addMember(ws, colleague, "EDITOR");
        UUID id = Ids.newId();

        Res first = owner.post(docs(ws), body("id", id, "title", "Draft"));
        assertThat(first.status()).isEqualTo(201);
        assertThat(first.str("id")).isEqualTo(id.toString());
        // A retry (lost response, offline replay) returns the same page, its current state included.
        owner.patch(doc(ws, id), body("title", "Draft v2", "version", version(first)));
        Res retry = owner.post(docs(ws), body("id", id, "title", "Draft"));
        assertThat(retry.status()).isEqualTo(200);
        assertThat(retry.str("title")).isEqualTo("Draft v2");
        assertThat(children(owner, ws, null)).containsExactly("Draft v2"); // still one page
        assertThat(auditCount(ws, "document.created")).isEqualTo(1);

        // Anyone else using that id, here or in another workspace, gets a conflict.
        assertThat(code(colleague.post(docs(ws), body("id", id, "title", "Mine")))).isEqualTo("DOCUMENT_ID_CONFLICT");
        UUID other = newWorkspace(owner, "Other");
        assertThat(code(owner.post(docs(other), body("id", id, "title", "Copy")))).isEqualTo("DOCUMENT_ID_CONFLICT");
        // Ids must be UUIDv7; a trashed page can't be re-created by replay.
        assertThat(code(owner.post(docs(ws), body("id", UUID.randomUUID(), "title", "v4")))).isEqualTo("INVALID_DOCUMENT_ID");
        owner.post(doc(ws, id) + "/trash", null);
        assertThat(code(owner.post(docs(ws), body("id", id, "title", "Draft")))).isEqualTo("DOCUMENT_IN_TRASH");
    }

    @Test
    void createRejectsBadParentsAndInvalidInput() {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Bad input");
        assertThat(code(owner.post(docs(ws), body("parentId", Ids.newId(), "title", "x")))).isEqualTo("PARENT_NOT_FOUND");
        assertThat(owner.post(docs(ws), body("title", "x".repeat(201))).status()).isEqualTo(400);
        UUID trashed = create(owner, ws, null, "Gone");
        owner.post(doc(ws, trashed) + "/trash", null);
        assertThat(code(owner.post(docs(ws), body("parentId", trashed, "title", "x")))).isEqualTo("PARENT_NOT_FOUND");
    }

    @Test
    void depthIsLimitedToTenLevels() {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Deep");
        UUID parent = null;
        for (int level = 1; level <= DocumentTree.MAX_DEPTH; level++) parent = create(owner, ws, parent, "L" + level);
        assertThat(code(owner.post(docs(ws), body("parentId", parent, "title", "L11")))).isEqualTo("DOCUMENT_DEPTH_LIMIT");
    }

    // ---- update -------------------------------------------------------------------------------

    @Test
    void renameAndIconUseOptimisticVersions() {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Rename");
        UUID id = create(owner, ws, null, "Old");
        long v = docVersion(owner, ws, id);
        Res renamed = owner.patch(doc(ws, id), body("title", " New ", "iconEmoji", "📝", "version", v));
        assertThat(renamed.status()).isEqualTo(200);
        assertThat(renamed.str("title")).isEqualTo("New");
        assertThat(renamed.str("iconEmoji")).isEqualTo("📝");
        assertThat(version(renamed)).isGreaterThan(v);
        // The stale version loses.
        assertThat(code(owner.patch(doc(ws, id), body("title", "Stale", "version", v)))).isEqualTo("VERSION_CONFLICT");
        // '' removes the icon; an unchanged request is a no-op.
        Res cleared = owner.patch(doc(ws, id), body("iconEmoji", "", "version", version(renamed)));
        assertThat(cleared.str("iconEmoji")).isNull();
        assertThat(version(owner.patch(doc(ws, id), body("title", "New", "version", version(cleared)))))
                .isEqualTo(version(cleared));
        // Field names only in the audit log: never titles.
        List<String> metas = jdbc.queryForList("select metadata::text from audit_logs where workspace_id = ?"
                + " and action = 'document.updated'", String.class, ws);
        assertThat(metas).hasSize(2).noneMatch(m -> m.contains("New") || m.contains("Old"));
    }

    // ---- move ---------------------------------------------------------------------------------

    @Test
    void reorderAndReparent() {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Move");
        UUID a = create(owner, ws, null, "A");
        UUID b = create(owner, ws, null, "B");
        UUID c = create(owner, ws, null, "C");
        UUID d = create(owner, ws, null, "D");

        assertThat(move(owner, ws, d, null, null, a).status()).isEqualTo(200); // before A
        assertThat(children(owner, ws, null)).containsExactly("D", "A", "B", "C");
        move(owner, ws, d, null, b, null); // after B
        assertThat(children(owner, ws, null)).containsExactly("A", "B", "D", "C");
        move(owner, ws, a, null, null, null); // to the end
        assertThat(children(owner, ws, null)).containsExactly("B", "D", "C", "A");
        move(owner, ws, a, null, b, d); // between B and D
        assertThat(children(owner, ws, null)).containsExactly("B", "A", "D", "C");

        Res reparented = move(owner, ws, c, b, null, null);
        assertThat(reparented.str("parentId")).isEqualTo(b.toString());
        assertThat(children(owner, ws, null)).containsExactly("B", "A", "D");
        assertThat(children(owner, ws, b)).containsExactly("C");
        assertThat(auditCount(ws, "document.moved")).isEqualTo(1); // reorders aren't audited, parent changes are

        // Siblings from elsewhere, out-of-order neighbours and self-references are refused.
        assertThat(code(move(owner, ws, a, null, c, null))).isEqualTo("SIBLING_NOT_FOUND");
        assertThat(code(move(owner, ws, a, null, d, b))).isEqualTo("SIBLING_NOT_FOUND");
        assertThat(code(move(owner, ws, a, null, a, null))).isEqualTo("SIBLING_NOT_FOUND");
        // Stale versions lose.
        assertThat(code(owner.post(doc(ws, a) + "/move", body("version", 0)))).isEqualTo("VERSION_CONFLICT");
    }

    @Test
    void movesCannotCreateCyclesOrExceedTheDepthLimit() {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Cycles");
        UUID a = create(owner, ws, null, "A");
        UUID b = create(owner, ws, a, "B");
        UUID c = create(owner, ws, b, "C");
        assertThat(code(move(owner, ws, a, a, null, null))).isEqualTo("DOCUMENT_CYCLE");
        assertThat(code(move(owner, ws, a, c, null, null))).isEqualTo("DOCUMENT_CYCLE");
        assertThat(code(move(owner, ws, b, c, null, null))).isEqualTo("DOCUMENT_CYCLE");

        // A chain 8 deep can take a leaf at level 9 and 10, but not a 3-level subtree (A-B-C).
        UUID tip = null;
        for (int i = 1; i <= 8; i++) tip = create(owner, ws, tip, "T" + i);
        assertThat(code(move(owner, ws, a, tip, null, null))).isEqualTo("DOCUMENT_DEPTH_LIMIT");
        assertThat(move(owner, ws, b, tip, null, null).status()).isEqualTo(200); // B-C: levels 9 and 10
        // C is now at level 10: nothing more can go below it.
        assertThat(code(owner.post(docs(ws), body("parentId", c, "title", "L11")))).isEqualTo("DOCUMENT_DEPTH_LIMIT");
    }

    @Test
    void manyAppendsStayOrderedAndRebalanceWhenKeysGrow() {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Order");
        UUID first = create(owner, ws, null, "first");
        UUID last = create(owner, ws, null, "last");
        // Inserting repeatedly right after "first" halves the gap each time: keys grow until a rebalance.
        List<String> expected = new ArrayList<>(List.of("first"));
        for (int i = 0; i < 120; i++) {
            UUID n = create(owner, ws, null, "n" + i);
            assertThat(move(owner, ws, n, null, first, null).status()).isEqualTo(200);
            expected.add(1, "n" + i);
        }
        expected.add("last");
        List<String> seen = new ArrayList<>();
        String cursor = null;
        do {
            Res page = owner.get(docs(ws) + "?limit=50" + (cursor == null ? "" : "&cursor=" + cursor));
            seen.addAll(titles(page));
            cursor = page.str("nextCursor");
        } while (cursor != null);
        assertThat(seen).containsExactlyElementsOf(expected);
        assertThat(jdbc.queryForObject("select max(length(position)) from documents where workspace_id = ?",
                Integer.class, ws)).isLessThanOrEqualTo(128);
        assertThat(last).isNotNull();
        assertThat(code(owner.get(docs(ws) + "?cursor=not-a-cursor"))).isEqualTo("INVALID_CURSOR");
    }

    @Test
    void siblingsAreRebalancedWhenThereIsNoRoomBetweenTwoKeys() {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Rebalance");
        UUID a = create(owner, ws, null, "A");
        UUID b = create(owner, ws, null, "B");
        UUID c = create(owner, ws, null, "C");
        // A and B as close as keys can get at the length limit: nothing fits between them any more.
        jdbc.update("update documents set position = '1' where id = ?", a);
        jdbc.update("update documents set position = ? where id = ?", "1" + "0".repeat(126) + "1", b);
        jdbc.update("update documents set position = '2' where id = ?", c);
        assertThat(move(owner, ws, c, null, a, b).status()).isEqualTo(200);
        assertThat(children(owner, ws, null)).containsExactly("A", "C", "B");
        assertThat(jdbc.queryForObject("select max(length(position)) from documents where workspace_id = ?",
                Integer.class, ws)).isLessThanOrEqualTo(3);
        // The moved page's own row was saved (the rebalance cleared the persistence context).
        assertThat(owner.get(doc(ws, c)).str("lastEditorId")).isEqualTo(owner.id().toString());
    }

    // ---- trash, restore, purge ----------------------------------------------------------------

    @Test
    void trashTakesTheSubtreeAndRestoreBringsTheSameBatchBack() {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Trash");
        UUID guide = create(owner, ws, null, "Guide");
        UUID intro = create(owner, ws, guide, "Intro");
        UUID deep = create(owner, ws, intro, "Deep");
        UUID other = create(owner, ws, null, "Other");

        assertThat(owner.post(doc(ws, guide) + "/trash", null).status()).isEqualTo(204);
        assertThat(children(owner, ws, null)).containsExactly("Other");
        for (UUID id : List.of(guide, intro, deep)) assertThat(code(owner.get(doc(ws, id)))).isEqualTo("DOCUMENT_IN_TRASH");
        // The trash shows the page that was trashed, once, not each sub-page.
        assertThat(titles(owner.get(docs(ws) + "/trash"))).containsExactly("Guide");
        Map<String, Object> item = items(owner.get(docs(ws) + "/trash")).get(0);
        assertThat(item.get("purgeAfter")).isNotNull();
        assertThat(code(owner.post(doc(ws, guide) + "/trash", null))).isEqualTo("DOCUMENT_IN_TRASH");
        assertThat(code(owner.delete(doc(ws, other), null))).isEqualTo("DOCUMENT_NOT_IN_TRASH");
        assertThat(code(owner.patch(doc(ws, intro), body("title", "x", "version", 0)))).isEqualTo("DOCUMENT_IN_TRASH");

        assertThat(owner.post(doc(ws, guide) + "/restore", null).status()).isEqualTo(204);
        assertThat(children(owner, ws, null)).containsExactly("Guide", "Other");
        assertThat(children(owner, ws, intro)).containsExactly("Deep");
        assertThat(titles(owner.get(docs(ws) + "/trash"))).isEmpty();
        assertThat(code(owner.post(doc(ws, guide) + "/restore", null))).isEqualTo("DOCUMENT_NOT_IN_TRASH");
        assertThat(auditCount(ws, "document.trashed")).isEqualTo(1);
        assertThat(auditCount(ws, "document.restored")).isEqualTo(1);
    }

    @Test
    void aSeparatelyTrashedChildStaysInTheTrashWhenItsParentIsRestored() {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Batches");
        UUID parent = create(owner, ws, null, "Parent");
        UUID child = create(owner, ws, parent, "Child");
        owner.post(doc(ws, child) + "/trash", null); // batch 1
        owner.post(doc(ws, parent) + "/trash", null); // batch 2
        assertThat(titles(owner.get(docs(ws) + "/trash"))).containsExactly("Parent", "Child");
        owner.post(doc(ws, parent) + "/restore", null);
        assertThat(children(owner, ws, parent)).isEmpty();
        assertThat(titles(owner.get(docs(ws) + "/trash"))).containsExactly("Child");
    }

    @Test
    void restoringAPageWhoseParentIsStillTrashedPutsItAtTheTopLevel() {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Orphan");
        UUID parent = create(owner, ws, null, "Parent");
        UUID child = create(owner, ws, parent, "Child");
        owner.post(doc(ws, parent) + "/trash", null);
        assertThat(owner.post(doc(ws, child) + "/restore", null).status()).isEqualTo(204);
        Res restored = owner.get(doc(ws, child));
        assertThat(restored.str("parentId")).isNull();
        assertThat(children(owner, ws, null)).containsExactly("Child");
        assertThat(titles(owner.get(docs(ws) + "/trash"))).containsExactly("Parent");
    }

    @Test
    void permanentDeleteRemovesTheSubtreeAndItsYjsState() {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Purge");
        UUID parent = create(owner, ws, null, "Parent");
        UUID child = create(owner, ws, parent, "Child");
        insertYjsState(parent, child);
        assertThat(code(owner.delete(doc(ws, parent), null))).isEqualTo("DOCUMENT_NOT_IN_TRASH");
        owner.post(doc(ws, parent) + "/trash", null);
        assertThat(owner.delete(doc(ws, parent), null).status()).isEqualTo(204);
        assertThat(jdbc.queryForObject("select count(*) from documents where id in (?, ?)", Integer.class, parent, child))
                .isZero();
        assertThat(yjsRows(parent, child)).isZero();
        assertThat(code(owner.get(doc(ws, parent)))).isEqualTo("DOCUMENT_NOT_FOUND");
        assertThat(auditCount(ws, "document.purged")).isEqualTo(1);
    }

    @Test
    void theRetentionJobPurgesDueBatchesOnly() {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Retention");
        UUID due = create(owner, ws, null, "Due");
        UUID dueChild = create(owner, ws, due, "Due child");
        UUID recent = create(owner, ws, null, "Recent");
        insertYjsState(due, dueChild);
        owner.post(doc(ws, due) + "/trash", null);
        owner.post(doc(ws, recent) + "/trash", null);
        jdbc.update("update documents set deleted_at = now() - interval '31 days', purge_after = now() - interval '1 day'"
                + " where trash_root_id = ?", due);

        assertThat(documentMaintenance.purgeDue()).isGreaterThanOrEqualTo(2);
        assertThat(jdbc.queryForObject("select count(*) from documents where id in (?, ?)", Integer.class, due, dueChild))
                .isZero();
        assertThat(yjsRows(due, dueChild)).isZero();
        assertThat(titles(owner.get(docs(ws) + "/trash"))).containsExactly("Recent");
        assertThat(auditCount(ws, "document.purged")).isEqualTo(1);
    }

    @Test
    void purgingAWorkspaceDeletesItsDocuments() {
        Actor owner = actor();
        Actor member = actor();
        UUID ws = newWorkspace(owner, "Doomed");
        addMember(ws, member, "EDITOR");
        UUID parent = create(owner, ws, null, "Parent");
        UUID child = create(member, ws, parent, "Child");
        insertYjsState(parent, child);
        member.post(doc(ws, child) + "/visits", null);
        owner.delete("/api/v1/workspaces/" + ws, Map.of("password", PASSWORD, "confirmName", "Doomed"));
        jdbc.update("update workspaces set purge_after = now() - interval '1 second' where id = ?", ws);
        assertThat(workspaceMaintenance.purgeDue()).isEqualTo(1);
        assertThat(jdbc.queryForObject("select count(*) from documents where workspace_id = ?", Integer.class, ws)).isZero();
        assertThat(jdbc.queryForObject("select count(*) from document_visits where workspace_id = ?", Integer.class, ws))
                .isZero();
        assertThat(yjsRows(parent, child)).isZero();
        assertThat(jdbc.queryForObject("select metadata->>'documents' from audit_logs where workspace_id = ?"
                + " and action = 'workspace.purged'", String.class, ws)).isEqualTo("2");
    }

    // ---- recent -------------------------------------------------------------------------------

    @Test
    void recentListsOpenedPagesNewestFirstCappedAndAccessChecked() {
        Actor owner = actor();
        Actor member = actor();
        UUID ws = newWorkspace(owner, "Recent");
        addMember(ws, member, "EDITOR");
        UUID a = create(owner, ws, null, "A");
        UUID b = create(owner, ws, null, "B");
        assertThat(member.post(doc(ws, a) + "/visits", null).status()).isEqualTo(204);
        member.post(doc(ws, b) + "/visits", null);
        member.post(doc(ws, a) + "/visits", null);
        assertThat(titles(member.get(docs(ws) + "/recent"))).containsExactly("A", "B");
        assertThat(titles(owner.get(docs(ws) + "/recent"))).isEmpty(); // per user

        // A page that turns private (or goes to the trash) drops out at once.
        jdbc.update("update documents set visibility = 'PRIVATE' where id = ?", b);
        owner.post(doc(ws, a) + "/trash", null);
        assertThat(titles(member.get(docs(ws) + "/recent"))).isEmpty();

        // Capped at 50 per user and workspace.
        for (int i = 0; i < DocumentService.RECENT_LIMIT + 3; i++) {
            member.post(doc(ws, create(member, ws, null, "P" + i)) + "/visits", null);
        }
        assertThat(items(member.get(docs(ws) + "/recent"))).hasSize(DocumentService.RECENT_LIMIT);
        assertThat(jdbc.queryForObject("select count(*) from document_visits where user_id = ? and workspace_id = ?",
                Integer.class, member.id(), ws)).isEqualTo(DocumentService.RECENT_LIMIT);
        assertThat(titles(member.get(docs(ws) + "/recent")).get(0)).isEqualTo("P" + (DocumentService.RECENT_LIMIT + 2));
    }

    // ---- helpers ------------------------------------------------------------------------------

    private void insertYjsState(UUID... ids) {
        try (var c = java.sql.DriverManager.getConnection(syncspaceJdbcUrl(), "syncspace_collab", COLLAB_PW);
                var ps = c.prepareStatement("insert into document_updates (document_id, \"update\") values (?, ?)");
                var snap = c.prepareStatement("insert into document_snapshots (document_id, state, state_vector)"
                        + " values (?, ?, ?)")) {
            for (UUID id : ids) {
                ps.setObject(1, id);
                ps.setBytes(2, new byte[] {1});
                ps.executeUpdate();
                snap.setObject(1, id);
                snap.setBytes(2, new byte[] {1});
                snap.setBytes(3, new byte[] {1});
                snap.executeUpdate();
            }
        } catch (java.sql.SQLException e) {
            throw new IllegalStateException(e);
        }
    }

    private long yjsRows(UUID... ids) {
        try (var c = java.sql.DriverManager.getConnection(syncspaceJdbcUrl(), "syncspace_collab", COLLAB_PW);
                var st = c.createStatement()) {
            String in = String.join(",", java.util.Arrays.stream(ids).map(i -> "'" + i + "'").toList());
            try (var rs = st.executeQuery("select (select count(*) from document_updates where document_id in (" + in
                    + ")) + (select count(*) from document_snapshots where document_id in (" + in + "))")) {
                rs.next();
                return rs.getLong(1);
            }
        } catch (java.sql.SQLException e) {
            throw new IllegalStateException(e);
        }
    }
}
