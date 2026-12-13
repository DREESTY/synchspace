package com.syncspace.workspace;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.syncspace.activity.AuditRedactor;
import com.syncspace.activity.AuditService;
import com.syncspace.activity.AuditService.AuditEvent;
import com.syncspace.common.id.Ids;
import com.syncspace.support.AuthTestClient.Res;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.Statement;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.HttpMethod;

/** M6: audit history API — access, isolation, filters, paging, details, redaction, integrity. */
@SuppressWarnings("unchecked")
class AuditLogIntegrationTest extends WorkspaceIntegrationTestBase {

    @Autowired
    AuditService auditService;

    private static String path(UUID ws) {
        return "/api/v1/workspaces/" + ws + "/audit-events";
    }

    private static List<Map<String, Object>> items(Res r) {
        return (List<Map<String, Object>>) r.body().get("items");
    }

    private static List<String> actions(Res r) {
        return items(r).stream().map(m -> (String) m.get("action")).toList();
    }

    /** Inserts raw rows (the app role may INSERT) at a given time, for paging and filter tests. */
    private UUID insert(UUID ws, UUID actor, String action, String type, UUID target, Instant at, String metaJson) {
        UUID id = Ids.newId();
        jdbc.update("""
                insert into audit_logs (id, workspace_id, actor_id, action, resource_type, resource_id, metadata, created_at)
                values (?, ?, ?, ?, ?, ?, cast(? as jsonb), ?)""", id, ws, actor, action, type, target, metaJson,
                java.sql.Timestamp.from(at));
        return id;
    }

    private List<Object> pageAll(Actor a, UUID ws, String query, int limit) {
        List<Object> ids = new ArrayList<>();
        String cursor = null;
        int guard = 0;
        do {
            Res page = a.get(path(ws) + "?limit=" + limit + query + (cursor == null ? "" : "&cursor=" + cursor));
            assertThat(page.status()).as(String.valueOf(page.body())).isEqualTo(200);
            items(page).forEach(m -> ids.add(m.get("id")));
            cursor = (String) page.body().get("nextCursor");
        } while (cursor != null && ++guard < 1000);
        return ids;
    }

    // ------------------------------------------------------------ access

    @Test
    void onlyOwnersAndAdminsOfThatWorkspaceCanReadIt() {
        Actor owner = actor();
        Actor admin = actor();
        Actor editor = actor();
        Actor viewer = actor();
        Actor outsider = actor();
        UUID ws = newWorkspace(owner, "Audited");
        UUID theirs = newWorkspace(outsider, "Theirs");
        addMember(ws, admin, "ADMIN");
        addMember(ws, editor, "EDITOR");
        addMember(ws, viewer, "VIEWER");

        assertThat(owner.get(path(ws)).status()).isEqualTo(200);
        assertThat(admin.get(path(ws)).status()).isEqualTo(200);
        assertThat(editor.get(path(ws)).status()).isEqualTo(403);
        assertThat(viewer.get(path(ws)).status()).isEqualTo(403);
        Res cross = outsider.get(path(ws));
        assertThat(cross.status()).isEqualTo(404);
        assertThat(code(cross)).isEqualTo("WORKSPACE_NOT_FOUND");
        assertThat(owner.get(path(theirs)).status()).as("owner of A asking for B").isEqualTo(404);
        assertThat(owner.get(path(UUID.randomUUID())).status()).isEqualTo(404);
        assertThat(client().get(path(ws), null).status()).as("anonymous").isEqualTo(401);
        assertThat(owner.client().get(path(ws), "not-a-jwt").status()).isEqualTo(401);

        // Read-only: no way to write, change or delete history over HTTP.
        for (HttpMethod m : List.of(HttpMethod.POST, HttpMethod.PUT, HttpMethod.PATCH, HttpMethod.DELETE)) {
            assertThat(owner.call(m, path(ws), Map.of("action", "x")).status()).as(m.name()).isEqualTo(405);
        }

        // The editor's attempt is itself on record.
        Res log = owner.get(path(ws) + "?action=workspace.permission_denied");
        assertThat(items(log)).extracting(m -> ((Map<String, Object>) m.get("actor")).get("id"))
                .contains(editor.id().toString(), viewer.id().toString());
        assertThat(items(log)).extracting(m -> ((Map<String, Object>) m.get("metadata")).get("permission"))
                .containsOnly("VIEW_AUDIT_LOG");

        // Archived workspaces: no audit access through the active API (owner restores first).
        owner.post("/api/v1/workspaces/" + ws + "/archive", null);
        assertThat(admin.get(path(ws)).status()).isEqualTo(404);
    }

