package com.syncspace.workspace;

import static org.assertj.core.api.Assertions.assertThat;

import com.syncspace.common.security.SecureTokens;
import com.syncspace.notification.email.EmailMessage;
import com.syncspace.support.AuthTestClient;
import com.syncspace.support.AuthTestClient.Res;
import com.syncspace.workspace.service.WorkspaceMaintenance;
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

/** M4: invitation lifecycle, recipient checks, permissions, expiry, rate limits, concurrency. */
@SuppressWarnings("unchecked")
class InvitationIntegrationTest extends WorkspaceIntegrationTestBase {

    @Autowired
    WorkspaceMaintenance maintenance;

    private static String fresh() {
        return "inv" + UUID.randomUUID().toString().replace("-", "").substring(0, 12) + "@example.com";
    }

    private Res invite(Actor a, UUID ws, String email, String role) {
        return a.post("/api/v1/workspaces/" + ws + "/invitations",
                role == null ? Map.of("email", email) : Map.of("email", email, "role", role));
    }

    private UUID invited(Actor a, UUID ws, String email, String role) {
        Res r = invite(a, ws, email, role);
        assertThat(r.status()).as(String.valueOf(r.body())).isEqualTo(201);
        return UUID.fromString(r.str("id"));
    }

    private Res preview(String token) {
        return client().post("/api/v1/invitations/preview", Map.of("token", token));
    }

    private static List<Map<String, Object>> items(Res r) {
        return (List<Map<String, Object>>) r.body().get("items");
    }

    private String status(UUID invitationId) {
        return jdbc.queryForObject("select status from workspace_invitations where id = ?", String.class, invitationId);
    }

    private String roleOf(UUID ws, Actor a) {
        return jdbc.queryForList("select role from workspace_memberships where workspace_id = ? and user_id = ?",
                String.class, ws, a.id()).stream().findFirst().orElse(null);
    }

    @Test
    void inviteEmailPreviewAndAccept() {
        Actor owner = actor("Olivia Owner");
        Actor bob = actor("Bob Invitee");
        UUID ws = newWorkspace(owner, "Launch Team");
        Res created = invite(owner, ws, bob.email().toUpperCase(), "EDITOR");
        assertThat(created.status()).isEqualTo(201);
        assertThat(created.headers().getLocation()).isNotNull();
        assertThat(created.str("email")).as("normalised").isEqualTo(bob.email());
        assertThat(created.str("status")).isEqualTo("PENDING");
        assertThat(created.body().get("canManage")).isEqualTo(true);
        UUID id = UUID.fromString(created.str("id"));

        String token = deliverAndGetToken(bob.email());
        EmailMessage email = mail.sentTo(bob.email()).get(0);
        assertThat(email.subject()).isEqualTo("Olivia Owner invited you to Launch Team on SyncSpace");
        assertThat(email.text()).contains("/invite#token=").contains("as an editor");
        // Only the hash is stored; the sealed token is scrubbed from the outbox after delivery.
        byte[] stored = jdbc.queryForObject("select token_hash from workspace_invitations where id = ?", byte[].class, id);
        assertThat(stored).isEqualTo(SecureTokens.sha256(token));
        assertThat(jdbc.queryForObject("select count(*) from outbox_events where processed_at is not null"
                + " and jsonb_exists(payload, 'secret')", Integer.class)).isZero();

        Res pv = preview(token);
        assertThat(pv.status()).isEqualTo(200);
        assertThat(((Map<String, Object>) pv.body().get("workspace")).get("name")).isEqualTo("Launch Team");
        assertThat(pv.str("inviterName")).isEqualTo("Olivia Owner");
        assertThat(pv.str("role")).isEqualTo("EDITOR");
        assertThat(pv.str("status")).isEqualTo("PENDING");
        assertThat(pv.str("emailHint")).isEqualTo(bob.email().charAt(0) + "•••@example.com");

        Res acc = bob.post("/api/v1/invitations/accept", Map.of("token", token));
        assertThat(acc.status()).as(String.valueOf(acc.body())).isEqualTo(200);
        assertThat(acc.str("workspaceId")).isEqualTo(ws.toString());
        assertThat(acc.str("role")).isEqualTo("EDITOR");
        assertThat(acc.body().get("alreadyMember")).isEqualTo(false);
        assertThat(roleOf(ws, bob)).isEqualTo("EDITOR");
        assertThat(jdbc.queryForObject("select invited_by from workspace_memberships where workspace_id = ? and user_id = ?",
                UUID.class, ws, bob.id())).isEqualTo(owner.id());
        assertThat(bob.get("/api/v1/workspaces/" + ws).str("role")).isEqualTo("EDITOR");
        assertThat(bob.get("/api/v1/workspaces").body().get("lastWorkspaceId")).isEqualTo(ws.toString());
        assertThat(status(id)).isEqualTo("ACCEPTED");
        assertThat(auditCount(ws, "invitation.created")).isEqualTo(1);
        assertThat(auditCount(ws, "invitation.accepted")).isEqualTo(1);
        assertThat(auditCount(ws, "member.joined")).isEqualTo(1);
        // No email address in the append-only audit log.
        assertThat(jdbc.queryForObject("select count(*) from audit_logs where workspace_id = ? and metadata::text ilike ?",
                Integer.class, ws, "%" + bob.email() + "%")).isZero();

        Res again = bob.post("/api/v1/invitations/accept", Map.of("token", token));
        assertThat(again.status()).isEqualTo(410);
        assertThat(code(again)).isEqualTo("INVITATION_ALREADY_USED");
        assertThat(preview(token).str("status")).isEqualTo("ACCEPTED");
    }

