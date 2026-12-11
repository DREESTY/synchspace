package com.syncspace.document;

import static org.assertj.core.api.Assertions.assertThat;

import com.syncspace.common.id.Ids;
import com.syncspace.document.access.DocumentAccessPolicy;
import com.syncspace.document.access.DocumentAccessPolicy.DocumentFacts;
import com.syncspace.document.domain.DocumentAccess;
import com.syncspace.document.domain.DocumentVisibility;
import com.syncspace.support.AuthTestClient.Res;
import com.syncspace.workspace.domain.WorkspaceRole;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpMethod;

/**
 * Sharing through the real API: member grants, visibility, ownership transfer, the admin list of
 * private pages, and what happens when members leave, are removed or change role.
 */
class DocumentSharingIntegrationTest extends DocumentApiTestBase {

    Actor owner;   // workspace OWNER
    Actor admin;
    Actor editor;
    Actor editor2;
    Actor viewer;
    Actor outsider;
    UUID ws;

    @BeforeEach
    void setUp() {
        owner = actor("Olive Owner");
        admin = actor("Andy Admin");
        editor = actor("Eddie Editor");
        editor2 = actor("Erin Editor");
        viewer = actor("Vera Viewer");
        outsider = actor("Otto Outsider");
        ws = newWorkspace(owner, "Sharing");
        addMember(ws, admin, "ADMIN");
        addMember(ws, editor, "EDITOR");
        addMember(ws, editor2, "EDITOR");
        addMember(ws, viewer, "VIEWER");
    }

    // ---- the whole matrix, through HTTP ---------------------------------------------------------

    /**
     * Every workspace role × visibility × ownership × grant level: what the API answers equals the
     * policy (whose own test checks it against a hand-written table). 64 combinations.
     */
    @Test
    void everyRoleVisibilityOwnershipAndGrantCombinationAnswersAsThePolicySays() {
        Map<WorkspaceRole, Actor> byRole = Map.of(WorkspaceRole.OWNER, owner, WorkspaceRole.ADMIN, admin,
                WorkspaceRole.EDITOR, editor, WorkspaceRole.VIEWER, viewer);
        int checked = 0;
        for (WorkspaceRole role : WorkspaceRole.values()) {
            Actor me = byRole.get(role);
            for (DocumentVisibility v : DocumentVisibility.values()) {
                for (boolean mine : new boolean[] {true, false}) {
                    for (DocumentAccess g : new DocumentAccess[] {null, DocumentAccess.VIEW, DocumentAccess.COMMENT,
                            DocumentAccess.EDIT}) {
                        UUID ownerId = mine ? me.id() : editor2.id();
                        UUID doc = sqlDocument(ownerId, v);
                        if (g != null) sqlGrant(doc, me.id(), g, ownerId);
                        DocumentAccess expected = DocumentAccessPolicy.access(role, me.id(),
                                new DocumentFacts(ownerId, v, false), g);
                        String label = role + " " + v + (mine ? " own " : " other's ") + g;
                        Res detail = me.get(doc(ws, doc));
                        Res acc = accessOf(me, ws, doc);
                        if (expected == DocumentAccess.NONE) {
                            assertThat(detail.status()).as(label).isEqualTo(404);
                            assertThat(acc.status()).as(label).isEqualTo(404);
                        } else {
                            assertThat(detail.str("access")).as(label).isEqualTo(expected.name());
                            assertThat(acc.str("yourAccess")).as(label).isEqualTo(expected.name());
                            assertThat(acc.body().get("canShare")).as(label).isEqualTo(expected.canManage());
                            assertThat(acc.body().get("grants") != null).as(label).isEqualTo(expected.canManage());
                            // Writing follows the same answer.
                            int rename = me.patch(doc(ws, doc), body("title", "x", "version", version(detail))).status();
                            assertThat(rename).as(label + " rename").isEqualTo(expected.canEdit() ? 200 : 403);
                        }
                        checked++;
                    }
                }
            }
        }
        assertThat(checked).isEqualTo(64);
    }

