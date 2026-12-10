package com.syncspace.workspace;

import static org.assertj.core.api.Assertions.assertThat;

import com.syncspace.support.AuthTestClient.Res;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import org.junit.jupiter.api.Test;

/** M3: member directory, leaving, immediate revocation, multi-workspace membership, tenant isolation. */
@SuppressWarnings("unchecked")
class MembershipIntegrationTest extends WorkspaceIntegrationTestBase {

    private static List<Map<String, Object>> items(Res r) {
        return (List<Map<String, Object>>) r.body().get("items");
    }

    private static List<Object> field(Res r, String f) {
        return items(r).stream().map(m -> m.get(f)).toList();
    }

    @Test
    void listSearchFilterSortAndPaginate() {
        Actor owner = actor("Zed Owner");
        Actor ann = actor("Ann Admin");
        Actor bob = actor("Bob Editor");
        Actor cat = actor("Cat Viewer");
        Actor dan = actor("Dan Editor");
        UUID ws = newWorkspace(owner, "Directory");
        addMember(ws, ann, "ADMIN");
        addMember(ws, bob, "EDITOR");
        addMember(ws, cat, "VIEWER");
        addMember(ws, dan, "EDITOR");
        String base = "/api/v1/workspaces/" + ws + "/members";

        Res all = owner.get(base);
        assertThat(field(all, "fullName")).containsExactly("Ann Admin", "Bob Editor", "Cat Viewer", "Dan Editor", "Zed Owner");
        assertThat(all.body().get("nextCursor")).isNull();
        assertThat((Map<String, Object>) all.body().get("roleCounts"))
                .containsEntry("OWNER", 1).containsEntry("ADMIN", 1).containsEntry("EDITOR", 2).containsEntry("VIEWER", 1);
        assertThat(items(all)).filteredOn(m -> Boolean.TRUE.equals(m.get("you"))).extracting(m -> m.get("userId"))
                .containsExactly(owner.id().toString());

        assertThat(field(owner.get(base + "?role=EDITOR"), "fullName")).containsExactly("Bob Editor", "Dan Editor");
        assertThat(field(owner.get(base + "?query=dan"), "fullName")).containsExactly("Dan Editor");
        assertThat(field(owner.get(base + "?query=%25"), "fullName")).as("LIKE wildcards are escaped").isEmpty();
        assertThat(field(owner.get(base + "?sort=ROLE"), "role")).containsExactly("OWNER", "ADMIN", "EDITOR", "EDITOR", "VIEWER");

        // Keyset pagination: 2 per page, no duplicates or gaps.
        List<Object> seen = new ArrayList<>();
        String cursor = null;
        int pages = 0;
        do {
            Res page = owner.get(base + "?sort=ROLE&limit=2" + (cursor == null ? "" : "&cursor=" + cursor));
            assertThat(page.status()).isEqualTo(200);
            seen.addAll(field(page, "fullName"));
            cursor = (String) page.body().get("nextCursor");
            pages++;
        } while (cursor != null);
        assertThat(pages).isEqualTo(3);
        assertThat(seen).containsExactly("Zed Owner", "Ann Admin", "Bob Editor", "Dan Editor", "Cat Viewer");

        String nameCursor = (String) owner.get(base + "?limit=1").body().get("nextCursor");
        assertThat(owner.get(base + "?sort=JOINED&cursor=" + nameCursor).status()).as("cursor bound to sort").isEqualTo(400);
        assertThat(code(owner.get(base + "?cursor=garbage!"))).isEqualTo("INVALID_CURSOR");
        String forged = Base64.getUrlEncoder().withoutPadding().encodeToString("NAME|0|0|not-a-uuid|x".getBytes());
        assertThat(owner.get(base + "?cursor=" + forged).status()).isEqualTo(400);
        assertThat(field(owner.get(base + "?limit=1000"), "fullName")).hasSize(5);
        assertThat(field(owner.get(base + "?limit=0"), "fullName")).hasSize(1);
    }

    @Test
    void emailsAreVisibleOnlyToMembersWhoManageMembers() {
        Actor owner = actor();
        Actor admin = actor();
        Actor editor = actor();
        Actor viewer = actor();
        UUID ws = newWorkspace(owner, "Privacy");
        addMember(ws, admin, "ADMIN");
        addMember(ws, editor, "EDITOR");
        addMember(ws, viewer, "VIEWER");
        String base = "/api/v1/workspaces/" + ws + "/members";
        assertThat(field(owner.get(base), "email")).doesNotContainNull();
        assertThat(field(admin.get(base), "email")).doesNotContainNull();
        assertThat(field(editor.get(base), "email")).containsOnlyNulls();
        assertThat(field(viewer.get(base), "email")).containsOnlyNulls();
        // …and editors can't find people by email either.
        String needle = admin.email().substring(0, admin.email().indexOf('@'));
        assertThat(field(editor.get(base + "?query=" + needle + "@"), "userId")).isEmpty();
        assertThat(field(owner.get(base + "?query=" + needle + "@"), "userId")).containsExactly(admin.id().toString());
        assertThat(editor.get(base + "/" + admin.id()).body().get("email")).isNull();
        assertThat(owner.get(base + "/" + admin.id()).str("email")).isEqualTo(admin.email());
    }