    @Test
    void inviteAnswersTheSameWhetherOrNotTheAddressHasAnAccount() {
        Actor owner = actor();
        Actor existing = actor();
        UUID ws = newWorkspace(owner, "Enumeration");
        String nobody = fresh();
        Res a = invite(owner, ws, existing.email(), "VIEWER");
        Res b = invite(owner, ws, nobody, "VIEWER");
        assertThat(a.status()).isEqualTo(b.status()).isEqualTo(201);
        assertThat(a.body().keySet()).isEqualTo(b.body().keySet());
        while (outbox.processBatch() > 0) {}
        assertThat(mail.sentTo(existing.email())).hasSize(1);
        assertThat(mail.sentTo(nobody)).hasSize(1);
        assertThat(mail.sentTo(existing.email()).get(0).subject()).isEqualTo(mail.sentTo(nobody).get(0).subject());

        // The person without an account signs up later with that address and accepts.
        String token = deliverAndGetToken(nobody);
        Actor newcomer = actor("New Comer", nobody);
        assertThat(newcomer.post("/api/v1/invitations/accept", Map.of("token", token)).status()).isEqualTo(200);
        assertThat(roleOf(ws, newcomer)).isEqualTo("VIEWER");
    }

    @Test
    void onlyTheInvitedVerifiedAddressCanAcceptOrReject() {
        Actor owner = actor();
        Actor bob = actor();
        Actor mallory = actor();
        UUID ws = newWorkspace(owner, "Recipient");
        UUID id = invited(owner, ws, bob.email(), "EDITOR");
        String token = deliverAndGetToken(bob.email());

        Res wrong = mallory.post("/api/v1/invitations/accept", Map.of("token", token));
        assertThat(wrong.status()).isEqualTo(403);
        assertThat(code(wrong)).isEqualTo("INVITATION_EMAIL_MISMATCH");
        assertThat((String) wrong.body().get("emailHint")).contains("•••@example.com").doesNotContain(bob.email());
        assertThat(mallory.post("/api/v1/invitations/reject", Map.of("token", token)).status()).isEqualTo(403);
        assertThat(roleOf(ws, mallory)).isNull();

        assertThat(client().post("/api/v1/invitations/accept", Map.of("token", token)).status()).as("anonymous").isEqualTo(401);

        jdbc.update("update users set email_verified_at = null where id = ?", bob.id());
        Res unverified = bob.post("/api/v1/invitations/accept", Map.of("token", token));
        assertThat(unverified.status()).isEqualTo(403);
        assertThat(code(unverified)).isEqualTo("EMAIL_NOT_VERIFIED");
        assertThat(items(bob.get("/api/v1/me/invitations"))).isEmpty();
        jdbc.update("update users set email_verified_at = now() where id = ?", bob.id());

        assertThat(status(id)).isEqualTo("PENDING");
        assertThat(bob.post("/api/v1/invitations/accept", Map.of("token", token)).status()).isEqualTo(200);
    }

