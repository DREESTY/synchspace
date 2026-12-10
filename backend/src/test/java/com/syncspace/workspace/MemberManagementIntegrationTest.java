package com.syncspace.workspace;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.syncspace.auth.service.RequestContext;
import com.syncspace.common.security.AuthenticatedUser;
import com.syncspace.common.security.UserAuthentication;
import com.syncspace.notification.email.EmailMessage;
import com.syncspace.support.AuthTestClient.Res;
import com.syncspace.workspace.api.MemberDtos.ChangeRoleRequest;
import com.syncspace.workspace.domain.WorkspaceRole;
import com.syncspace.workspace.service.MemberManagementService;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

/** M5: role changes, removal and ownership transfer, including races and audit/outbox atomicity. */
class MemberManagementIntegrationTest extends WorkspaceIntegrationTestBase {

    @Autowired
    MemberManagementService management;

    @Autowired
    PlatformTransactionManager txm;

    private String members(UUID ws) {
        return "/api/v1/workspaces/" + ws + "/members/";
    }

    private long memberVersion(UUID ws, Actor a) {
        return jdbc.queryForObject("select version from workspace_memberships where workspace_id = ? and user_id = ?",
                Long.class, ws, a.id());
    }

    private Res changeRole(Actor by, UUID ws, Actor target, String role) {
        return by.patch(members(ws) + target.id(), Map.of("role", role, "version", memberVersion(ws, target)));
    }

    private String roleOf(UUID ws, Actor a) {
        return jdbc.queryForList("select role from workspace_memberships where workspace_id = ? and user_id = ?",
                String.class, ws, a.id()).stream().findFirst().orElse(null);
    }

    private long wsVersion(Actor a, UUID ws) {
        return version(a.get("/api/v1/workspaces/" + ws));
    }

    private Res transfer(Actor by, UUID ws, UUID to, String password, long version) {
        return by.post("/api/v1/workspaces/" + ws + "/transfer-ownership",
                Map.of("newOwnerId", to, "password", password, "version", version));
    }

    private List<EmailMessage> delivered(String to) {
        while (outbox.processBatch() > 0) {}
        return mail.sentTo(to);
    }

    private void assertSingleConsistentOwner(UUID ws) {
        assertThat(jdbc.queryForObject("select count(*) from workspace_memberships where workspace_id = ? and role = 'OWNER'",
                Integer.class, ws)).isEqualTo(1);
        assertThat(jdbc.queryForObject("""
                select w.owner_id = m.user_id from workspaces w
                  join workspace_memberships m on m.workspace_id = w.id and m.role = 'OWNER' where w.id = ?""",
                Boolean.class, ws)).isTrue();
    }

    // ------------------------------------------------------------ role changes

    @Test
    void ownerChangesRolesAndTheyApplyOnTheNextRequest() {
        Actor owner = actor("Olive Owner");
        Actor ed = actor("Ed Editor");
        UUID ws = newWorkspace(owner, "Roles");
        addMember(ws, ed, "EDITOR");
        String base = "/api/v1/workspaces/" + ws;
        assertThat(ed.patch(base, Map.of("description", "x", "version", wsVersion(ed, ws))).status()).isEqualTo(403);

        long before = memberVersion(ws, ed);
        Res promoted = changeRole(owner, ws, ed, "ADMIN");
        assertThat(promoted.status()).as(String.valueOf(promoted.body())).isEqualTo(200);
        assertThat(promoted.str("role")).isEqualTo("ADMIN");
        assertThat(((Number) promoted.body().get("version")).longValue()).isGreaterThan(before);
        // Same token, next request: admin powers.
        assertThat(ed.patch(base, Map.of("description", "now admin", "version", wsVersion(ed, ws))).status()).isEqualTo(200);

        assertThat(changeRole(owner, ws, ed, "VIEWER").status()).isEqualTo(200);
        assertThat(ed.patch(base, Map.of("description", "y", "version", wsVersion(ed, ws))).status()).isEqualTo(403);
        assertThat(ed.get(base + "/invitations").status()).isEqualTo(403);

        assertThat(jdbc.queryForList("""
                select metadata->>'from' || '->' || (metadata->>'to') from audit_logs
                 where workspace_id = ? and action = 'member.role_changed' and resource_id = ? order by created_at, id""",
                String.class, ws, ed.id())).containsExactly("EDITOR->ADMIN", "ADMIN->VIEWER");
        List<EmailMessage> notices = delivered(ed.email());
        assertThat(notices).extracting(EmailMessage::subject).containsOnly("Your role in Roles changed");
        assertThat(notices.get(notices.size() - 1).text()).contains("Olive Owner changed your role").contains("viewer");
    }