    @Test
    void historyNeverMixesWorkspaces() {
        Actor owner = actor();
        UUID a = newWorkspace(owner, "Alpha");
        UUID b = newWorkspace(owner, "Beta");
        owner.post("/api/v1/workspaces/" + b + "/invitations", Map.of("email", "x" + UUID.randomUUID() + "@example.com"));
        Set<Object> expectedA = new HashSet<>(jdbc.queryForList("select id::text from audit_logs where workspace_id = ?",
                Object.class, a));
        Set<Object> seenA = new HashSet<>(pageAll(owner, a, "", 2));
        assertThat(seenA).isEqualTo(expectedA);
        assertThat(actions(owner.get(path(a)))).doesNotContain("invitation.created");
        // Filters can't widen the scope: B's invitation id as a target filter in A finds nothing.
        UUID invB = jdbc.queryForObject("select id from workspace_invitations where workspace_id = ?", UUID.class, b);
        assertThat(items(owner.get(path(a) + "?targetId=" + invB))).isEmpty();
        assertThat(items(owner.get(path(b) + "?targetId=" + invB))).hasSize(1);
    }

    // ------------------------------------------------------------ filters, sorting, paging

    @Test
    void everyFilter() {
        Actor owner = actor();
        Actor admin = actor("Ada Admin");
        UUID ws = newWorkspace(owner, "Filters");
        addMember(ws, admin, "ADMIN");
        Instant t0 = Instant.parse("2026-01-01T00:00:00Z");
        UUID target = UUID.randomUUID();
        insert(ws, owner.id(), "member.role_changed", "USER", target, t0, "{}");
        insert(ws, admin.id(), "member.removed", "USER", target, t0.plus(1, ChronoUnit.DAYS), "{}");
        insert(ws, admin.id(), "invitation.created", "INVITATION", UUID.randomUUID(), t0.plus(2, ChronoUnit.DAYS), "{}");
        insert(ws, null, "invitation.expired", "INVITATION", UUID.randomUUID(), t0.plus(3, ChronoUnit.DAYS), "{}");
        String range = "&from=2025-12-31T00:00:00Z&to=2026-01-10T00:00:00Z";

        assertThat(actions(owner.get(path(ws) + "?actorId=" + admin.id() + range)))
                .containsExactly("invitation.created", "member.removed");
        assertThat(actions(owner.get(path(ws) + "?action=member.removed&action=invitation.expired" + range)))
                .containsExactly("invitation.expired", "member.removed");
        assertThat(actions(owner.get(path(ws) + "?category=invitation" + range)))
                .containsExactly("invitation.expired", "invitation.created");
        assertThat(actions(owner.get(path(ws) + "?targetType=USER" + range)))
                .containsExactly("member.removed", "member.role_changed");
        assertThat(actions(owner.get(path(ws) + "?targetId=" + target)))
                .containsExactly("member.removed", "member.role_changed");
        assertThat(actions(owner.get(path(ws) + "?from=2026-01-02T00:00:00Z&to=2026-01-04T00:00:00Z")))
                .as("from inclusive, to exclusive").containsExactly("invitation.created", "member.removed");
        assertThat(actions(owner.get(path(ws) + "?order=ASC" + range)))
                .containsExactly("member.role_changed", "member.removed", "invitation.created", "invitation.expired");
        assertThat(actions(owner.get(path(ws) + "?actorId=" + admin.id() + "&category=member&targetId=" + target + range)))
                .containsExactly("member.removed");
        // System events have no actor.
        Map<String, Object> expired = items(owner.get(path(ws) + "?action=invitation.expired")).get(0);
        assertThat(expired.get("actor")).isNull();
        assertThat(((Map<String, Object>) items(owner.get(path(ws) + "?actorId=" + admin.id() + range)).get(0).get("actor")))
                .containsEntry("fullName", "Ada Admin").doesNotContainKey("email");

        for (String bad : List.of("?action=DROP%20TABLE", "?action=a%25", "?category=member.%25", "?targetType=users",
                "?from=2026-01-02T00:00:00Z&to=2026-01-01T00:00:00Z", "?from=yesterday", "?actorId=nope", "?order=RANDOM",
                "?cursor=xyz!")) {
            assertThat(owner.get(path(ws) + bad).status()).as(bad).isEqualTo(400);
        }
        StringBuilder many = new StringBuilder("?");
        for (int i = 0; i < 21; i++) many.append("action=a").append(i).append('&');
        assertThat(owner.get(path(ws) + many).status()).isEqualTo(400);
    }