    @Test
    void unknownAndMalformedTokensGetOneAnswer() {
        Res unknown = preview(SecureTokens.newToken());
        assertThat(unknown.status()).isEqualTo(404);
        assertThat(code(unknown)).isEqualTo("INVITATION_NOT_FOUND");
        Actor a = actor();
        Res acc = a.post("/api/v1/invitations/accept", Map.of("token", SecureTokens.newToken()));
        assertThat(acc.status()).isEqualTo(404);
        assertThat(acc.body().get("detail")).isEqualTo(unknown.body().get("detail"));
        assertThat(preview("x".repeat(129)).status()).isEqualTo(400);
        assertThat(preview("").status()).isEqualTo(400);
    }

    @Test
    void rejectingLeavesNoMembership() {
        Actor owner = actor();
        Actor bob = actor();
        UUID ws = newWorkspace(owner, "Rejected");
        UUID id = invited(owner, ws, bob.email(), "ADMIN");
        String token = deliverAndGetToken(bob.email());
        assertThat(bob.post("/api/v1/invitations/reject", Map.of("token", token)).status()).isEqualTo(204);
        assertThat(status(id)).isEqualTo("REJECTED");
        assertThat(roleOf(ws, bob)).isNull();
        assertThat(code(bob.post("/api/v1/invitations/accept", Map.of("token", token)))).isEqualTo("INVITATION_ALREADY_USED");
        assertThat(auditCount(ws, "invitation.rejected")).isEqualTo(1);
        // A new invitation can be sent afterwards.
        assertThat(invite(owner, ws, bob.email(), "EDITOR").status()).isEqualTo(201);
    }

    @Test
    void whoCanInviteWhom() {
        Actor owner = actor();
        Actor admin = actor();
        Actor editor = actor();
        Actor viewer = actor();
        Actor outsider = actor();
        UUID ws = newWorkspace(owner, "Who invites");
        addMember(ws, admin, "ADMIN");
        addMember(ws, editor, "EDITOR");
        addMember(ws, viewer, "VIEWER");
        String base = "/api/v1/workspaces/" + ws + "/invitations";

        assertThat(invite(editor, ws, fresh(), "VIEWER").status()).isEqualTo(403);
        assertThat(invite(viewer, ws, fresh(), "VIEWER").status()).isEqualTo(403);
        assertThat(editor.get(base).status()).isEqualTo(403);
        assertThat(invite(outsider, ws, fresh(), "VIEWER").status()).isEqualTo(404);
        assertThat(outsider.get(base).status()).isEqualTo(404);

        assertThat(invite(admin, ws, fresh(), "EDITOR").status()).isEqualTo(201);
        assertThat(invite(admin, ws, fresh(), "VIEWER").status()).isEqualTo(201);
        Res adminAsAdmin = invite(admin, ws, fresh(), "ADMIN");
        assertThat(adminAsAdmin.status()).isEqualTo(403);
        assertThat(code(adminAsAdmin)).isEqualTo("INVITE_ROLE_FORBIDDEN");
        assertThat(invite(owner, ws, fresh(), "ADMIN").status()).isEqualTo(201);
        assertThat(invite(owner, ws, fresh(), "OWNER").status()).isEqualTo(400);

        // Admins see the owner's ADMIN invitation but can't resend or revoke it.
        UUID ownersAdminInvite = UUID.fromString(items(admin.get(base + "?status=PENDING")).stream()
                .filter(m -> "ADMIN".equals(m.get("role"))).findFirst().orElseThrow().get("id").toString());
        assertThat(items(admin.get(base)).stream().filter(m -> "ADMIN".equals(m.get("role"))).findFirst().orElseThrow()
                .get("canManage")).isEqualTo(false);
        assertThat(admin.delete(base + "/" + ownersAdminInvite, null).status()).isEqualTo(403);
        jdbc.update("update workspace_invitations set last_sent_at = now() - interval '2 minutes' where id = ?", ownersAdminInvite);
        assertThat(admin.post(base + "/" + ownersAdminInvite + "/resend", null).status()).isEqualTo(403);

        // The owner can turn admin invitations off.
        Res detail = owner.get("/api/v1/workspaces/" + ws);
        Map<String, Object> prefs = new java.util.HashMap<>((Map<String, Object>) detail.body().get("preferences"));
        prefs.put("adminsCanInvite", false);
        assertThat(owner.patch("/api/v1/workspaces/" + ws, Map.of("preferences", prefs, "version", version(detail))).status())
                .isEqualTo(200);
        Res off = invite(admin, ws, fresh(), "VIEWER");
        assertThat(off.status()).isEqualTo(403);
        assertThat((String) off.body().get("detail")).contains("turned off");
        assertThat(invite(owner, ws, fresh(), "VIEWER").status()).isEqualTo(201);
    }

