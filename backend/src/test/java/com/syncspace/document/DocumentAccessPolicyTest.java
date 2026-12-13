package com.syncspace.document;

import static com.syncspace.document.domain.DocumentAccess.COMMENT;
import static com.syncspace.document.domain.DocumentAccess.EDIT;
import static com.syncspace.document.domain.DocumentAccess.MANAGE;
import static com.syncspace.document.domain.DocumentAccess.NONE;
import static com.syncspace.document.domain.DocumentAccess.VIEW;
import static com.syncspace.document.domain.DocumentVisibility.PRIVATE;
import static com.syncspace.document.domain.DocumentVisibility.WORKSPACE;
import static com.syncspace.workspace.domain.WorkspaceRole.ADMIN;
import static com.syncspace.workspace.domain.WorkspaceRole.EDITOR;
import static com.syncspace.workspace.domain.WorkspaceRole.OWNER;
import static com.syncspace.workspace.domain.WorkspaceRole.VIEWER;
import static org.assertj.core.api.Assertions.assertThat;

import com.syncspace.document.access.DocumentAccessPolicy;
import com.syncspace.document.access.DocumentAccessPolicy.DocumentFacts;
import com.syncspace.document.domain.DocumentAccess;
import com.syncspace.document.domain.DocumentVisibility;
import com.syncspace.workspace.domain.WorkspaceRole;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import org.junit.jupiter.api.Test;

/**
 * Exhaustive checks of document authorization (docs/ARCHITECTURE.md §3, PHASE_4_PLAN decision C):
 * every combination of workspace role × visibility × ownership × explicit grant × trash state is
 * compared with a hand-written table, never with values derived from the implementation.
 */
class DocumentAccessPolicyTest {

    private static final UUID ME = UUID.randomUUID();
    private static final UUID SOMEONE_ELSE = UUID.randomUUID();
    private static final WorkspaceRole[] ROLES = WorkspaceRole.values();
    /** null = no explicit grant. NONE and MANAGE are never stored as grants, but must be harmless if passed. */
    private static final List<DocumentAccess> GRANTS = Arrays.asList(null, VIEW, COMMENT, EDIT);

    /**
     * Expected effective access of a member to a live document, keyed
     * "ROLE:VISIBILITY:owner|other:GRANT" (GRANT "-" = none). Anything not listed is NONE.
     */
    private static final Map<String, DocumentAccess> EXPECTED = new HashMap<>();

    static {
        // PRIVATE, own document: the owner manages it; a VIEWER-role owner is capped at COMMENT.
        for (String g : List.of("-", "VIEW", "COMMENT", "EDIT")) {
            EXPECTED.put("OWNER:PRIVATE:owner:" + g, MANAGE);
            EXPECTED.put("ADMIN:PRIVATE:owner:" + g, MANAGE);
            EXPECTED.put("EDITOR:PRIVATE:owner:" + g, MANAGE);
            EXPECTED.put("VIEWER:PRIVATE:owner:" + g, COMMENT);
        }
        // PRIVATE, someone else's: only an explicit grant opens it, whatever the workspace role.
        for (String r : List.of("OWNER", "ADMIN", "EDITOR", "VIEWER")) {
            EXPECTED.put(r + ":PRIVATE:other:VIEW", VIEW);
            EXPECTED.put(r + ":PRIVATE:other:COMMENT", COMMENT);
        }
        EXPECTED.put("OWNER:PRIVATE:other:EDIT", EDIT);
        EXPECTED.put("ADMIN:PRIVATE:other:EDIT", EDIT);
        EXPECTED.put("EDITOR:PRIVATE:other:EDIT", EDIT);
        EXPECTED.put("VIEWER:PRIVATE:other:EDIT", COMMENT);
        // WORKSPACE: role-based floor; a grant only raises it, VIEWER capped at COMMENT.
        for (String g : List.of("-", "VIEW", "COMMENT", "EDIT")) {
            EXPECTED.put("OWNER:WORKSPACE:owner:" + g, MANAGE);
            EXPECTED.put("ADMIN:WORKSPACE:owner:" + g, MANAGE);
            EXPECTED.put("EDITOR:WORKSPACE:owner:" + g, MANAGE);
            EXPECTED.put("VIEWER:WORKSPACE:owner:" + g, COMMENT);
            EXPECTED.put("OWNER:WORKSPACE:other:" + g, MANAGE);
            EXPECTED.put("ADMIN:WORKSPACE:other:" + g, MANAGE);
            EXPECTED.put("EDITOR:WORKSPACE:other:" + g, EDIT);
        }
        EXPECTED.put("VIEWER:WORKSPACE:other:-", VIEW);
        EXPECTED.put("VIEWER:WORKSPACE:other:VIEW", VIEW);
        EXPECTED.put("VIEWER:WORKSPACE:other:COMMENT", COMMENT);
        EXPECTED.put("VIEWER:WORKSPACE:other:EDIT", COMMENT);
    }