    @Test
    void memberLookupNeverCrossesWorkspaces() {
        Actor a = actor();
        Actor b = actor();
        UUID wsA = newWorkspace(a, "A");
        UUID wsB = newWorkspace(b, "B");
        // b is a member of B only: asking A about b is "not a member", not b's data.
        Res r = a.get("/api/v1/workspaces/" + wsA + "/members/" + b.id());
        assertThat(r.status()).isEqualTo(404);
        assertThat(code(r)).isEqualTo("MEMBER_NOT_FOUND");
        // a can't read B's member list or members at all.
        assertThat(a.get("/api/v1/workspaces/" + wsB + "/members").status()).isEqualTo(404);
        assertThat(a.get("/api/v1/workspaces/" + wsB + "/members/" + b.id()).status()).isEqualTo(404);
        assertThat(code(a.get("/api/v1/workspaces/" + wsB + "/members"))).isEqualTo("WORKSPACE_NOT_FOUND");
    }

    @Test
    void oneUserHoldsDifferentRolesInDifferentWorkspaces() {
        Actor me = actor();
        Actor o1 = actor();
        Actor o2 = actor();
        UUID own = newWorkspace(me, "Mine");
        UUID w1 = newWorkspace(o1, "Theirs 1");
        UUID w2 = newWorkspace(o2, "Theirs 2");
        addMember(w1, me, "ADMIN");
        addMember(w2, me, "VIEWER");
        assertThat(me.get("/api/v1/workspaces/" + own).str("role")).isEqualTo("OWNER");
        assertThat(me.get("/api/v1/workspaces/" + w1).str("role")).isEqualTo("ADMIN");
        assertThat(me.get("/api/v1/workspaces/" + w2).str("role")).isEqualTo("VIEWER");
        // Admin in w1 grants nothing in w2.
        long v2 = version(me.get("/api/v1/workspaces/" + w2));
        assertThat(me.patch("/api/v1/workspaces/" + w2, Map.of("name", "x", "version", v2)).status()).isEqualTo(403);
        long v1 = version(me.get("/api/v1/workspaces/" + w1));
        assertThat(me.patch("/api/v1/workspaces/" + w1, Map.of("description", "ok", "version", v1)).status()).isEqualTo(200);
        assertThat(field(me.get("/api/v1/workspaces"), "role")).hasSize(3);
    }

    @Test
    void leavingRemovesAccessImmediatelyAndTheOwnerCannotLeave() {
        Actor owner = actor();
        Actor editor = actor();
        UUID ws = newWorkspace(owner, "Leavable");
        addMember(ws, editor, "EDITOR");
        String base = "/api/v1/workspaces/" + ws;
        editor.post(base + "/switch", null);

        Res ownerLeave = owner.post(base + "/leave", null);
        assertThat(ownerLeave.status()).isEqualTo(403);
        assertThat(code(ownerLeave)).isEqualTo("OWNER_CANNOT_LEAVE");

        assertThat(editor.post(base + "/leave", null).status()).isEqualTo(204);
        assertThat(editor.get(base).status()).isEqualTo(404);
        assertThat(editor.post(base + "/leave", null).status()).isEqualTo(404);
        assertThat(editor.get("/api/v1/workspaces").body().get("lastWorkspaceId")).isNull();
        assertThat(auditCount(ws, "member.left")).isEqualTo(1);
        assertThat(((Number) owner.get(base).body().get("memberCount")).intValue()).isEqualTo(1);
    }

    @Test
    void revokedMembershipTakesEffectOnTheNextRequestWithTheSameToken() {
        Actor owner = actor();
        Actor member = actor();
        UUID ws = newWorkspace(owner, "Revocable");
        addMember(ws, member, "ADMIN");
        String base = "/api/v1/workspaces/" + ws;
        assertThat(member.get(base).status()).isEqualTo(200);
        jdbc.update("delete from workspace_memberships where workspace_id = ? and user_id = ?", ws, member.id());
        // Same access token, no re-login: membership is checked against the database on every request.
        assertThat(member.get(base).status()).isEqualTo(404);
        assertThat(member.get(base + "/members").status()).isEqualTo(404);
        assertThat(member.patch(base, Map.of("description", "x", "version", 0)).status()).isEqualTo(404);
        // A demotion is just as immediate.
        addMember(ws, member, "VIEWER");
        long v = version(member.get(base));
        assertThat(member.patch(base, Map.of("description", "x", "version", v)).status()).isEqualTo(403);
    }

    @Test
    void concurrentLeavesSucceedOnce() throws Exception {
        Actor owner = actor();
        Actor m = actor();
        UUID ws = newWorkspace(owner, "Race leave");
        addMember(ws, m, "VIEWER");
        ExecutorService pool = Executors.newFixedThreadPool(4);
        try {
            List<Callable<Integer>> jobs = new ArrayList<>();
            for (int i = 0; i < 4; i++) jobs.add(() -> m.post("/api/v1/workspaces/" + ws + "/leave", null).status());
            List<Integer> statuses = new ArrayList<>();
            for (Future<Integer> f : pool.invokeAll(jobs)) statuses.add(f.get());
            assertThat(statuses).filteredOn(s -> s == 204).hasSize(1);
            assertThat(statuses).filteredOn(s -> s != 204).allMatch(s -> s == 404);
        } finally {
            pool.shutdownNow();
        }
        assertThat(auditCount(ws, "member.left")).isEqualTo(1);
    }
}