    // ---- grants ---------------------------------------------------------------------------------

    @Test
    void ownerSharesAPrivatePageAndRevocationIsImmediate() {
        UUID doc = createPrivate(editor, ws, null, "Plans");
        assertThat(code(editor2.get(doc(ws, doc)))).isEqualTo("DOCUMENT_NOT_FOUND");

        Res shared = grant(editor, ws, doc, editor2, "VIEW");
        assertThat(shared.status()).isEqualTo(200);
        assertThat(grantsIn(shared)).singleElement().satisfies(g -> {
            assertThat(g.get("userId")).isEqualTo(editor2.id().toString());
            assertThat(g.get("access")).isEqualTo("VIEW");
            assertThat(g.get("effectiveAccess")).isEqualTo("VIEW");
            assertThat(g.get("role")).isEqualTo("EDITOR");
            assertThat(g.get("fullName")).isEqualTo("Erin Editor");
            assertThat(g.get("grantedBy")).isEqualTo(editor.id().toString());
        });
        assertThat(editor2.get(doc(ws, doc)).str("access")).isEqualTo("VIEW");
        assertThat(code(editor2.patch(doc(ws, doc), body("title", "x", "version", dbVersion(doc)))))
                .isEqualTo("DOCUMENT_FORBIDDEN");

        assertThat(grantsIn(grant(editor, ws, doc, editor2, "EDIT")).get(0).get("access")).isEqualTo("EDIT");
        assertThat(editor2.patch(doc(ws, doc), body("title", "Plans v2", "version", dbVersion(doc))).status())
                .isEqualTo(200);
        // A grantee reads the page's access summary but not who else has access, and can't share.
        Res asGrantee = accessOf(editor2, ws, doc);
        assertThat(asGrantee.str("yourAccess")).isEqualTo("EDIT");
        assertThat(asGrantee.body().get("grants")).isNull();
        assertThat(asGrantee.body().get("canShare")).isEqualTo(false);
        assertThat(code(grant(editor2, ws, doc, viewer, "VIEW"))).isEqualTo("DOCUMENT_FORBIDDEN");

        // Revoked: the very next request, with the same access token, is refused.
        assertThat(grantsIn(revoke(editor, ws, doc, editor2))).isEmpty();
        assertThat(code(editor2.get(doc(ws, doc)))).isEqualTo("DOCUMENT_NOT_FOUND");
        assertThat(code(accessOf(editor2, ws, doc))).isEqualTo("DOCUMENT_NOT_FOUND");
        assertThat(titles(editor2.get(docs(ws)))).doesNotContain("Plans v2");

        assertThat(auditCount(ws, "document.access_granted")).isEqualTo(1);
        assertThat(auditCount(ws, "document.access_changed")).isEqualTo(1);
        assertThat(auditCount(ws, "document.access_revoked")).isEqualTo(1);
        assertThat(auditCount(ws, "document.action_denied")).isEqualTo(2);
    }

    @Test
    void grantingAndRevokingAreIdempotent() {
        UUID doc = createPrivate(editor, ws, null, "Idem");
        grant(editor, ws, doc, editor2, "COMMENT");
        long before = jdbc.queryForObject("select version from document_permissions where document_id = ?", Long.class,
                doc);
        assertThat(grant(editor, ws, doc, editor2, "COMMENT").status()).isEqualTo(200);
        assertThat(jdbc.queryForObject("select version from document_permissions where document_id = ?", Long.class,
                doc)).isEqualTo(before);
        assertThat(revoke(editor, ws, doc, editor2).status()).isEqualTo(200);
        assertThat(revoke(editor, ws, doc, editor2).status()).isEqualTo(200);
        assertThat(auditCount(ws, "document.access_granted")).isEqualTo(1);
        assertThat(auditCount(ws, "document.access_revoked")).isEqualTo(1);
    }