    @Test
    void roleChangeRulesForAdminsAndEveryoneElse() {
        Actor owner = actor();
        Actor admin = actor();
        Actor admin2 = actor();
        Actor editor = actor();
        Actor viewer = actor();
        Actor outsider = actor();
        UUID ws = newWorkspace(owner, "Rules");
        UUID other = newWorkspace(outsider, "Elsewhere");
        addMember(ws, admin, "ADMIN");
        addMember(ws, admin2, "ADMIN");
        addMember(ws, editor, "EDITOR");
        addMember(ws, viewer, "VIEWER");

        assertThat(changeRole(admin, ws, editor, "VIEWER").status()).isEqualTo(200);
        assertThat(changeRole(admin, ws, editor, "EDITOR").status()).isEqualTo(200);
        Res promote = changeRole(admin, ws, viewer, "ADMIN");
        assertThat(promote.status()).isEqualTo(403);
        assertThat(code(promote)).isEqualTo("ADMIN_IS_OWNER_ONLY");
        assertThat(code(changeRole(admin, ws, admin2, "EDITOR"))).isEqualTo("ADMIN_IS_OWNER_ONLY");
        assertThat(code(changeRole(admin, ws, admin2, "ADMIN"))).as("not a no-op for admins").isEqualTo("ADMIN_IS_OWNER_ONLY");

        Res ownerTarget = changeRole(admin, ws, owner, "EDITOR");
        assertThat(ownerTarget.status()).isEqualTo(400);
        assertThat(code(ownerTarget)).isEqualTo("OWNER_ROLE_NOT_ASSIGNABLE");
        assertThat(code(changeRole(owner, ws, editor, "OWNER"))).isEqualTo("OWNER_ROLE_NOT_ASSIGNABLE");

        Res self = changeRole(admin, ws, admin, "VIEWER");
        assertThat(self.status()).isEqualTo(403);
        assertThat(code(self)).isEqualTo("CANNOT_CHANGE_OWN_ROLE");
        assertThat(code(changeRole(owner, ws, owner, "ADMIN"))).isIn("CANNOT_CHANGE_OWN_ROLE");

        assertThat(changeRole(editor, ws, viewer, "EDITOR").status()).isEqualTo(403);
        assertThat(changeRole(viewer, ws, editor, "VIEWER").status()).isEqualTo(403);
        assertThat(changeRole(outsider, ws, editor, "VIEWER").status()).isEqualTo(404);

        Res notMember = owner.patch(members(ws) + outsider.id(), Map.of("role", "VIEWER", "version", 0));
        assertThat(notMember.status()).isEqualTo(404);
        assertThat(code(notMember)).isEqualTo("MEMBER_NOT_FOUND");
        // A member of another workspace can't be reached through this one, nor this one's through that.
        assertThat(code(outsider.patch(members(other) + editor.id(), Map.of("role", "VIEWER", "version", 0))))
                .isEqualTo("MEMBER_NOT_FOUND");

        Res stale = owner.patch(members(ws) + editor.id(), Map.of("role", "VIEWER", "version", memberVersion(ws, editor) - 1));
        assertThat(stale.status()).isEqualTo(409);
        assertThat(code(stale)).isEqualTo("VERSION_CONFLICT");
        assertThat(owner.patch(members(ws) + editor.id(), Map.of("role", "SUPERUSER", "version", 0)).status()).isEqualTo(400);
        assertThat(owner.patch(members(ws) + editor.id(), Map.of("role", "VIEWER")).status()).as("version required").isEqualTo(400);

        int audited = auditCount(ws, "member.role_changed");
        Res same = changeRole(owner, ws, editor, "EDITOR");
        assertThat(same.status()).as("idempotent").isEqualTo(200);
        assertThat(auditCount(ws, "member.role_changed")).isEqualTo(audited);

        assertThat(roleOf(ws, owner)).isEqualTo("OWNER");
        assertThat(roleOf(ws, admin2)).isEqualTo("ADMIN");
        assertThat(roleOf(ws, viewer)).isEqualTo("VIEWER");
    }