    @Test
    @SuppressWarnings("unchecked")
    void documentTargetsCanBeFilteredOnAndNeverCarryALabel() {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Pages audit");
        UUID other = newWorkspace(owner, "Other pages audit");
        Instant t0 = Instant.parse("2026-02-01T00:00:00Z");
        UUID page = UUID.randomUUID();
        UUID file = UUID.randomUUID();
        insert(ws, owner.id(), "document.created", "DOCUMENT", page, t0, "{\"visibility\":\"PRIVATE\"}");
        insert(ws, owner.id(), "document.updated", "DOCUMENT", page, t0.plus(1, ChronoUnit.HOURS), "{\"fields\":[\"title\"]}");
        insert(ws, owner.id(), "document.trashed", "DOCUMENT", UUID.randomUUID(), t0.plus(2, ChronoUnit.HOURS), "{\"count\":1}");
        insert(ws, owner.id(), "attachment.uploaded", "ATTACHMENT", file, t0.plus(3, ChronoUnit.HOURS), "{}");
        insert(ws, owner.id(), "member.role_changed", "USER", owner.id(), t0.plus(4, ChronoUnit.HOURS), "{}");
        // The same page id in another workspace never shows up here.
        insert(other, owner.id(), "document.updated", "DOCUMENT", page, t0.plus(5, ChronoUnit.HOURS), "{}");
        String range = "&from=2026-01-31T00:00:00Z&to=2026-02-02T00:00:00Z";

        assertThat(actions(owner.get(path(ws) + "?targetType=DOCUMENT" + range)))
                .containsExactly("document.trashed", "document.updated", "document.created");
        assertThat(actions(owner.get(path(ws) + "?targetType=DOCUMENT&targetId=" + page)))
                .containsExactly("document.updated", "document.created");
        assertThat(actions(owner.get(path(ws) + "?targetType=DOCUMENT&category=document&action=document.updated" + range)))
                .containsExactly("document.updated");
        // The existing filters are unchanged alongside it.
        assertThat(actions(owner.get(path(ws) + "?targetType=USER" + range))).containsExactly("member.role_changed");
        assertThat(actions(owner.get(path(ws) + "?category=attachment" + range))).containsExactly("attachment.uploaded");
        assertThat(actions(owner.get(path(ws) + "?" + range.substring(1))))
                .containsExactly("member.role_changed", "attachment.uploaded", "document.trashed", "document.updated",
                        "document.created");

        // Pages and files get no label: titles and file names never enter the log.
        for (Map<String, Object> e : items(owner.get(path(ws) + "?category=document" + range))) {
            Map<String, Object> target = (Map<String, Object>) e.get("target");
            assertThat(target).containsEntry("type", "DOCUMENT").doesNotContainKey("label");
        }
        Map<String, Object> upload = (Map<String, Object>) items(owner.get(path(ws) + "?category=attachment" + range))
                .get(0).get("target");
        assertThat(upload).containsEntry("type", "ATTACHMENT").doesNotContainKey("label");

        // Only the four documented target types can be filtered on.
        for (String bad : List.of("?targetType=ATTACHMENT", "?targetType=document", "?targetType=DOCUMENTS")) {
            assertThat(owner.get(path(ws) + bad).status()).as(bad).isEqualTo(400);
        }
    }