    @Test
    void addressRulesDuplicatesAndDefaults() {
        Actor owner = actor();
        Actor member = actor();
        UUID ws = newWorkspace(owner, "Rules");
        addMember(ws, member, "VIEWER");
        assertThat(invite(owner, ws, "not-an-email", "VIEWER").status()).isEqualTo(400);
        assertThat(invite(owner, ws, "a".repeat(250) + "@x.io", "VIEWER").status()).isEqualTo(400);

        Res already = invite(owner, ws, member.email(), "EDITOR");
        assertThat(already.status()).isEqualTo(409);
        assertThat(code(already)).isEqualTo("ALREADY_MEMBER");

        String e = fresh();
        UUID first = invited(owner, ws, e, null);
        assertThat(jdbc.queryForObject("select role from workspace_invitations where id = ?", String.class, first))
                .as("workspace default role").isEqualTo("EDITOR");
        Res dup = invite(owner, ws, e.toUpperCase(), "VIEWER");
        assertThat(dup.status()).isEqualTo(409);
        assertThat(code(dup)).isEqualTo("INVITATION_PENDING");
        assertThat(dup.body().get("invitationId")).isEqualTo(first.toString());

        Res detail = owner.get("/api/v1/workspaces/" + ws);
        Map<String, Object> prefs = new java.util.HashMap<>((Map<String, Object>) detail.body().get("preferences"));
        prefs.put("allowedEmailDomains", List.of("acme.test"));
        prefs.put("defaultInviteRole", "VIEWER");
        assertThat(owner.patch("/api/v1/workspaces/" + ws, Map.of("preferences", prefs, "version", version(detail))).status())
                .isEqualTo(200);
        Res domain = invite(owner, ws, fresh(), null);
        assertThat(domain.status()).isEqualTo(400);
        assertThat(code(domain)).isEqualTo("EMAIL_DOMAIN_NOT_ALLOWED");
        Res ok = invite(owner, ws, "someone@ACME.test", null);
        assertThat(ok.status()).isEqualTo(201);
        assertThat(ok.str("role")).isEqualTo("VIEWER");
    }