    @Test
    void grantRequestsAreValidated() {
        UUID doc = createPrivate(editor, ws, null, "Rules");
        assertThat(code(grant(editor, ws, doc, editor, "EDIT"))).isEqualTo("CANNOT_GRANT_SELF");
        assertThat(code(grant(editor, ws, doc, outsider, "VIEW"))).isEqualTo("NOT_A_MEMBER");
        assertThat(code(grant(editor, ws, doc, Ids.newId(), "VIEW"))).isEqualTo("NOT_A_MEMBER");
        assertThat(code(grant(editor, ws, doc, editor2, "MANAGE"))).isEqualTo("INVALID_GRANT");
        assertThat(code(grant(editor, ws, doc, editor2, "NONE"))).isEqualTo("INVALID_GRANT");
        assertThat(grant(editor, ws, doc, editor2, "OWNER").status()).isEqualTo(400);
        assertThat(editor.call(HttpMethod.PUT, doc(ws, doc) + "/access/" + editor2.id(), Map.of()).status())
                .isEqualTo(400);
        // The owner's access is fixed (an admin managing a WORKSPACE page can't "grant" its owner).
        UUID open = create(editor, ws, null, "Open");
        assertThat(code(grant(admin, ws, open, editor, "VIEW"))).isEqualTo("CANNOT_GRANT_OWNER");
        assertThat(grantRows(doc)).isZero();
    }

    @Test
    void viewersAreCappedAtCommentEvenOnTheirOwnPages() {
        UUID doc = createPrivate(editor, ws, null, "For viewers");
        assertThat(code(grant(editor, ws, doc, viewer, "EDIT"))).isEqualTo("GRANT_EXCEEDS_ROLE");
        Res ok = grant(editor, ws, doc, viewer, "COMMENT");
        assertThat(grantsIn(ok).get(0).get("effectiveAccess")).isEqualTo("COMMENT");
        assertThat(viewer.get(doc(ws, doc)).str("access")).isEqualTo("COMMENT");

        // An editor who owns pages is demoted to VIEWER: their own pages drop to COMMENT at once.
        UUID own = createPrivate(editor2, ws, null, "Mine");
        UUID ownOpen = create(editor2, ws, null, "Mine too");
        grant(editor2, ws, own, editor, "EDIT");
        assertThat(changeRole(owner, ws, editor2, "VIEWER").status()).isEqualTo(200);
        for (UUID d : List.of(own, ownOpen)) {
            Res acc = accessOf(editor2, ws, d);
            assertThat(acc.str("yourAccess")).isEqualTo("COMMENT");
            assertThat(acc.body().get("canShare")).isEqualTo(false);
            assertThat(acc.body().get("canTransfer")).isEqualTo(false);
            assertThat(code(editor2.patch(doc(ws, d), body("title", "x", "version", dbVersion(d)))))
                    .isEqualTo("DOCUMENT_FORBIDDEN");
            assertThat(code(grant(editor2, ws, d, admin, "VIEW"))).isEqualTo("DOCUMENT_FORBIDDEN");
            assertThat(code(setVisibility(editor2, ws, d, "WORKSPACE", dbVersion(d)))).isEqualTo("DOCUMENT_FORBIDDEN");
            assertThat(code(transfer(editor2, ws, d, editor.id(), null))).isEqualTo("DOCUMENT_FORBIDDEN");
        }
        // Their stored grant to a demoted member is capped too (here: editor demoted after being granted EDIT).
        assertThat(changeRole(owner, ws, editor, "VIEWER").status()).isEqualTo(200);
        assertThat(yourAccess(editor, ws, own)).isEqualTo("COMMENT");
        // An admin can hand the demoted member's private page to someone who can edit, without reading it.
        assertThat(transfer(admin, ws, own, admin.id(), null).status()).isEqualTo(403);
        assertThat(transfer(admin, ws, own, owner.id(), null).status()).isEqualTo(200);
    }