    private static DocumentFacts doc(boolean mine, DocumentVisibility v, boolean inTrash) {
        return new DocumentFacts(mine ? ME : SOMEONE_ELSE, v, inTrash);
    }

    private static String key(WorkspaceRole r, DocumentVisibility v, boolean mine, DocumentAccess g) {
        return r + ":" + v + ":" + (mine ? "owner" : "other") + ":" + (g == null ? "-" : g.name());
    }

    @Test
    void liveDocumentMatrixIsExactlyAsSpecified() {
        int checked = 0;
        for (WorkspaceRole r : ROLES) {
            for (DocumentVisibility v : DocumentVisibility.values()) {
                for (boolean mine : new boolean[] {true, false}) {
                    for (DocumentAccess g : GRANTS) {
                        String k = key(r, v, mine, g);
                        assertThat(DocumentAccessPolicy.access(r, ME, doc(mine, v, false), g)).as(k)
                                .isEqualTo(EXPECTED.getOrDefault(k, NONE));
                        checked++;
                    }
                }
            }
        }
        assertThat(checked).isEqualTo(4 * 2 * 2 * 4);
        // Only 4 member combinations are NONE (someone else's PRIVATE document, no grant): see below.
        assertThat(EXPECTED).hasSize(4 * 2 * 2 * 4 - 4);
    }

    @Test
    void theOnlyNoneCombinationsForMembersArePrivateDocumentsTheyWereNotGiven() {
        List<String> none = new ArrayList<>();
        for (WorkspaceRole r : ROLES) {
            for (DocumentVisibility v : DocumentVisibility.values()) {
                for (boolean mine : new boolean[] {true, false}) {
                    for (DocumentAccess g : GRANTS) {
                        if (DocumentAccessPolicy.access(r, ME, doc(mine, v, false), g) == NONE) none.add(key(r, v, mine, g));
                    }
                }
            }
        }
        assertThat(none).containsExactlyInAnyOrder(
                "OWNER:PRIVATE:other:-", "ADMIN:PRIVATE:other:-", "EDITOR:PRIVATE:other:-", "VIEWER:PRIVATE:other:-");
    }

    /** Owner requirement: workspace OWNER/ADMIN never read private content by virtue of their role. */
    @Test
    void workspaceAdminsCanNeverReadSomeoneElsesPrivateDocumentWithoutAGrant() {
        for (WorkspaceRole admin : List.of(OWNER, ADMIN)) {
            for (boolean inTrash : new boolean[] {false, true}) {
                DocumentAccess a = DocumentAccessPolicy.access(admin, ME, doc(false, PRIVATE, inTrash), null);
                assertThat(a).as(admin + " trash=" + inTrash).isEqualTo(NONE);
                assertThat(a.canRead()).isFalse();
            }
            // They can see that it exists (title only), and clean it up, without reading it.
            assertThat(DocumentAccessPolicy.canListAsPrivateDocument(admin, doc(false, PRIVATE, false))).isTrue();
            assertThat(DocumentAccessPolicy.canDelete(admin, ME, doc(false, PRIVATE, false), null)).isTrue();
            assertThat(DocumentAccessPolicy.canTransferOwnership(admin, ME, doc(false, PRIVATE, false), EDITOR,
                    UUID.randomUUID())).isTrue();
        }
    }

    @Test
    void nonMembersGetNothingAnywhere() {
        for (DocumentVisibility v : DocumentVisibility.values()) {
            for (boolean mine : new boolean[] {true, false}) {
                for (boolean inTrash : new boolean[] {false, true}) {
                    for (DocumentAccess g : List.of(VIEW, COMMENT, EDIT, MANAGE)) {
                        DocumentFacts d = doc(mine, v, inTrash);
                        assertThat(DocumentAccessPolicy.access(null, ME, d, g)).isEqualTo(NONE);
                        assertThat(DocumentAccessPolicy.access(null, ME, d, null)).isEqualTo(NONE);
                        assertThat(DocumentAccessPolicy.canDelete(null, ME, d, g)).isFalse();
                        assertThat(DocumentAccessPolicy.canTransferOwnership(null, ME, d, EDITOR, UUID.randomUUID()))
                                .isFalse();
                    }
                }
            }
        }
    }

    @Test
    void trashedDocumentsAreUnreadableForEveryone() {
        for (WorkspaceRole r : ROLES) {
            for (DocumentVisibility v : DocumentVisibility.values()) {
                for (boolean mine : new boolean[] {true, false}) {
                    for (DocumentAccess g : GRANTS) {
                        assertThat(DocumentAccessPolicy.access(r, ME, doc(mine, v, true), g))
                                .as(key(r, v, mine, g)).isEqualTo(NONE);
                    }
                }
            }
        }
    }

