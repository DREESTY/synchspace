package com.syncspace.document;

import static org.assertj.core.api.Assertions.assertThat;

import com.syncspace.common.id.Ids;
import com.syncspace.support.AuthTestClient.Res;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

/**
 * Authorization of every document endpoint, enforced by the service (never only by a UI):
 * roles, the private-document safeguard (workspace OWNER/ADMIN can never read someone else's
 * private page), non-members, and cross-workspace ids (IDOR).
 */
class DocumentAuthorizationIntegrationTest extends DocumentApiTestBase {

    Actor owner;
    Actor admin;
    Actor editor;
    Actor viewer;
    Actor outsider;
    UUID ws;
    UUID shared;          // owner's WORKSPACE page
    UUID secret;          // editor's PRIVATE page
    UUID secretChild;     // PRIVATE, under secret
    UUID openUnderSecret; // WORKSPACE, under secret

    @BeforeEach
    void setUp() {
        owner = actor("Olive Owner");
        admin = actor("Andy Admin");
        editor = actor("Eddie Editor");
        viewer = actor("Vera Viewer");
        outsider = actor("Otto Outsider");
        ws = newWorkspace(owner, "Authz");
        addMember(ws, admin, "ADMIN");
        addMember(ws, editor, "EDITOR");
        addMember(ws, viewer, "VIEWER");
        shared = create(owner, ws, null, "Shared");
        secret = createPrivate(editor, ws, null, "Secret plans");
        secretChild = create(editor, ws, secret, "Secret child");
        Res open = editor.post(docs(ws), body("parentId", secret, "title", "Open child", "visibility", "WORKSPACE"));
        openUnderSecret = UUID.fromString(open.str("id"));
    }

    /** Every read or write path a member could use to reach a page's metadata or content. */
    private List<Res> everyContentPath(Actor a, UUID id) {
        return List.of(
                a.get(doc(ws, id)),
                a.get(docs(ws) + "?parentId=" + id),
                a.patch(doc(ws, id), body("title", "x", "version", 0)),
                a.post(doc(ws, id) + "/move", body("version", 0)),
                a.post(doc(ws, id) + "/visits", null),
                a.post(docs(ws), body("parentId", id, "title", "x")));
    }

    private static Map<String, Object> withoutRequestDetails(Map<String, Object> problem) {
        Map<String, Object> m = new HashMap<>(problem);
        m.remove("traceId");
        m.remove("instance");
        m.remove("code"); // PARENT_NOT_FOUND vs DOCUMENT_NOT_FOUND depends on the path, not on existence
        m.remove("detail");
        m.remove("title");
        return m;
    }

    // ---- the private-document safeguard -----------------------------------------------------------

    @Test
    void workspaceOwnerAndAdminCanNeverReadSomeoneElsesPrivatePage() {
        for (Actor boss : List.of(owner, admin)) {
            for (UUID id : List.of(secret, secretChild)) {
                for (Res r : everyContentPath(boss, id)) {
                    assertThat(r.status()).as("%s on %s: %s", boss.email(), id, r.body()).isEqualTo(404);
                    assertThat(code(r)).isIn("DOCUMENT_NOT_FOUND", "PARENT_NOT_FOUND");
                    assertThat(r.body().toString()).doesNotContain("Secret");
                }
            }
            // Indistinguishable from a page that doesn't exist.
            assertThat(withoutRequestDetails(boss.get(doc(ws, secret)).body()))
                    .isEqualTo(withoutRequestDetails(boss.get(doc(ws, Ids.newId())).body()));
            // Not in their tree, not in a path, not in their recent list.
            assertThat(children(boss, ws, null)).containsExactly("Shared");
            Res openChild = boss.get(doc(ws, openUnderSecret));
            assertThat(openChild.status()).isEqualTo(200);
            assertThat(pathTitles(openChild)).isEmpty();
            assertThat(openChild.body().toString()).doesNotContain("Secret");
            assertThat(titles(boss.get(docs(ws) + "/recent"))).isEmpty();
        }
        // The page's owner sees all of it.
        assertThat(children(editor, ws, null)).contains("Secret plans");
        assertThat(pathTitles(editor.get(doc(ws, openUnderSecret)))).containsExactly("Secret plans");
    }