    @Test
    void resendRotatesTheTokenWithCooldownAndCap() {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Resend");
        String e = fresh();
        UUID id = invited(owner, ws, e, "EDITOR");
        String oldToken = deliverAndGetToken(e);
        String path = "/api/v1/workspaces/" + ws + "/invitations/" + id + "/resend";

        Res soon = owner.post(path, null);
        assertThat(soon.status()).isEqualTo(429);
        assertThat(code(soon)).isEqualTo("RESEND_TOO_SOON");

        jdbc.update("update workspace_invitations set last_sent_at = now() - interval '2 minutes' where id = ?", id);
        Res again = owner.post(path, null);
        assertThat(again.status()).isEqualTo(200);
        assertThat(((Number) again.body().get("sendCount")).intValue()).isEqualTo(2);
        String newToken = deliverAndGetToken(e);
        assertThat(newToken).isNotEqualTo(oldToken);
        assertThat(preview(oldToken).status()).as("old link dead").isEqualTo(404);
        assertThat(preview(newToken).str("status")).isEqualTo("PENDING");
        assertThat(auditCount(ws, "invitation.resent")).isEqualTo(1);

        jdbc.update("update workspace_invitations set send_count = 5, last_sent_at = now() - interval '2 minutes' where id = ?", id);
        Res capped = owner.post(path, null);
        assertThat(capped.status()).isEqualTo(409);
        assertThat(code(capped)).isEqualTo("RESEND_LIMIT_REACHED");
    }

    @Test
    void revokeKillsTheLinkAndStaysInItsWorkspace() {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Revoke");
        UUID other = newWorkspace(owner, "Other");
        String e = fresh();
        UUID id = invited(owner, ws, e, "EDITOR");
        String token = deliverAndGetToken(e);
        assertThat(owner.delete("/api/v1/workspaces/" + other + "/invitations/" + id, null).status())
                .as("id from another workspace").isEqualTo(404);
        assertThat(owner.delete("/api/v1/workspaces/" + ws + "/invitations/" + id, null).status()).isEqualTo(204);
        Res again = owner.delete("/api/v1/workspaces/" + ws + "/invitations/" + id, null);
        assertThat(again.status()).isEqualTo(409);
        assertThat(code(again)).isEqualTo("INVITATION_NOT_PENDING");
        Actor recipient = actor("Recipient", e);
        Res acc = recipient.post("/api/v1/invitations/accept", Map.of("token", token));
        assertThat(acc.status()).isEqualTo(410);
        assertThat(code(acc)).isEqualTo("INVITATION_REVOKED");
        assertThat(auditCount(ws, "invitation.revoked")).isEqualTo(1);
    }

    @Test
    void expiredInvitationsAreRefusedSweptAndReplaceable() {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Expiry");
        String e = fresh();
        UUID id = invited(owner, ws, e, "VIEWER");
        String token = deliverAndGetToken(e);
        jdbc.update("""
                update workspace_invitations set created_at = now() - interval '9 days',
                       expires_at = now() - interval '1 day' where id = ?""", id);
        assertThat(preview(token).str("status")).isEqualTo("EXPIRED");
        Actor recipient = actor("Late", e);
        Res late = recipient.post("/api/v1/invitations/accept", Map.of("token", token));
        assertThat(late.status()).isEqualTo(410);
        assertThat(code(late)).isEqualTo("INVITATION_EXPIRED");
        String base = "/api/v1/workspaces/" + ws + "/invitations";
        assertThat(items(owner.get(base + "?status=EXPIRED"))).extracting(m -> m.get("id")).containsExactly(id.toString());
        assertThat(items(owner.get(base + "?status=PENDING"))).isEmpty();

        assertThat(maintenance.expireInvitations()).isGreaterThanOrEqualTo(1);
        assertThat(status(id)).isEqualTo("EXPIRED");
        assertThat(auditCount(ws, "invitation.expired")).isEqualTo(1);
        assertThat(invite(owner, ws, e, "VIEWER").status()).as("re-invite after expiry").isEqualTo(201);

        // Re-inviting before the sweeper runs retires the stale row instead of colliding with it.
        String e2 = fresh();
        UUID stale = invited(owner, ws, e2, "VIEWER");
        jdbc.update("""
                update workspace_invitations set created_at = now() - interval '9 days',
                       expires_at = now() - interval '1 day' where id = ?""", stale);
        assertThat(invite(owner, ws, e2, "EDITOR").status()).isEqualTo(201);
        assertThat(status(stale)).isEqualTo("EXPIRED");
    }