    @Test
    void concurrentRoleChangesWithTheSameVersionApplyOnce() throws Exception {
        Actor owner = actor();
        Actor ed = actor();
        UUID ws = newWorkspace(owner, "Race roles");
        addMember(ws, ed, "EDITOR");
        long v = memberVersion(ws, ed);
        List<Callable<Integer>> jobs = new ArrayList<>();
        for (String role : List.of("VIEWER", "ADMIN", "VIEWER", "ADMIN", "VIEWER")) {
            jobs.add(() -> owner.patch(members(ws) + ed.id(), Map.of("role", role, "version", v)).status());
        }
        List<Integer> r = run(jobs);
        assertThat(r).filteredOn(s -> s == 200).hasSize(1);
        assertThat(r).filteredOn(s -> s != 200).allMatch(s -> s == 409);
        assertThat(auditCount(ws, "member.role_changed")).isEqualTo(1);
    }

    // ------------------------------------------------------------ removal

    @Test
    void removalRulesAndImmediateEffect() {
        Actor owner = actor("Olive Owner");
        Actor admin = actor();
        Actor admin2 = actor();
        Actor editor = actor();
        Actor viewer = actor();
        UUID ws = newWorkspace(owner, "Removal");
        addMember(ws, admin, "ADMIN");
        addMember(ws, admin2, "ADMIN");
        addMember(ws, editor, "EDITOR");
        addMember(ws, viewer, "VIEWER");
        String base = "/api/v1/workspaces/" + ws;
        viewer.post(base + "/switch", null);

        assertThat(editor.delete(members(ws) + viewer.id(), null).status()).isEqualTo(403);
        Res adminAdmin = admin.delete(members(ws) + admin2.id(), null);
        assertThat(adminAdmin.status()).isEqualTo(403);
        assertThat(code(adminAdmin)).isEqualTo("ADMIN_IS_OWNER_ONLY");
        Res removeOwner = admin.delete(members(ws) + owner.id(), null);
        assertThat(removeOwner.status()).isEqualTo(403);
        assertThat(code(removeOwner)).isEqualTo("CANNOT_REMOVE_OWNER");
        Res self = admin.delete(members(ws) + admin.id(), null);
        assertThat(self.status()).isEqualTo(400);
        assertThat(code(self)).isEqualTo("CANNOT_REMOVE_SELF");
        assertThat(code(owner.delete(members(ws) + owner.id(), null))).isEqualTo("CANNOT_REMOVE_SELF");

        assertThat(viewer.get(base).status()).isEqualTo(200);
        assertThat(admin.delete(members(ws) + viewer.id(), null).status()).isEqualTo(204);
        // Same token, very next request.
        assertThat(viewer.get(base).status()).isEqualTo(404);
        assertThat(viewer.get(base + "/members").status()).isEqualTo(404);
        assertThat(viewer.get("/api/v1/workspaces").body().get("lastWorkspaceId")).isNull();
        assertThat(admin.delete(members(ws) + viewer.id(), null).status()).as("already gone").isEqualTo(404);

        assertThat(admin.delete(members(ws) + editor.id(), null).status()).isEqualTo(204);
        assertThat(owner.delete(members(ws) + admin2.id(), null).status()).isEqualTo(204);
        assertThat(admin2.get(base).status()).isEqualTo(404);

        assertThat(auditCount(ws, "member.removed")).isEqualTo(3);
        assertThat(delivered(viewer.email())).extracting(EmailMessage::subject).containsExactly("You were removed from Removal");
        assertThat(((Number) owner.get(base).body().get("memberCount")).intValue()).isEqualTo(2);
        // A removed member can be invited back.
        assertThat(owner.post(base + "/invitations", Map.of("email", viewer.email(), "role", "VIEWER")).status()).isEqualTo(201);
    }