    @Test
    void adminsMayCleanUpAPrivatePageWithoutEverReadingIt() {
        // Title only in the trash list (decision C); trash, restore and delete return no body.
        Res trashed = admin.post(doc(ws, secret) + "/trash", null);
        assertThat(trashed.status()).isEqualTo(204);
        assertThat(trashed.body()).isNull();
        assertThat(titles(admin.get(docs(ws) + "/trash"))).contains("Secret plans");
        assertThat(code(admin.get(doc(ws, secret)))).isEqualTo("DOCUMENT_IN_TRASH");
        Res restored = admin.post(doc(ws, secret) + "/restore", null);
        assertThat(restored.status()).isEqualTo(204);
        assertThat(restored.body()).isNull();
        // Restored, it's private again: still unreadable for the admin, readable for its owner.
        assertThat(code(admin.get(doc(ws, secret)))).isEqualTo("DOCUMENT_NOT_FOUND");
        assertThat(editor.get(doc(ws, secret)).str("visibility")).isEqualTo("PRIVATE");

        admin.post(doc(ws, secret) + "/trash", null);
        assertThat(admin.delete(doc(ws, secret), null).status()).isEqualTo(204);
        assertThat(code(editor.get(doc(ws, secret)))).isEqualTo("DOCUMENT_NOT_FOUND");
        assertThat(auditCount(ws, "document.trashed")).isEqualTo(2);
        assertThat(auditCount(ws, "document.purged")).isEqualTo(1);
    }

    @Test
    void aChildIsNeverVisibleThroughItsParent() {
        UUID hidden = createPrivate(editor, ws, shared, "Hidden child");
        // The owner can read the parent but not the private child: not listed, not even as "has children".
        assertThat(children(owner, ws, shared)).isEmpty();
        assertThat(items(owner.get(docs(ws))).stream().filter(m -> m.get("title").equals("Shared")).findFirst()
                .orElseThrow().get("hasChildren")).isEqualTo(false);
        assertThat(owner.get(doc(ws, shared)).body().get("hasChildren")).isEqualTo(false);
        assertThat(editor.get(doc(ws, shared)).body().get("hasChildren")).isEqualTo(true);
        assertThat(children(editor, ws, shared)).containsExactly("Hidden child");
        assertThat(code(owner.get(doc(ws, hidden)))).isEqualTo("DOCUMENT_NOT_FOUND");
    }

    @Test
    void aPrivatePageInsideSomeoneElsesTrashedPageCanBeRecoveredByItsOwner() {
        UUID mine = createPrivate(editor, ws, shared, "Mine inside");
        owner.post(doc(ws, shared) + "/trash", null);
        // The owner of the workspace sees their page; the editor sees their private page on its own.
        assertThat(titles(owner.get(docs(ws) + "/trash"))).containsExactly("Shared");
        assertThat(titles(editor.get(docs(ws) + "/trash"))).containsExactly("Mine inside");
        assertThat(editor.post(doc(ws, mine) + "/restore", null).status()).isEqualTo(204);
        assertThat(editor.get(doc(ws, mine)).str("parentId")).isNull();
        assertThat(titles(owner.get(docs(ws) + "/trash"))).containsExactly("Shared");
    }

    @Test
    void explicitGrantsOpenAPrivatePageAndGoWithTheGrant() {
        grant(secret, viewer, "COMMENT", editor);
        grant(secret, admin, "VIEW", editor); // the owner's choice: a grant applies to admins like anyone else
        assertThat(viewer.get(doc(ws, secret)).str("access")).isEqualTo("COMMENT");
        assertThat(admin.get(doc(ws, secret)).str("access")).isEqualTo("VIEW");
        // Readable but not editable: 403, not 404.
        assertThat(code(viewer.patch(doc(ws, secret), body("title", "x", "version", docVersion(viewer, ws, secret)))))
                .isEqualTo("DOCUMENT_FORBIDDEN");
        // The grant is per page: the private child stays closed.
        assertThat(code(viewer.get(doc(ws, secretChild)))).isEqualTo("DOCUMENT_NOT_FOUND");
        jdbc.update("delete from document_permissions where document_id = ? and user_id = ?", secret, admin.id());
        assertThat(code(admin.get(doc(ws, secret)))).isEqualTo("DOCUMENT_NOT_FOUND");
    }