    @Test
    void myInvitationsListAcceptAndRejectById() {
        Actor o1 = actor("Owner One");
        Actor o2 = actor("Owner Two");
        Actor me = actor();
        Actor someoneElse = actor();
        UUID w1 = newWorkspace(o1, "First");
        UUID w2 = newWorkspace(o2, "Second");
        UUID w3 = newWorkspace(o2, "Archived later");
        UUID i1 = invited(o1, w1, me.email(), "VIEWER");
        UUID i2 = invited(o2, w2, me.email(), "ADMIN");
        invited(o2, w3, me.email(), "EDITOR");
        invited(o1, w1, someoneElse.email(), "VIEWER");
        assertThat(o2.post("/api/v1/workspaces/" + w3 + "/archive", null).status()).isEqualTo(200);

        Res mine = me.get("/api/v1/me/invitations");
        assertThat(items(mine)).extracting(m -> m.get("id")).containsExactlyInAnyOrder(i1.toString(), i2.toString());
        assertThat(items(mine)).extracting(m -> m.get("inviterName")).contains("Owner One", "Owner Two");

        assertThat(someoneElse.post("/api/v1/me/invitations/" + i1 + "/accept", null).status())
                .as("not addressed to them").isEqualTo(404);
        Res acc = me.post("/api/v1/me/invitations/" + i1 + "/accept", null);
        assertThat(acc.status()).isEqualTo(200);
        assertThat(roleOf(w1, me)).isEqualTo("VIEWER");
        assertThat(me.post("/api/v1/me/invitations/" + i2 + "/reject", null).status()).isEqualTo(204);
        assertThat(roleOf(w2, me)).isNull();
        assertThat(items(me.get("/api/v1/me/invitations"))).isEmpty();
    }

    @Test
    void invitationsToArchivedWorkspacesCannotBeUsedOrDescribed() {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Secret Project");
        String e = fresh();
        invited(owner, ws, e, "EDITOR");
        String token = deliverAndGetToken(e);
        owner.post("/api/v1/workspaces/" + ws + "/archive", null);
        Res pv = preview(token);
        assertThat(pv.status()).isEqualTo(200);
        assertThat(pv.body().get("workspace")).isNull();
        assertThat(pv.str("inviterName")).isNull();
        Actor recipient = actor("R", e);
        assertThat(code(recipient.post("/api/v1/invitations/accept", Map.of("token", token)))).isEqualTo("INVITATION_REVOKED");
        assertThat(roleOf(ws, recipient)).isNull();
    }

    @Test
    void acceptingWhenAlreadyAMemberKeepsTheExistingRole() {
        Actor owner = actor();
        Actor bob = actor();
        UUID ws = newWorkspace(owner, "Already");
        invited(owner, ws, bob.email(), "VIEWER");
        String token = deliverAndGetToken(bob.email());
        addMember(ws, bob, "ADMIN");
        Res acc = bob.post("/api/v1/invitations/accept", Map.of("token", token));
        assertThat(acc.status()).isEqualTo(200);
        assertThat(acc.body().get("alreadyMember")).isEqualTo(true);
        assertThat(acc.str("role")).isEqualTo("ADMIN");
        assertThat(roleOf(ws, bob)).isEqualTo("ADMIN");
        assertThat(auditCount(ws, "member.joined")).isZero();
    }