    @Test
    void membersLeaveButTheOwnerMustTransferFirst() {
        Actor owner = actor();
        Actor admin = actor();
        UUID ws = newWorkspace(owner, "Leaving");
        addMember(ws, admin, "ADMIN");
        assertThat(code(owner.post("/api/v1/workspaces/" + ws + "/leave", null))).isEqualTo("OWNER_CANNOT_LEAVE");
        assertThat(transfer(owner, ws, admin.id(), PASSWORD, wsVersion(owner, ws)).status()).isEqualTo(200);
        assertThat(owner.post("/api/v1/workspaces/" + ws + "/leave", null).status()).isEqualTo(204);
        assertThat(roleOf(ws, owner)).isNull();
        assertSingleConsistentOwner(ws);
    }

    // ------------------------------------------------------------ ownership transfer

    @Test
    void transferMakesTheTargetOwnerAndThePreviousOwnerAdmin() {
        Actor owner = actor("Olive Owner");
        Actor ed = actor("Ed Editor");
        UUID ws = newWorkspace(owner, "Handover");
        addMember(ws, ed, "EDITOR");
        String base = "/api/v1/workspaces/" + ws;

        Res r = transfer(owner, ws, ed.id(), PASSWORD, wsVersion(owner, ws));
        assertThat(r.status()).as(String.valueOf(r.body())).isEqualTo(200);
        assertThat(r.str("role")).isEqualTo("ADMIN");
        assertThat(roleOf(ws, ed)).isEqualTo("OWNER");
        assertThat(roleOf(ws, owner)).isEqualTo("ADMIN");
        assertThat(jdbc.queryForObject("select owner_id from workspaces where id = ?", UUID.class, ws)).isEqualTo(ed.id());
        assertSingleConsistentOwner(ws);

        Map<String, Object> meta = jdbc.queryForObject("""
                select jsonb_build_object('actor', actor_id, 'target', resource_id, 'meta', metadata)::text
                  from audit_logs where workspace_id = ? and action = 'workspace.ownership_transferred'""",
                (rs, i) -> {
                    try {
                        return mapper.readValue(rs.getString(1), Map.class);
                    } catch (Exception e) {
                        throw new IllegalStateException(e);
                    }
                }, ws);
        assertThat(meta.get("actor")).isEqualTo(owner.id().toString());
        assertThat(meta.get("target")).isEqualTo(ed.id().toString());
        assertThat((Map<String, Object>) meta.get("meta")).containsEntry("newOwnerPreviousRole", "EDITOR")
                .containsEntry("previousOwnerRole", "ADMIN");

        assertThat(delivered(ed.email())).extracting(EmailMessage::subject).containsExactly("You now own Handover");
        assertThat(mail.sentTo(owner.email())).extracting(EmailMessage::subject)
                .containsExactly("You transferred ownership of Handover");
        assertThat(mail.sentTo(owner.email()).get(0).text()).contains("Ed Editor").contains("now an admin");

        // Immediately: the old owner has admin rights only, the new owner has owner rights.
        assertThat(owner.post(base + "/archive", null).status()).isEqualTo(403);
        assertThat(transfer(owner, ws, ed.id(), PASSWORD, wsVersion(owner, ws)).status()).isEqualTo(403);
        assertThat(owner.patch(base, Map.of("description", "still admin", "version", wsVersion(owner, ws))).status())
                .isEqualTo(200);
        assertThat(changeRole(ed, ws, owner, "VIEWER").status()).as("new owner manages the old one").isEqualTo(200);
        assertThat(ed.post(base + "/archive", null).status()).isEqualTo(200);
        assertThat(ed.post(base + "/restore", null).status()).isEqualTo(200);
    }