    @Test
    void keysetPagingHasNoGapsOrDuplicatesEvenWithIdenticalTimestamps() {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Paging");
        Instant same = Instant.parse("2025-06-01T12:00:00Z");
        for (int i = 0; i < 40; i++) insert(ws, owner.id(), "test.same_time", null, null, same, "{}");
        for (int i = 0; i < 25; i++) insert(ws, owner.id(), "test.spread", null, null, same.plusSeconds(i), "{}");
        List<Object> desc = jdbc.queryForList(
                "select id::text from audit_logs where workspace_id = ? order by created_at desc, id desc", Object.class, ws);
        List<Object> asc = new ArrayList<>(desc);
        java.util.Collections.reverse(asc);

        assertThat(pageAll(owner, ws, "", 7)).containsExactlyElementsOf(desc);
        assertThat(pageAll(owner, ws, "&order=ASC", 7)).containsExactlyElementsOf(asc);
        assertThat(pageAll(owner, ws, "&action=test.same_time", 6)).hasSize(40).doesNotHaveDuplicates();

        Res first = owner.get(path(ws) + "?limit=5");
        String cursor = (String) first.body().get("nextCursor");
        assertThat(owner.get(path(ws) + "?order=ASC&cursor=" + cursor).status()).as("cursor bound to order").isEqualTo(400);
        assertThat(items(owner.get(path(ws) + "?limit=0"))).hasSize(1);
        assertThat(items(owner.get(path(ws) + "?limit=100000"))).hasSize(desc.size()); // capped at 200 ≥ 66
        assertThat(items(owner.get(path(ws)))).hasSize(50);
    }

    @Test
    void filteredQueriesUseTheWorkspaceIndexes() throws Exception {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Large");
        jdbc.update("""
                insert into audit_logs (id, workspace_id, actor_id, action, resource_type, resource_id, metadata, created_at)
                select gen_random_uuid(), ?, ?, 'test.bulk.' || (g % 7), 'USER', ?, '{}'::jsonb,
                       now() - make_interval(secs => g)
                  from generate_series(1, 20000) g""", ws, owner.id(), owner.id());
        try (Connection c = DriverManager.getConnection(syncspaceJdbcUrl(), "syncspace_migrator", MIGRATOR_PW);
                Statement s = c.createStatement()) {
            s.execute("analyze audit_logs");
        }
        String base = "select id from audit_logs where workspace_id = '" + ws + "'";
        assertThat(plan(base + " and actor_id = '" + owner.id() + "' order by created_at desc, id desc limit 51"))
                .containsAnyOf("audit_logs_ws_actor_idx", "audit_logs_workspace_idx").doesNotContain("Seq Scan");
        assertThat(plan(base + " and action = 'test.bulk.3' order by created_at desc, id desc limit 51"))
                .contains("audit_logs_ws_action_idx").doesNotContain("Seq Scan");
        assertThat(plan(base + " order by created_at desc, id desc limit 51"))
                .contains("audit_logs_workspace_idx").doesNotContain("Sort");
        assertThat(plan(base + " order by created_at, id limit 51")).as("ASC scans the same index backwards")
                .contains("Scan Backward using audit_logs_workspace_idx").doesNotContain("Sort");
        long started = System.nanoTime();
        assertThat(pageAll(owner, ws, "&action=test.bulk.3", 200)).hasSizeGreaterThanOrEqualTo(2857);
        assertThat((System.nanoTime() - started) / 1_000_000).as("15 pages over 20k rows").isLessThan(15_000);
    }