    @Test
    void grantsNeverLowerAccessAndNeverGrantManage() {
        for (WorkspaceRole r : ROLES) {
            for (DocumentVisibility v : DocumentVisibility.values()) {
                for (boolean mine : new boolean[] {true, false}) {
                    DocumentAccess base = DocumentAccessPolicy.access(r, ME, doc(mine, v, false), null);
                    for (DocumentAccess g : GRANTS) {
                        assertThat(DocumentAccessPolicy.access(r, ME, doc(mine, v, false), g)).as(key(r, v, mine, g))
                                .matches(a -> a.atLeast(base));
                    }
                    // Non-grantable values passed by mistake are ignored, so MANAGE can't be smuggled in.
                    assertThat(DocumentAccessPolicy.access(r, ME, doc(mine, v, false), MANAGE)).isEqualTo(base);
                    assertThat(DocumentAccessPolicy.access(r, ME, doc(mine, v, false), NONE)).isEqualTo(base);
                }
            }
        }
    }

    @Test
    void deleteRulesExhaustive() {
        // Who may trash, restore or purge: whoever manages it, plus OWNER/ADMIN on PRIVATE documents.
        Set<String> allowed = Set.of(
                "OWNER:PRIVATE:owner", "ADMIN:PRIVATE:owner", "EDITOR:PRIVATE:owner",
                "OWNER:PRIVATE:other", "ADMIN:PRIVATE:other",
                "OWNER:WORKSPACE:owner", "ADMIN:WORKSPACE:owner", "EDITOR:WORKSPACE:owner",
                "OWNER:WORKSPACE:other", "ADMIN:WORKSPACE:other");
        for (WorkspaceRole r : ROLES) {
            for (DocumentVisibility v : DocumentVisibility.values()) {
                for (boolean mine : new boolean[] {true, false}) {
                    String k = r + ":" + v + ":" + (mine ? "owner" : "other");
                    for (boolean inTrash : new boolean[] {false, true}) {
                        for (DocumentAccess g : GRANTS) { // an EDIT grant never confers delete
                            assertThat(DocumentAccessPolicy.canDelete(r, ME, doc(mine, v, inTrash), g))
                                    .as(k + " trash=" + inTrash + " grant=" + g).isEqualTo(allowed.contains(k));
                        }
                    }
                }
            }
        }
    }

    @Test
    void ownershipTransferRules() {
        UUID next = UUID.randomUUID();
        for (DocumentVisibility v : DocumentVisibility.values()) {
            // The owner (unless capped as VIEWER) and workspace OWNER/ADMIN may transfer.
            assertThat(DocumentAccessPolicy.canTransferOwnership(EDITOR, ME, doc(true, v, false), EDITOR, next)).isTrue();
            assertThat(DocumentAccessPolicy.canTransferOwnership(VIEWER, ME, doc(true, v, false), EDITOR, next)).isFalse();
            assertThat(DocumentAccessPolicy.canTransferOwnership(EDITOR, ME, doc(false, v, false), EDITOR, next)).isFalse();
            assertThat(DocumentAccessPolicy.canTransferOwnership(VIEWER, ME, doc(false, v, false), EDITOR, next)).isFalse();
            assertThat(DocumentAccessPolicy.canTransferOwnership(OWNER, ME, doc(false, v, false), ADMIN, next)).isTrue();
            assertThat(DocumentAccessPolicy.canTransferOwnership(ADMIN, ME, doc(false, v, false), OWNER, next)).isTrue();
            // The new owner must be a member who can edit, and not the current owner.
            for (WorkspaceRole actor : ROLES) {
                assertThat(DocumentAccessPolicy.canTransferOwnership(actor, ME, doc(true, v, false), VIEWER, next)).isFalse();
                assertThat(DocumentAccessPolicy.canTransferOwnership(actor, ME, doc(true, v, false), null, next)).isFalse();
                assertThat(DocumentAccessPolicy.canTransferOwnership(actor, ME, doc(true, v, false), EDITOR, ME)).isFalse();
            }
        }
    }

    /** M3 finding: transferring someone else's private page to yourself would be reading it by another route. */
    @Test
    void adminsCannotTransferSomeoneElsesPrivatePageToThemselves() {
        for (WorkspaceRole admin : List.of(OWNER, ADMIN)) {
            assertThat(DocumentAccessPolicy.canTransferOwnership(admin, ME, doc(false, PRIVATE, false), admin, ME))
                    .as(admin + " to self, private").isFalse();
            assertThat(DocumentAccessPolicy.canTransferOwnership(admin, ME, doc(false, WORKSPACE, false), admin, ME))
                    .as(admin + " to self, workspace page: they manage it already").isTrue();
            assertThat(DocumentAccessPolicy.canTransferOwnership(admin, ME, doc(false, PRIVATE, false), EDITOR,
                    UUID.randomUUID())).as(admin + " to another member").isTrue();
        }
    }