    @Test
    void listPaginatesNewestFirstAndFiltersByStatus() {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Paging");
        List<UUID> ids = new ArrayList<>();
        for (int i = 0; i < 5; i++) ids.add(invited(owner, ws, fresh(), "VIEWER"));
        owner.delete("/api/v1/workspaces/" + ws + "/invitations/" + ids.get(0), null);
        String base = "/api/v1/workspaces/" + ws + "/invitations";
        List<Object> seen = new ArrayList<>();
        String cursor = null;
        do {
            Res page = owner.get(base + "?limit=2" + (cursor == null ? "" : "&cursor=" + cursor));
            assertThat(page.status()).isEqualTo(200);
            items(page).forEach(m -> seen.add(m.get("id")));
            cursor = (String) page.body().get("nextCursor");
        } while (cursor != null);
        List<Object> expected = new ArrayList<>(ids.stream().map(UUID::toString).toList());
        java.util.Collections.reverse(expected);
        assertThat(seen).containsExactlyElementsOf(expected);
        assertThat(items(owner.get(base + "?status=REVOKED"))).extracting(m -> m.get("id")).containsExactly(ids.get(0).toString());
        assertThat(items(owner.get(base + "?status=PENDING"))).hasSize(4);
        assertThat(owner.get(base + "?cursor=%%%").status()).isEqualTo(400);
    }

    @Test
    void emailEscapesUserControlledNames() {
        Actor owner = actor("<b>Eve</b>");
        UUID ws = newWorkspace(owner, "Team <script>alert(1)</script>");
        String e = fresh();
        invited(owner, ws, e, "VIEWER");
        while (outbox.processBatch() > 0) {}
        EmailMessage m = mail.sentTo(e).get(0);
        assertThat(m.html()).doesNotContain("<script>").doesNotContain("<b>Eve</b>").contains("&lt;script&gt;");
    }

    @Test
    void rateLimits() {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Limits");
        for (int i = 0; i < 30; i++) assertThat(invite(owner, ws, fresh(), "VIEWER").status()).isEqualTo(201);
        Res limited = invite(owner, ws, fresh(), "VIEWER");
        assertThat(limited.status()).isEqualTo(429);
        assertThat(limited.headers().getFirst("Retry-After")).isNotNull();

        AuthTestClient anon = client();
        int last = 0;
        for (int i = 0; i < 31; i++) last = anon.post("/api/v1/invitations/preview", Map.of("token", SecureTokens.newToken())).status();
        assertThat(last).as("token guessing is throttled per IP").isEqualTo(429);
    }

    @Test
    void concurrentAcceptsUseTheInvitationOnce() throws Exception {
        Actor owner = actor();
        Actor bob = actor();
        UUID ws = newWorkspace(owner, "Race accept");
        UUID id = invited(owner, ws, bob.email(), "EDITOR");
        String token = deliverAndGetToken(bob.email());
        List<Integer> statuses = parallel(6, () -> bob.post("/api/v1/invitations/accept", Map.of("token", token)).status());
        assertThat(statuses).filteredOn(s -> s == 200).hasSize(1);
        assertThat(statuses).filteredOn(s -> s != 200).allMatch(s -> s == 410);
        assertThat(status(id)).isEqualTo("ACCEPTED");
        assertThat(auditCount(ws, "member.joined")).isEqualTo(1);
    }

    @Test
    void acceptRacingRevokeEndsConsistently() throws Exception {
        for (int round = 0; round < 5; round++) {
            Actor owner = actor();
            Actor bob = actor();
            UUID ws = newWorkspace(owner, "Race revoke " + round);
            UUID id = invited(owner, ws, bob.email(), "EDITOR");
            String token = deliverAndGetToken(bob.email());
            List<Callable<Integer>> jobs = List.of(
                    () -> bob.post("/api/v1/invitations/accept", Map.of("token", token)).status(),
                    () -> owner.delete("/api/v1/workspaces/" + ws + "/invitations/" + id, null).status());
            List<Integer> r = run(jobs);
            String st = status(id);
            if ("ACCEPTED".equals(st)) {
                assertThat(r).containsExactly(200, 409);
                assertThat(roleOf(ws, bob)).isEqualTo("EDITOR");
            } else {
                assertThat(st).isEqualTo("REVOKED");
                assertThat(r).containsExactly(410, 204);
                assertThat(roleOf(ws, bob)).isNull();
            }
        }
    }

    private static List<Integer> parallel(int n, Callable<Integer> job) throws Exception {
        List<Callable<Integer>> jobs = new ArrayList<>();
        for (int i = 0; i < n; i++) jobs.add(job);
        return run(jobs);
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