    private String plan(String sql) {
        return String.join("\n", jdbc.queryForList("explain " + sql, String.class));
    }

    // ------------------------------------------------------------ details

    @Test
    void eventsCarryActorTargetTraceIdAndBeforeAfterValues() {
        Actor owner = actor("Olive Owner");
        Actor ed = actor("Ed Editor");
        UUID ws = newWorkspace(owner, "Details");
        addMember(ws, ed, "EDITOR");
        long v = version(owner.get("/api/v1/workspaces/" + ws));
        Res upd = owner.patch("/api/v1/workspaces/" + ws, Map.of("description", "New text", "iconEmoji", "🚀",
                "preferences", Map.of("adminsCanInvite", false, "allowedEmailDomains", List.of(),
                        "invitationExpiryDays", 14, "defaultInviteRole", "VIEWER"), "version", v));
        assertThat(upd.status()).isEqualTo(200);
        String traceId = upd.headers().getFirst("X-Request-Id");
        long mv = jdbc.queryForObject("select version from workspace_memberships where workspace_id = ? and user_id = ?",
                Long.class, ws, ed.id());
        owner.patch("/api/v1/workspaces/" + ws + "/members/" + ed.id(), Map.of("role", "VIEWER", "version", mv));
        String inviteEmail = "label" + UUID.randomUUID().toString().substring(0, 8) + "@example.com";
        owner.post("/api/v1/workspaces/" + ws + "/invitations", Map.of("email", inviteEmail));

        Map<String, Object> updated = items(owner.get(path(ws) + "?action=workspace.updated")).get(0);
        assertThat(updated.get("traceId")).isEqualTo(traceId);
        assertThat((Map<String, Object>) updated.get("actor")).containsEntry("id", owner.id().toString())
                .containsEntry("fullName", "Olive Owner");
        assertThat((Map<String, Object>) updated.get("target")).containsEntry("type", "WORKSPACE").containsEntry("label", "Details");
        Map<String, Object> changes = (Map<String, Object>) ((Map<String, Object>) updated.get("metadata")).get("changes");
        assertThat((Map<String, Object>) changes.get("description")).containsEntry("from", "").containsEntry("to", "New text");
        assertThat((Map<String, Object>) ((Map<String, Object>) changes.get("icon")).get("to")).containsEntry("emoji", "🚀");

        Map<String, Object> settings = (Map<String, Object>) ((Map<String, Object>) items(
                owner.get(path(ws) + "?action=workspace.settings_changed")).get(0).get("metadata")).get("changes");
        assertThat((Map<String, Object>) settings.get("adminsCanInvite")).containsEntry("from", true).containsEntry("to", false);
        assertThat((Map<String, Object>) settings.get("invitationExpiryDays")).containsEntry("from", 7).containsEntry("to", 14);
        assertThat((Map<String, Object>) settings.get("defaultInviteRole")).containsEntry("from", "EDITOR").containsEntry("to", "VIEWER");

        Map<String, Object> role = items(owner.get(path(ws) + "?action=member.role_changed")).get(0);
        assertThat((Map<String, Object>) role.get("target")).containsEntry("type", "USER").containsEntry("label", "Ed Editor");
        assertThat((Map<String, Object>) role.get("metadata")).containsEntry("from", "EDITOR").containsEntry("to", "VIEWER");

        Map<String, Object> inv = items(owner.get(path(ws) + "?action=invitation.created")).get(0);
        assertThat((Map<String, Object>) inv.get("target")).containsEntry("type", "INVITATION").containsEntry("label", inviteEmail);

        // Never in the response: IP hashes or actor email addresses.
        Res all = owner.get(path(ws) + "?limit=200");
        assertThat(all.body().toString()).doesNotContain("ipHash").doesNotContain(owner.email()).doesNotContain(ed.email());
    }

    // ------------------------------------------------------------ redaction and integrity