    @Test
    void adminsShareWorkspacePagesButNeverPrivateOnes() {
        UUID open = create(editor, ws, null, "Open");
        UUID secret = createPrivate(editor, ws, null, "Secret");
        // A WORKSPACE page: admins manage it, so they may raise a viewer to COMMENT.
        assertThat(grant(admin, ws, open, viewer, "COMMENT").status()).isEqualTo(200);
        assertThat(viewer.get(doc(ws, open)).str("access")).isEqualTo("COMMENT");
        // An EDITOR who doesn't own the page can't share it.
        assertThat(code(grant(editor2, ws, open, viewer, "VIEW"))).isEqualTo("DOCUMENT_FORBIDDEN");
        // A PRIVATE page doesn't exist for the admin: every sharing path answers 404.
        for (Actor boss : List.of(owner, admin)) {
            for (Res r : List.of(accessOf(boss, ws, secret), grant(boss, ws, secret, editor2, "VIEW"),
                    revoke(boss, ws, secret, editor2), setVisibility(boss, ws, secret, "WORKSPACE", dbVersion(secret)))) {
                assertThat(r.status()).as("%s", r.body()).isEqualTo(404);
                assertThat(code(r)).isEqualTo("DOCUMENT_NOT_FOUND");
                assertThat(r.body().toString()).doesNotContain("Secret");
            }
        }
        assertThat(grantRows(secret)).isZero();
    }

    // ---- visibility -----------------------------------------------------------------------------

    @Test
    void visibilityChangesAndGoingPrivateKeepsOnlyTheOwnersGrants() {
        UUID doc = create(editor, ws, null, "Team page");
        grant(editor, ws, doc, viewer, "COMMENT");     // the owner's choice
        grant(admin, ws, doc, editor2, "EDIT");         // given by an admin while the page was open
        assertThat(grantRows(doc)).isEqualTo(2);

        Res priv = setVisibility(editor, ws, doc, "PRIVATE", dbVersion(doc));
        assertThat(priv.str("visibility")).isEqualTo("PRIVATE");
        assertThat(grantsIn(priv)).extracting(g -> g.get("userId")).containsExactly(viewer.id().toString());
        assertThat(viewer.get(doc(ws, doc)).str("access")).isEqualTo("COMMENT");
        for (Actor gone : List.of(editor2, admin, owner)) assertThat(code(gone.get(doc(ws, doc)))).isEqualTo("DOCUMENT_NOT_FOUND");
        assertThat(jdbc.queryForObject("select metadata->>'grantsRemoved' from audit_logs where workspace_id = ?"
                + " and action = 'document.visibility_changed'", String.class, ws)).isEqualTo("1");

        // Back to WORKSPACE: everyone reads it again by role.
        assertThat(setVisibility(editor, ws, doc, "WORKSPACE", dbVersion(doc)).str("visibility")).isEqualTo("WORKSPACE");
        assertThat(editor2.get(doc(ws, doc)).str("access")).isEqualTo("EDIT");
        // Stale versions lose; an unchanged visibility is a no-op.
        assertThat(code(setVisibility(editor, ws, doc, "PRIVATE", dbVersion(doc) + 1))).isEqualTo("VERSION_CONFLICT");
        long v = dbVersion(doc);
        assertThat(setVisibility(editor, ws, doc, "WORKSPACE", v).status()).isEqualTo(200);
        assertThat(dbVersion(doc)).isEqualTo(v);
        // Non-managers can't.
        assertThat(code(setVisibility(editor2, ws, doc, "PRIVATE", v))).isEqualTo("DOCUMENT_FORBIDDEN");
        // An admin may make someone's WORKSPACE page private (audited); then it's closed to them as well.
        assertThat(setVisibility(admin, ws, doc, "PRIVATE", v).status()).isEqualTo(200);
        assertThat(code(admin.get(doc(ws, doc)))).isEqualTo("DOCUMENT_NOT_FOUND");
        assertThat(editor.get(doc(ws, doc)).str("access")).isEqualTo("MANAGE");
    }