    // ---- roles ----------------------------------------------------------------------------------

    @Test
    void viewersReadWorkspacePagesButChangeNothing() {
        Res r = viewer.get(doc(ws, shared));
        assertThat(r.str("access")).isEqualTo("VIEW");
        assertThat(r.body().get("canTrash")).isEqualTo(false);
        long v = version(r);
        assertThat(code(viewer.post(docs(ws), body("title", "Mine")))).isEqualTo("DOCUMENT_FORBIDDEN");
        assertThat(code(viewer.post(docs(ws), body("parentId", shared, "title", "Mine")))).isEqualTo("DOCUMENT_FORBIDDEN");
        assertThat(code(viewer.patch(doc(ws, shared), body("title", "x", "version", v)))).isEqualTo("DOCUMENT_FORBIDDEN");
        assertThat(code(viewer.post(doc(ws, shared) + "/move", body("version", v)))).isEqualTo("DOCUMENT_FORBIDDEN");
        assertThat(code(viewer.post(doc(ws, shared) + "/trash", null))).isEqualTo("DOCUMENT_FORBIDDEN");
        assertThat(titles(viewer.get(docs(ws) + "/trash"))).isEmpty();
        assertThat(viewer.post(doc(ws, shared) + "/visits", null).status()).isEqualTo(204); // reading is fine
        // Refusals are recorded in the workspace's history.
        assertThat(auditCount(ws, "document.action_denied")).isEqualTo(5);
        assertThat(owner.get(doc(ws, shared)).str("title")).isEqualTo("Shared");
    }

    @Test
    void editorsEditOthersWorkspacePagesButOnlyManageTheirOwn() {
        long v = docVersion(editor, ws, shared);
        assertThat(editor.get(doc(ws, shared)).str("access")).isEqualTo("EDIT");
        assertThat(editor.patch(doc(ws, shared), body("title", "Shared v2", "version", v)).status()).isEqualTo(200);
        assertThat(code(editor.post(doc(ws, shared) + "/trash", null))).isEqualTo("DOCUMENT_FORBIDDEN");
        UUID own = create(editor, ws, null, "Own");
        assertThat(editor.post(doc(ws, own) + "/trash", null).status()).isEqualTo(204);
        // Admins manage every WORKSPACE page.
        assertThat(admin.get(doc(ws, shared)).str("access")).isEqualTo("MANAGE");
        assertThat(admin.post(doc(ws, shared) + "/trash", null).status()).isEqualTo(204);
    }

    @Test
    void movingNeedsEditOnThePageAndOnBothParents() {
        UUID ownersPrivate = createPrivate(owner, ws, null, "Owner private");
        // The editor can't move their page under a page they can't read: it doesn't exist for them.
        assertThat(code(move(editor, ws, openUnderSecret, ownersPrivate, null, null))).isEqualTo("PARENT_NOT_FOUND");
        // ...nor take a page out of a parent they can only view.
        grant(ownersPrivate, editor, "VIEW", owner);
        UUID inside = create(owner, ws, ownersPrivate, "Inside");
        jdbc.update("update documents set visibility = 'WORKSPACE' where id = ?", inside);
        assertThat(code(move(editor, ws, inside, null, null, null))).isEqualTo("DOCUMENT_FORBIDDEN");
        assertThat(code(move(editor, ws, shared, ownersPrivate, null, null))).isEqualTo("DOCUMENT_FORBIDDEN");
        grant(ownersPrivate, editor, "EDIT", owner);
        assertThat(move(editor, ws, inside, null, null, null).status()).isEqualTo(200);
    }