    @Test
    void credentialsNeverReachTheTableOrTheApi() {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Redaction");
        String jwt = owner.token();
        auditService.record(AuditEvent.inWorkspace("test.careless", ws, owner.id(), null).with(Map.of(
                "password", "hunter2", "refreshToken", "abc", "note", jwt, "who", owner.email(), "ok", "fine")));
        String stored = jdbc.queryForObject("select metadata::text from audit_logs where workspace_id = ? and action = 'test.careless'",
                String.class, ws);
        assertThat(stored).doesNotContain("hunter2").doesNotContain(jwt).doesNotContain(owner.email()).contains("fine");

        // Rows written around the service (e.g. by an older version) are scrubbed on the way out.
        insert(ws, owner.id(), "test.legacy", null, null, Instant.now(),
                "{\"newPassword\":\"pw\",\"accessToken\":\"" + jwt + "\",\"nested\":{\"secret\":\"s\"},\"bearer\":\"Bearer " + jwt + "\"}");
        Map<String, Object> meta = (Map<String, Object>) items(owner.get(path(ws) + "?action=test.legacy")).get(0).get("metadata");
        assertThat(meta).containsEntry("newPassword", AuditRedactor.REDACTED).containsEntry("accessToken", AuditRedactor.REDACTED)
                .containsEntry("bearer", AuditRedactor.REDACTED);
        assertThat((Map<String, Object>) meta.get("nested")).containsEntry("secret", AuditRedactor.REDACTED);

        // Across the whole real event stream so far: no password, token or invitation secret ever stored.
        assertThat(jdbc.queryForObject("""
                select count(*) from audit_logs
                 where action not like 'test.%' and metadata::text ~* '"(password|newpassword|currentpassword|token|refreshtoken|accesstoken|secret)"\\s*:\\s*"(?!\\[REDACTED\\])'""",
                Integer.class)).isZero();
    }

    @Test
    void historyCannotBeAlteredOrBypassedByTheApplicationRole() throws Exception {
        UUID id = Ids.newId();
        jdbc.update("insert into audit_logs (id, action, metadata) values (?, 'test.immutable', '{}'::jsonb)", id);
        for (String sql : List.of(
                "update audit_logs set action = 'tampered' where id = '" + id + "'",
                "delete from audit_logs where id = '" + id + "'",
                "truncate audit_logs",
                "alter table audit_logs disable trigger audit_logs_append_only",
                "drop trigger audit_logs_append_only on audit_logs",
                "alter table audit_logs drop constraint audit_logs_workspace_fk",
                "drop table audit_logs")) {
            assertThatThrownBy(() -> jdbc.execute(sql)).as(sql).rootCause()
                    .hasMessageMatching("(?s).*(permission denied|must be owner).*");
        }
        assertThatThrownBy(() -> jdbc.execute("set session_replication_role = replica")).as("trigger bypass")
                .rootCause().hasMessageContaining("permission denied");
        // A self-grant is a no-op for a non-owner (Postgres only warns "no privileges were granted")…
        jdbc.execute("grant update, delete on audit_logs to syncspace_app");
        // …so the table stays read/append-only for the application.
        assertThatThrownBy(() -> jdbc.update("update audit_logs set action = 'tampered' where id = ?", id))
                .rootCause().hasMessageContaining("permission denied");
        // Even the table owner (migrations) is stopped by the trigger.
        try (Connection c = DriverManager.getConnection(syncspaceJdbcUrl(), "syncspace_migrator", MIGRATOR_PW);
                Statement s = c.createStatement()) {
            assertThatThrownBy(() -> s.executeUpdate("truncate audit_logs")).hasMessageContaining("append-only");
            assertThatThrownBy(() -> s.executeUpdate("update audit_logs set action = 'x' where id = '" + id + "'"))
                    .hasMessageContaining("append-only");
        }
        assertThat(jdbc.queryForObject("select action from audit_logs where id = ?", String.class, id)).isEqualTo("test.immutable");
    }