    // ---- ownership ------------------------------------------------------------------------------

    @Test
    void theOwnerHandsAPageOnAndMayStayOnIt() {
        UUID doc = createPrivate(editor, ws, null, "Handover");
        grant(editor, ws, doc, editor2, "VIEW"); // replaced by ownership
        Res t = transfer(editor, ws, doc, editor2.id(), "COMMENT");
        assertThat(t.status()).isEqualTo(200);
        assertThat(t.str("ownerId")).isEqualTo(editor2.id().toString());
        assertThat(t.body()).doesNotContainKey("title");

        Res acc = accessOf(editor2, ws, doc);
        assertThat(acc.str("yourAccess")).isEqualTo("MANAGE");
        assertThat(grantsIn(acc)).singleElement().satisfies(g -> {
            assertThat(g.get("userId")).isEqualTo(editor.id().toString());
            assertThat(g.get("access")).isEqualTo("COMMENT");
        });
        assertThat(editor.get(doc(ws, doc)).str("access")).isEqualTo("COMMENT");
        assertThat(jdbc.queryForMap("select metadata->>'from' as f, metadata->>'to' as t from audit_logs"
                + " where workspace_id = ? and action = 'document.owner_transferred'", ws))
                .containsEntry("f", editor.id().toString()).containsEntry("t", editor2.id().toString());

        // Without previousOwnerAccess the old owner of a private page loses it entirely.
        transfer(editor2, ws, doc, owner.id(), null);
        assertThat(code(editor2.get(doc(ws, doc)))).isEqualTo("DOCUMENT_NOT_FOUND");
    }

    @Test
    void transferRulesAndRefusals() {
        UUID doc = createPrivate(editor, ws, null, "Rules");
        UUID open = create(editor, ws, null, "Open");
        assertThat(code(transfer(editor, ws, doc, viewer.id(), null))).isEqualTo("NEW_OWNER_CANNOT_EDIT");
        assertThat(code(transfer(editor, ws, doc, outsider.id(), null))).isEqualTo("NOT_A_MEMBER");
        assertThat(code(transfer(editor, ws, doc, editor.id(), null))).isEqualTo("ALREADY_OWNER");
        assertThat(code(transfer(editor, ws, doc, editor2.id(), "MANAGE"))).isEqualTo("INVALID_GRANT");
        assertThat(code(editor.post(doc(ws, doc) + "/transfer-owner", body("newOwnerId", editor2.id(), "version", dbVersion(doc) + 1))))
                .isEqualTo("VERSION_CONFLICT");
        // Not the owner, not an admin: the page doesn't exist (private) or isn't theirs to give (open).
        assertThat(code(transfer(editor2, ws, doc, editor2.id(), null))).isEqualTo("DOCUMENT_NOT_FOUND");
        assertThat(code(transfer(editor2, ws, open, editor2.id(), null))).isEqualTo("DOCUMENT_FORBIDDEN");
        assertThat(code(transfer(viewer, ws, open, editor2.id(), null))).isEqualTo("DOCUMENT_FORBIDDEN");
        // Admins may take a WORKSPACE page (they manage it already)...
        assertThat(transfer(admin, ws, open, admin.id(), null).status()).isEqualTo(200);
        // ...but never someone's PRIVATE page for themselves (decision C); audited.
        for (Actor boss : List.of(owner, admin)) {
            Res r = transfer(boss, ws, doc, boss.id(), null);
            assertThat(code(r)).isEqualTo("DOCUMENT_FORBIDDEN");
            assertThat(r.body().toString()).doesNotContain("Rules");
        }
        assertThat(jdbc.queryForObject("select count(*) from audit_logs where workspace_id = ? and action ="
                + " 'document.action_denied' and metadata->>'action' = 'transfer_owner'", Integer.class, ws))
                .isGreaterThanOrEqualTo(4);
        assertThat(jdbc.queryForObject("select owner_id from documents where id = ?", UUID.class, doc))
                .isEqualTo(editor.id());
        // Transfers of a trashed page wait for a restore.
        editor.post(doc(ws, doc) + "/trash", null);
        assertThat(code(transfer(editor, ws, doc, editor2.id(), null))).isEqualTo("DOCUMENT_IN_TRASH");
    }