    @Test
    void transferFailuresChangeNothing() {
        Actor owner = actor();
        Actor admin = actor();
        Actor editor = actor();
        Actor outsider = actor();
        UUID ws = newWorkspace(owner, "No handover");
        addMember(ws, admin, "ADMIN");
        addMember(ws, editor, "EDITOR");
        long v = wsVersion(owner, ws);

        Res wrong = transfer(owner, ws, admin.id(), "not the password", v);
        assertThat(wrong.status()).isEqualTo(400);
        assertThat(code(wrong)).isEqualTo("INVALID_CURRENT_PASSWORD");
        assertThat(auditCount(ws, "workspace.ownership_transfer_denied")).as("kept although the request failed").isEqualTo(1);

        Res nonMember = transfer(owner, ws, outsider.id(), PASSWORD, v);
        assertThat(nonMember.status()).isEqualTo(404);
        assertThat(code(nonMember)).isEqualTo("MEMBER_NOT_FOUND");
        assertThat(code(transfer(owner, ws, UUID.randomUUID(), PASSWORD, v))).isEqualTo("MEMBER_NOT_FOUND");
        assertThat(code(transfer(owner, ws, owner.id(), PASSWORD, v))).isEqualTo("ALREADY_OWNER");
        Res stale = transfer(owner, ws, admin.id(), PASSWORD, v - 1);
        assertThat(stale.status()).isEqualTo(409);
        assertThat(code(stale)).isEqualTo("VERSION_CONFLICT");

        assertThat(transfer(admin, ws, admin.id(), PASSWORD, v).status()).isEqualTo(403);
        assertThat(transfer(admin, ws, editor.id(), PASSWORD, v).status()).isEqualTo(403);
        assertThat(transfer(editor, ws, editor.id(), PASSWORD, v).status()).isEqualTo(403);
        assertThat(transfer(outsider, ws, outsider.id(), PASSWORD, v).status()).isEqualTo(404);
        assertThat(owner.post("/api/v1/workspaces/" + ws + "/transfer-ownership", Map.of("newOwnerId", admin.id(), "version", v))
                .status()).as("password required").isEqualTo(400);

        assertThat(auditCount(ws, "workspace.ownership_transferred")).isZero();
        assertThat(roleOf(ws, owner)).isEqualTo("OWNER");
        assertThat(wsVersion(owner, ws)).isEqualTo(v);
        assertSingleConsistentOwner(ws);
    }

    @Test
    void transferToADisabledAccountIsRefused() {
        Actor owner = actor();
        Actor ed = actor();
        UUID ws = newWorkspace(owner, "Disabled target");
        addMember(ws, ed, "EDITOR");
        jdbc.update("update users set status = 'DISABLED' where id = ?", ed.id());
        Res r = transfer(owner, ws, ed.id(), PASSWORD, wsVersion(owner, ws));
        assertThat(r.status()).isEqualTo(409);
        assertThat(code(r)).isEqualTo("NEW_OWNER_INACTIVE");
        assertThat(roleOf(ws, owner)).isEqualTo("OWNER");
    }

    @Test
    void transferAttemptsAreRateLimited() {
        Actor owner = actor();
        Actor ed = actor();
        UUID ws = newWorkspace(owner, "Guessing");
        addMember(ws, ed, "EDITOR");
        long v = wsVersion(owner, ws);
        for (int i = 0; i < 5; i++) assertThat(transfer(owner, ws, ed.id(), "guess " + i, v).status()).isEqualTo(400);
        Res limited = transfer(owner, ws, ed.id(), PASSWORD, v);
        assertThat(limited.status()).isEqualTo(429);
        assertThat(roleOf(ws, owner)).isEqualTo("OWNER");
    }