    @Test
    void concurrentEventsAreAllRecordedAndPageable() throws Exception {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Concurrent");
        int before = jdbc.queryForObject("select count(*) from audit_logs where workspace_id = ?", Integer.class, ws);
        ExecutorService pool = Executors.newFixedThreadPool(16);
        try {
            List<Callable<Integer>> jobs = new ArrayList<>();
            for (int t = 0; t < 16; t++) {
                int thread = t;
                jobs.add(() -> {
                    for (int i = 0; i < 25; i++) {
                        auditService.record(AuditEvent.inWorkspace("test.concurrent", ws, owner.id(), null)
                                .with(Map.of("thread", thread, "i", i)));
                    }
                    return 25;
                });
            }
            // …and real API operations at the same time.
            for (int i = 0; i < 8; i++) {
                jobs.add(() -> owner.post("/api/v1/workspaces/" + ws + "/invitations",
                        Map.of("email", "c" + UUID.randomUUID() + "@example.com")).status());
            }
            for (Future<Integer> f : pool.invokeAll(jobs)) f.get();
        } finally {
            pool.shutdownNow();
        }
        assertThat(jdbc.queryForObject("select count(*) from audit_logs where workspace_id = ? and action = 'test.concurrent'",
                Integer.class, ws)).isEqualTo(400);
        assertThat(jdbc.queryForObject("select count(*) from audit_logs where workspace_id = ? and action = 'invitation.created'",
                Integer.class, ws)).isEqualTo(8);
        List<Object> paged = pageAll(owner, ws, "", 37);
        assertThat(paged).hasSize(before + 408).doesNotHaveDuplicates();
    }

    @Test
    void refusedSensitiveAttemptsAreRecordedButCannotFloodTheLog() {
        Actor owner = actor();
        Actor admin = actor();
        Actor editor = actor();
        UUID ws = newWorkspace(owner, "Denials");
        addMember(ws, admin, "ADMIN");
        addMember(ws, editor, "EDITOR");
        assertThat(editor.post("/api/v1/workspaces/" + ws + "/archive", null).status()).isEqualTo(403);
        long v = jdbc.queryForObject("select version from workspace_memberships where workspace_id = ? and user_id = ?",
                Long.class, ws, editor.id());
        assertThat(admin.patch("/api/v1/workspaces/" + ws + "/members/" + editor.id(), Map.of("role", "ADMIN", "version", v))
                .status()).isEqualTo(403);
        assertThat(admin.delete("/api/v1/workspaces/" + ws + "/members/" + owner.id(), null).status()).isEqualTo(403);
        owner.delete("/api/v1/workspaces/" + ws, Map.of("password", "wrong", "confirmName", "Denials"));

        Map<String, Object> archive = items(owner.get(path(ws) + "?action=workspace.permission_denied")).get(0);
        assertThat((Map<String, Object>) archive.get("metadata")).containsEntry("permission", "ARCHIVE_AND_RESTORE")
                .containsEntry("role", "EDITOR");
        Map<String, Object> escalation = items(owner.get(path(ws) + "?action=member.role_change_denied")).get(0);
        assertThat((Map<String, Object>) escalation.get("metadata")).containsEntry("reason", "ADMIN_IS_OWNER_ONLY")
                .containsEntry("to", "ADMIN");
        assertThat(items(owner.get(path(ws) + "?action=member.remove_denied"))).hasSize(1);
        assertThat(items(owner.get(path(ws) + "?action=workspace.delete_denied"))).hasSize(1);

        for (int i = 0; i < 70; i++) editor.post("/api/v1/workspaces/" + ws + "/archive", null);
        assertThat(jdbc.queryForObject("""
                select count(*) from audit_logs where workspace_id = ? and actor_id = ? and action = 'workspace.permission_denied'""",
                Integer.class, ws, editor.id())).as("capped per user per hour").isEqualTo(60);
        assertThat(editor.post("/api/v1/workspaces/" + ws + "/archive", null).status()).as("still refused").isEqualTo(403);
    }
}