    // ---- admin list of private pages, departures --------------------------------------------------

    @Test
    void adminsListPrivatePagesWithoutContentAndOnlyAdminsMay() {
        UUID mine = createPrivate(editor, ws, null, "Diary");
        create(editor, ws, null, "Public");
        UUID gone = createPrivate(editor, ws, null, "Binned");
        editor.post(doc(ws, gone) + "/trash", null);
        for (Actor boss : List.of(owner, admin)) {
            Res r = boss.get(docs(ws) + "/private");
            assertThat(titles(r)).containsExactly("Diary");
            Map<String, Object> item = items(r).get(0);
            assertThat(item.get("id")).isEqualTo(mine.toString());
            assertThat(item.get("ownerIsMember")).isEqualTo(true);
            assertThat(item).containsOnlyKeys("id", "title", "owner", "ownerIsMember", "createdAt", "updatedAt", "version");
            assertThat(titles(boss.get(docs(ws) + "/private?formerMembersOnly=true"))).isEmpty();
        }
        for (Actor member : List.of(editor, viewer)) {
            assertThat(code(member.get(docs(ws) + "/private"))).isEqualTo("DOCUMENT_FORBIDDEN");
        }
        assertThat(code(outsider.get(docs(ws) + "/private"))).isEqualTo("WORKSPACE_NOT_FOUND");
    }

    @Test
    void aRemovedMembersGrantsGoAndTheirPrivatePagesStayForAdminsToHandle() {
        UUID theirs = createPrivate(editor2, ws, null, "Leaver notes");
        UUID theirOpen = create(editor2, ws, null, "Leaver wiki");
        UUID shared = createPrivate(editor, ws, null, "Shared with leaver");
        grant(editor, ws, shared, editor2, "EDIT");
        grant(editor2, ws, theirs, editor, "VIEW");

        assertThat(removeMember(owner, ws, editor2).status()).isEqualTo(204);
        // Grants to them are gone, in the database too; grants they gave stay (the page is kept as it was).
        assertThat(jdbc.queryForObject("select count(*) from document_permissions where user_id = ?", Integer.class,
                editor2.id())).isZero();
        assertThat(editor.get(doc(ws, theirs)).str("access")).isEqualTo("VIEW");
        assertThat(jdbc.queryForMap("select metadata->>'documentGrantsRemoved' as g, metadata->>'privateDocumentsKept' as p"
                + " from audit_logs where workspace_id = ? and action = 'member.removed'", ws))
                .containsEntry("g", "1").containsEntry("p", "1");
        // Nothing is deleted; the private page is still closed to admins, and listed for them.
        assertThat(code(admin.get(doc(ws, theirs)))).isEqualTo("DOCUMENT_NOT_FOUND");
        Res former = admin.get(docs(ws) + "/private?formerMembersOnly=true");
        assertThat(titles(former)).containsExactly("Leaver notes");
        assertThat(items(former).get(0).get("ownerIsMember")).isEqualTo(false);
        assertThat(accessOf(admin, ws, theirOpen).body().get("ownerIsMember")).isEqualTo(false);

        // An admin hands it to a current member, who can then read it; the admin still can't.
        assertThat(transfer(admin, ws, theirs, editor.id(), null).status()).isEqualTo(200);
        assertThat(editor.get(doc(ws, theirs)).str("access")).isEqualTo("MANAGE");
        assertThat(code(admin.get(doc(ws, theirs)))).isEqualTo("DOCUMENT_NOT_FOUND");
        assertThat(titles(admin.get(docs(ws) + "/private?formerMembersOnly=true"))).isEmpty();
        // Or deletes it, also without reading it.
        UUID another = sqlDocument(editor2.id(), DocumentVisibility.PRIVATE);
        assertThat(admin.post(doc(ws, another) + "/trash", null).status()).isEqualTo(204);
        assertThat(admin.delete(doc(ws, another), null).status()).isEqualTo(204);
    }