    // ---- non-members and other workspaces --------------------------------------------------------

    @Test
    void nonMembersGetTheWorkspace404Everywhere() {
        for (Res r : List.of(
                outsider.get(docs(ws)),
                outsider.get(docs(ws) + "/trash"),
                outsider.get(docs(ws) + "/recent"),
                outsider.post(docs(ws), body("title", "x")),
                outsider.get(doc(ws, shared)),
                outsider.patch(doc(ws, shared), body("title", "x", "version", 0)),
                outsider.post(doc(ws, shared) + "/move", body("version", 0)),
                outsider.post(doc(ws, shared) + "/trash", null),
                outsider.post(doc(ws, shared) + "/restore", null),
                outsider.delete(doc(ws, shared), null),
                outsider.post(doc(ws, shared) + "/visits", null))) {
            assertThat(r.status()).as("%s", r.body()).isEqualTo(404);
            assertThat(code(r)).isEqualTo("WORKSPACE_NOT_FOUND");
        }
    }

    @Test
    void removedMembersLoseAccessAtOnce() {
        assertThat(editor.get(doc(ws, secret)).status()).isEqualTo(200);
        jdbc.update("delete from workspace_memberships where workspace_id = ? and user_id = ?", ws, editor.id());
        assertThat(code(editor.get(doc(ws, secret)))).isEqualTo("WORKSPACE_NOT_FOUND");
    }

    @Test
    void idsFromAnotherWorkspaceNeverResolve() {
        UUID otherWs = newWorkspace(owner, "Other");
        UUID foreign = create(owner, otherWs, null, "Foreign");
        UUID foreignChild = create(owner, otherWs, foreign, "Foreign child");
        owner.post(doc(otherWs, foreignChild) + "/trash", null);
        // Even the owner of both workspaces can't address B's pages through A.
        for (Res r : List.of(
                owner.get(doc(ws, foreign)),
                owner.get(docs(ws) + "?parentId=" + foreign),
                owner.patch(doc(ws, foreign), body("title", "x", "version", 0)),
                owner.post(doc(ws, foreign) + "/move", body("version", 0)),
                owner.post(doc(ws, foreign) + "/trash", null),
                owner.post(doc(ws, foreignChild) + "/restore", null),
                owner.delete(doc(ws, foreignChild), null),
                owner.post(doc(ws, foreign) + "/visits", null))) {
            assertThat(r.status()).as("%s", r.body()).isEqualTo(404);
            assertThat(code(r)).isEqualTo("DOCUMENT_NOT_FOUND");
        }
        assertThat(code(owner.post(docs(ws), body("parentId", foreign, "title", "x")))).isEqualTo("PARENT_NOT_FOUND");
        assertThat(code(move(owner, ws, shared, foreign, null, null))).isEqualTo("PARENT_NOT_FOUND");
        assertThat(code(owner.post(doc(ws, shared) + "/move", body("afterId", foreign,
                "version", docVersion(owner, ws, shared))))).isEqualTo("SIBLING_NOT_FOUND");
        assertThat(owner.get(doc(otherWs, foreign)).str("title")).isEqualTo("Foreign"); // untouched
    }

    @Test
    void archivedWorkspacesHideTheirPages() {
        owner.post("/api/v1/workspaces/" + ws + "/archive", null);
        assertThat(code(editor.get(doc(ws, secret)))).isEqualTo("WORKSPACE_NOT_FOUND");
        assertThat(code(owner.get(docs(ws)))).isEqualTo("WORKSPACE_NOT_FOUND");
    }

    private void grant(UUID documentId, Actor to, String access, Actor by) {
        jdbc.update("insert into document_permissions (document_id, workspace_id, user_id, access, granted_by)"
                + " values (?, ?, ?, ?, ?) on conflict (document_id, user_id) do update set access = excluded.access",
                documentId, ws, to.id(), access, by.id());
    }
}