    /** Sharing (grants and visibility) is exactly MANAGE, for every combination. */
    @Test
    void onlyManagersShare() {
        for (WorkspaceRole r : WorkspaceRole.values()) {
            for (DocumentVisibility v : DocumentVisibility.values()) {
                for (boolean mine : new boolean[] {true, false}) {
                    for (DocumentAccess g : new DocumentAccess[] {null, VIEW, COMMENT, EDIT}) {
                        boolean expected = EXPECTED.get(key(r, v, mine, g)) == MANAGE;
                        assertThat(DocumentAccessPolicy.canShare(r, ME, doc(mine, v, false), g))
                                .as(key(r, v, mine, g)).isEqualTo(expected);
                        assertThat(DocumentAccessPolicy.canShare(r, ME, doc(mine, v, true), g)).isFalse();
                    }
                    assertThat(DocumentAccessPolicy.canShare(null, ME, doc(mine, v, false), EDIT)).isFalse();
                }
            }
        }
        // Concretely: grantees never share; admins never share a private page; a VIEWER-capped owner can't.
        assertThat(DocumentAccessPolicy.canShare(EDITOR, ME, doc(false, PRIVATE, false), EDIT)).isFalse();
        assertThat(DocumentAccessPolicy.canShare(ADMIN, ME, doc(false, PRIVATE, false), EDIT)).isFalse();
        assertThat(DocumentAccessPolicy.canShare(VIEWER, ME, doc(true, PRIVATE, false), null)).isFalse();
        assertThat(DocumentAccessPolicy.canShare(EDITOR, ME, doc(true, PRIVATE, false), null)).isTrue();
    }

    @Test
    void privateDocumentListIsForWorkspaceAdminsOnly() {
        for (WorkspaceRole r : ROLES) {
            boolean admin = r == OWNER || r == ADMIN;
            assertThat(DocumentAccessPolicy.canListAsPrivateDocument(r, doc(false, PRIVATE, false))).as(r.name()).isEqualTo(admin);
            assertThat(DocumentAccessPolicy.canListAsPrivateDocument(r, doc(false, WORKSPACE, false))).isFalse();
        }
        assertThat(DocumentAccessPolicy.canListAsPrivateDocument(null, doc(false, PRIVATE, false))).isFalse();
    }

    @Test
    void grantableLevels() {
        Set<String> allowed = Set.of(
                "OWNER:VIEW", "OWNER:COMMENT", "OWNER:EDIT",
                "ADMIN:VIEW", "ADMIN:COMMENT", "ADMIN:EDIT",
                "EDITOR:VIEW", "EDITOR:COMMENT", "EDITOR:EDIT",
                "VIEWER:VIEW", "VIEWER:COMMENT");
        for (WorkspaceRole r : ROLES) {
            for (DocumentAccess a : DocumentAccess.values()) {
                assertThat(DocumentAccessPolicy.isGrantable(a, r)).as(r + ":" + a).isEqualTo(allowed.contains(r + ":" + a));
            }
            assertThat(DocumentAccessPolicy.isGrantable(null, r)).isFalse();
        }
        for (DocumentAccess a : DocumentAccess.values()) assertThat(DocumentAccessPolicy.isGrantable(a, null)).isFalse();
    }

    @Test
    void onlyMembersWhoCanEditCreateTopLevelPages() {
        assertThat(DocumentAccessPolicy.canCreateAtRoot(OWNER)).isTrue();
        assertThat(DocumentAccessPolicy.canCreateAtRoot(ADMIN)).isTrue();
        assertThat(DocumentAccessPolicy.canCreateAtRoot(EDITOR)).isTrue();
        assertThat(DocumentAccessPolicy.canCreateAtRoot(VIEWER)).isFalse();
        assertThat(DocumentAccessPolicy.canCreateAtRoot(null)).isFalse();
        // A VIEWER can't create under any parent either: they never reach EDIT.
        for (DocumentVisibility v : DocumentVisibility.values()) {
            for (boolean mine : new boolean[] {true, false}) {
                for (DocumentAccess g : GRANTS) {
                    assertThat(DocumentAccessPolicy.access(VIEWER, ME, doc(mine, v, false), g).canEdit()).isFalse();
                }
            }
        }
    }

    @Test
    void accessLevelsAreOrdered() {
        assertThat(MANAGE.canEdit()).isTrue();
        assertThat(EDIT.canComment()).isTrue();
        assertThat(EDIT.canManage()).isFalse();
        assertThat(COMMENT.canRead()).isTrue();
        assertThat(COMMENT.canEdit()).isFalse();
        assertThat(VIEW.canComment()).isFalse();
        assertThat(NONE.canRead()).isFalse();
    }
}