    @Test
    void leavingCleansUpLikeRemoval() {
        UUID shared = createPrivate(editor, ws, null, "Shared");
        grant(editor, ws, shared, editor2, "COMMENT");
        createPrivate(editor2, ws, null, "Mine");
        assertThat(editor2.post("/api/v1/workspaces/" + ws + "/leave", null).status()).isEqualTo(204);
        assertThat(grantRows(shared)).isZero();
        assertThat(jdbc.queryForObject("select metadata->>'privateDocumentsKept' from audit_logs where workspace_id = ?"
                + " and action = 'member.left'", String.class, ws)).isEqualTo("1");
        assertThat(titles(admin.get(docs(ws) + "/private?formerMembersOnly=true"))).containsExactly("Mine");
    }

    // ---- IDOR and cross-workspace ---------------------------------------------------------------

    @Test
    void nothingCrossesWorkspaces() {
        Actor otherOwner = actor("Other Owner");
        UUID otherWs = newWorkspace(otherOwner, "Elsewhere");
        addMember(otherWs, editor, "EDITOR");
        UUID foreign = createPrivate(editor, otherWs, null, "Foreign");
        UUID local = createPrivate(editor, ws, null, "Local");
        // The editor owns both pages, but a page is only reachable through its own workspace.
        for (Res r : List.of(accessOf(editor, ws, foreign), grant(editor, ws, foreign, editor2, "VIEW"),
                revoke(editor, ws, foreign, editor2), setVisibility(editor, ws, foreign, "WORKSPACE", dbVersion(foreign)),
                transfer(editor, ws, foreign, editor2.id(), null))) {
            assertThat(code(r)).as("%s", r.body()).isEqualTo("DOCUMENT_NOT_FOUND");
        }
        // Members of another workspace are not members here.
        assertThat(code(grant(editor, ws, local, otherOwner, "VIEW"))).isEqualTo("NOT_A_MEMBER");
        assertThat(code(transfer(editor, ws, local, otherOwner.id(), null))).isEqualTo("NOT_A_MEMBER");
        // Non-members of this workspace get the workspace 404 everywhere.
        for (Res r : List.of(accessOf(otherOwner, ws, local), grant(otherOwner, ws, local, editor2, "VIEW"),
                revoke(otherOwner, ws, local, editor2), otherOwner.get(docs(ws) + "/private"),
                transfer(otherOwner, ws, local, otherOwner.id(), null))) {
            assertThat(code(r)).isEqualTo("WORKSPACE_NOT_FOUND");
        }
        assertThat(grantRows(local)).isZero();
        assertThat(grantRows(foreign)).isZero();
    }

    // ---- helpers --------------------------------------------------------------------------------

    private UUID sqlDocument(UUID ownerId, DocumentVisibility v) {
        UUID id = Ids.newId();
        String position = jdbc.queryForObject("select coalesce(max(position), '') || 'V' from documents"
                + " where workspace_id = ? and parent_id is null", String.class, ws);
        jdbc.update("insert into documents (id, workspace_id, title, owner_id, created_by, visibility, position)"
                + " values (?, ?, 'Doc', ?, ?, ?, ?)", id, ws, ownerId, ownerId, v.name(), position);
        return id;
    }

    private void sqlGrant(UUID doc, UUID userId, DocumentAccess level, UUID by) {
        jdbc.update("insert into document_permissions (document_id, workspace_id, user_id, access, granted_by)"
                + " values (?, ?, ?, ?, ?)", doc, ws, userId, level.name(), by);
    }
}