    @Test
    void concurrentTransfersProduceExactlyOneOwner() throws Exception {
        for (int round = 0; round < 3; round++) {
            Actor owner = actor();
            List<Actor> targets = List.of(actor(), actor(), actor(), actor());
            UUID ws = newWorkspace(owner, "Race transfer " + round);
            for (Actor t : targets) addMember(ws, t, "EDITOR");
            long v = wsVersion(owner, ws);
            List<Callable<Integer>> jobs = new ArrayList<>();
            for (Actor t : targets) jobs.add(() -> transfer(owner, ws, t.id(), PASSWORD, v).status());
            List<Integer> r = run(jobs);
            assertThat(r).filteredOn(s -> s == 200).hasSize(1);
            // The losers saw either a changed version or that the caller is no longer the owner.
            assertThat(r).filteredOn(s -> s != 200).allMatch(s -> s == 409 || s == 403);
            assertSingleConsistentOwner(ws);
            assertThat(roleOf(ws, owner)).isEqualTo("ADMIN");
            assertThat(targets.stream().filter(t -> "OWNER".equals(roleOf(ws, t))).count()).isEqualTo(1);
            assertThat(auditCount(ws, "workspace.ownership_transferred")).isEqualTo(1);
        }
    }

    @Test
    void transferRacingRemovalOfTheTargetStaysConsistent() throws Exception {
        for (int round = 0; round < 3; round++) {
            Actor owner = actor();
            Actor ed = actor();
            UUID ws = newWorkspace(owner, "Race removal " + round);
            addMember(ws, ed, "EDITOR");
            long v = wsVersion(owner, ws);
            List<Integer> r = run(List.of(
                    () -> transfer(owner, ws, ed.id(), PASSWORD, v).status(),
                    () -> owner.delete(members(ws) + ed.id(), null).status()));
            assertSingleConsistentOwner(ws);
            if (r.get(0) == 200) {
                assertThat(roleOf(ws, ed)).isEqualTo("OWNER");
                assertThat(r.get(1)).as("owner can't be removed; caller is now admin").isEqualTo(403);
            } else {
                assertThat(r).containsExactly(404, 204);
                assertThat(roleOf(ws, ed)).isNull();
                assertThat(roleOf(ws, owner)).isEqualTo("OWNER");
            }
        }
    }

    // ------------------------------------------------------------ atomicity

    @Test
    void auditAndNotificationAreWrittenOnlyIfTheChangeCommits() {
        Actor owner = actor();
        Actor ed = actor();
        UUID ws = newWorkspace(owner, "Atomic");
        addMember(ws, ed, "EDITOR");
        TransactionTemplate tx = new TransactionTemplate(txm);
        RequestContext ctx = new RequestContext("test", "test");
        SecurityContextHolder.getContext().setAuthentication(new UserAuthentication(new AuthenticatedUser(owner.id(), null)));
        try {
            long v = memberVersion(ws, ed);
            assertThatThrownBy(() -> tx.executeWithoutResult(s -> {
                management.changeRole(ws, ed.id(), new ChangeRoleRequest(WorkspaceRole.VIEWER, v), ctx);
                throw new IllegalStateException("simulated failure after the change");
            })).hasMessageContaining("simulated failure");
            assertThat(roleOf(ws, ed)).isEqualTo("EDITOR");
            assertThat(auditCount(ws, "member.role_changed")).isZero();
            assertThat(jdbc.queryForObject("select count(*) from outbox_events where event_type = ? and aggregate_id = ?",
                    Integer.class, MemberManagementService.EMAIL_ROLE_CHANGED, ws)).isZero();

            tx.executeWithoutResult(s -> management.changeRole(ws, ed.id(), new ChangeRoleRequest(WorkspaceRole.VIEWER, v), ctx));
            assertThat(roleOf(ws, ed)).isEqualTo("VIEWER");
            assertThat(auditCount(ws, "member.role_changed")).isEqualTo(1);
            assertThat(jdbc.queryForObject("select count(*) from outbox_events where event_type = ? and aggregate_id = ?",
                    Integer.class, MemberManagementService.EMAIL_ROLE_CHANGED, ws)).isEqualTo(1);
        } finally {
            SecurityContextHolder.clearContext();
        }
    }

    private static List<Integer> run(List<Callable<Integer>> jobs) throws Exception {
        ExecutorService pool = Executors.newFixedThreadPool(jobs.size());
        try {
            List<Integer> out = new ArrayList<>();
            for (Future<Integer> f : pool.invokeAll(jobs)) out.add(f.get());
            return out;
        } finally {
            pool.shutdownNow();
        }
    }
}
