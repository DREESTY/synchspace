package com.syncspace.workspace;

import static org.assertj.core.api.Assertions.assertThat;

import com.syncspace.support.AuthTestClient.Res;
import com.syncspace.workspace.service.WorkspaceMaintenance;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.HashMap;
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

/** M2: workspace create/read/update/archive/restore/delete/switch over HTTP, as real users. */
@SuppressWarnings("unchecked")
class WorkspaceApiIntegrationTest extends WorkspaceIntegrationTestBase {

    @Autowired
    WorkspaceMaintenance maintenance;

    // ------------------------------------------------------------------ create

    @Test
    void createMakesTheCallerOwnerAndRecordsAnAuditEventWithTraceId() {
        Actor a = actor("Ada Lovelace");
        Res r = a.client().send(HttpMethod.POST, "/api/v1/workspaces",
                Map.of("name", "  Analytical Engine  ", "description", "Notes", "iconEmoji", "⚙️"), a.token(), false);
        assertThat(r.status()).isEqualTo(201);
        assertThat(r.headers().getLocation().getPath()).isEqualTo("/api/v1/workspaces/" + r.str("id"));
        assertThat(r.str("name")).isEqualTo("Analytical Engine");
        assertThat(r.str("slug")).startsWith("analytical-engine");
        assertThat(r.str("role")).isEqualTo("OWNER");
        assertThat(r.str("status")).isEqualTo("ACTIVE");
        assertThat(r.str("iconEmoji")).isEqualTo("⚙️");
        assertThat(((Number) r.body().get("memberCount")).intValue()).isEqualTo(1);
        assertThat((List<Object>) r.body().get("permissions")).contains("DELETE", "TRANSFER_OWNERSHIP").doesNotContain("LEAVE");
        assertThat((List<Object>) r.body().get("invitableRoles")).containsExactlyInAnyOrder("ADMIN", "EDITOR", "VIEWER");
        assertThat(r.body().get("preferences")).isNotNull();
        UUID id = UUID.fromString(r.str("id"));
        String trace = r.headers().getFirst("X-Request-Id");
        assertThat(jdbc.queryForObject("select trace_id from audit_logs where workspace_id = ? and action = 'workspace.created'",
                String.class, id)).isEqualTo(trace);
        assertThat(jdbc.queryForObject("select actor_id from audit_logs where workspace_id = ? and action = 'workspace.created'",
                UUID.class, id)).isEqualTo(a.id());
        assertThat(a.get("/api/v1/workspaces").body().get("lastWorkspaceId")).isEqualTo(id.toString());
    }

    @Test
    void slugsAreUniqueReservedWordsAndFormatsAreRejected() {
        Actor a = actor();
        String base = "Orbit " + UUID.randomUUID().toString().substring(0, 6);
        String s1 = createWorkspace(a, base).str("slug");
        String s2 = createWorkspace(a, base).str("slug");
        assertThat(s2).isEqualTo(s1 + "-2");

        Res taken = a.post("/api/v1/workspaces", Map.of("name", "X", "slug", s1));
        assertThat(taken.status()).isEqualTo(409);
        assertThat(code(taken)).isEqualTo("SLUG_TAKEN");
        Res reserved = a.post("/api/v1/workspaces", Map.of("name", "X", "slug", "settings"));
        assertThat(reserved.status()).isEqualTo(400);
        assertThat(code(reserved)).isEqualTo("SLUG_RESERVED");
        for (String bad : List.of("A-b", "a--b", "-ab", "x", "has space")) {
            Res r = a.post("/api/v1/workspaces", Map.of("name", "X", "slug", bad));
            assertThat(r.status()).as(bad).isEqualTo(400);
            assertThat(code(r)).as(bad).isEqualTo("VALIDATION_FAILED");
        }
    }

    @Test
    void createValidatesInput() {
        Actor a = actor();
        for (Map<String, Object> body : List.of(
                Map.<String, Object>of("name", "   "),
                Map.<String, Object>of("name", "x".repeat(81)),
                Map.<String, Object>of("name", "Ok", "description", "d".repeat(501)),
                Map.<String, Object>of("name", "Ok", "iconEmoji", "abc"),
                Map.<String, Object>of("name", "Ok", "iconEmoji", "<script>"),
                Map.<String, Object>of("name", "Ok", "iconColor", "beige"))) {
            Res r = a.post("/api/v1/workspaces", body);
            assertThat(r.status()).as(body.toString()).isEqualTo(400);
        }
        assertThat(a.post("/api/v1/workspaces", Map.of()).status()).isEqualTo(400);
    }

    @Test
    void createIsRateLimitedPerUser() {
        Actor a = actor();
        for (int i = 0; i < 10; i++) assertThat(createWorkspace(a, "Burst " + i).status()).isEqualTo(201);
        Res r = createWorkspace(a, "Burst 11");
        assertThat(r.status()).isEqualTo(429);
        assertThat(r.headers().getFirst("Retry-After")).isNotNull();
        assertThat(createWorkspace(actor(), "Someone else").status()).as("other users unaffected").isEqualTo(201);
    }

    @Test
    void ownedWorkspaceQuotaIsEnforced() {
        Actor a = actor();
        for (int i = 0; i < 20; i++) {
            UUID id = UUID.randomUUID();
            new org.springframework.transaction.support.TransactionTemplate(
                    new org.springframework.jdbc.datasource.DataSourceTransactionManager(jdbc.getDataSource()))
                    .executeWithoutResult(s -> {
                        jdbc.update("insert into workspaces (id, name, slug, owner_id, created_by) values (?, 'Q', ?, ?, ?)",
                                id, "q-" + id.toString().substring(0, 13), a.id(), a.id());
                        jdbc.update("insert into workspace_memberships (workspace_id, user_id, role) values (?, ?, 'OWNER')",
                                id, a.id());
                    });
        }
        Res r = createWorkspace(a, "One too many");
        assertThat(r.status()).isEqualTo(409);
        assertThat(code(r)).isEqualTo("WORKSPACE_LIMIT_REACHED");
    }

    @Test
    void concurrentCreatesWithTheSameNameGetDistinctSlugs() throws Exception {
        Actor a = actor();
        Actor b = actor();
        String name = "Race " + UUID.randomUUID().toString().substring(0, 6);
        ExecutorService pool = Executors.newFixedThreadPool(8);
        try {
            List<Callable<Res>> jobs = new ArrayList<>();
            for (int i = 0; i < 8; i++) {
                Actor who = i % 2 == 0 ? a : b;
                jobs.add(() -> createWorkspace(who, name));
            }
            List<Res> results = new ArrayList<>();
            for (Future<Res> f : pool.invokeAll(jobs)) results.add(f.get());
            assertThat(results).allMatch(r -> r.status() == 201);
            Set<String> slugs = new HashSet<>();
            results.forEach(r -> slugs.add(r.str("slug")));
            assertThat(slugs).hasSize(8);
        } finally {
            pool.shutdownNow();
        }
    }

    // ------------------------------------------------------------------ read / tenant isolation

    @Test
    void listShowsOnlyMyWorkspacesWithMyRoleAndCounts() {
        Actor a = actor();
        Actor b = actor();
        UUID mine = newWorkspace(a, "Bravo");
        UUID shared = newWorkspace(b, "Alpha");
        UUID notMine = newWorkspace(b, "Charlie");
        addMember(shared, a, "EDITOR");

        Res r = a.get("/api/v1/workspaces");
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> items = (List<Map<String, Object>>) r.body().get("items");
        assertThat(items).extracting(m -> m.get("id")).containsExactly(shared.toString(), mine.toString());
        assertThat(items).extracting(m -> m.get("role")).containsExactly("EDITOR", "OWNER");
        assertThat(items.get(0).get("memberCount")).isEqualTo(2);
        assertThat(items).extracting(m -> m.get("id")).doesNotContain(notMine.toString());
    }

    @Test
    void nonMembersGetTheSame404AsAMissingWorkspaceOnEveryEndpoint() {
        Actor owner = actor();
        Actor stranger = actor();
        UUID id = newWorkspace(owner, "Private");
        String slug = owner.get("/api/v1/workspaces/" + id).str("slug");
        String base = "/api/v1/workspaces/" + id;
        List<Res> attempts = List.of(
                stranger.get(base),
                stranger.patch(base, Map.of("name", "Pwned", "version", 0)),
                stranger.post(base + "/archive", null),
                stranger.post(base + "/restore", null),
                stranger.delete(base, Map.of("password", PASSWORD, "confirmName", "Private")),
                stranger.post(base + "/switch", null),
                stranger.post(base + "/avatar/uploads", Map.of("contentType", "image/png", "size", 100)),
                stranger.post(base + "/avatar/uploads/" + UUID.randomUUID() + "/confirm", null),
                stranger.delete(base + "/avatar", null),
                stranger.get("/api/v1/workspaces/resolve?slug=" + slug));
        Res missing = stranger.get("/api/v1/workspaces/" + UUID.randomUUID());
        assertThat(missing.status()).isEqualTo(404);
        for (Res r : attempts) {
            assertThat(r.status()).as(String.valueOf(r.body())).isEqualTo(404);
            assertThat(code(r)).isEqualTo("WORKSPACE_NOT_FOUND");
            assertThat(r.body().get("detail")).isEqualTo(missing.body().get("detail"));
        }
        assertThat(owner.get(base).str("name")).isEqualTo("Private");
        assertThat(stranger.get("/api/v1/workspaces/not-a-uuid").status()).isIn(400, 404);
    }

    @Test
    void unauthenticatedRequestsAreRejected() {
        Res r = client().get("/api/v1/workspaces", null);
        assertThat(r.status()).isEqualTo(401);
    }

    @Test
    void resolveBySlugAndSwitchRemembersTheWorkspace() {
        Actor a = actor();
        UUID first = newWorkspace(a, "First");
        UUID second = newWorkspace(a, "Second");
        String slug = a.get("/api/v1/workspaces/" + first).str("slug");
        assertThat(a.get("/api/v1/workspaces/resolve?slug=" + slug).str("id")).isEqualTo(first.toString());
        assertThat(a.get("/api/v1/workspaces/resolve?slug=no-such-slug-here").status()).isEqualTo(404);
        assertThat(a.get("/api/v1/workspaces").body().get("lastWorkspaceId")).isEqualTo(second.toString());
        assertThat(a.post("/api/v1/workspaces/" + first + "/switch", null).status()).isEqualTo(200);
        assertThat(a.get("/api/v1/workspaces").body().get("lastWorkspaceId")).isEqualTo(first.toString());
    }

    // ------------------------------------------------------------------ roles

    @Test
    void editorsAndViewersCanReadButNotChangeAnything() {
        Actor owner = actor();
        Actor editor = actor();
        Actor viewer = actor();
        UUID id = newWorkspace(owner, "Roles");
        addMember(id, editor, "EDITOR");
        addMember(id, viewer, "VIEWER");
        String base = "/api/v1/workspaces/" + id;
        for (Actor a : List.of(editor, viewer)) {
            Res view = a.get(base);
            assertThat(view.status()).isEqualTo(200);
            assertThat(view.body().get("preferences")).as("admin settings hidden").isNull();
            assertThat((List<Object>) view.body().get("permissions")).containsExactlyInAnyOrder("VIEW", "LEAVE");
            assertThat((List<Object>) view.body().get("invitableRoles")).isEmpty();
            for (Res r : List.of(
                    a.patch(base, Map.of("name", "Nope", "version", version(view))),
                    a.post(base + "/archive", null),
                    a.delete(base, Map.of("password", PASSWORD, "confirmName", "Roles")),
                    a.post(base + "/avatar/uploads", Map.of("contentType", "image/png", "size", 100)),
                    a.delete(base + "/avatar", null))) {
                assertThat(r.status()).as(String.valueOf(r.body())).isEqualTo(403);
            }
        }
        assertThat(owner.get(base).str("name")).isEqualTo("Roles");
    }

    @Test
    void adminsCanEditSettingsButNotArchiveOrDelete() {
        Actor owner = actor();
        Actor admin = actor();
        UUID id = newWorkspace(owner, "Admin test");
        addMember(id, admin, "ADMIN");
        String base = "/api/v1/workspaces/" + id;
        Res view = admin.get(base);
        assertThat((List<Object>) view.body().get("invitableRoles")).containsExactlyInAnyOrder("EDITOR", "VIEWER");
        assertThat(admin.patch(base, Map.of("description", "By admin", "version", version(view))).status()).isEqualTo(200);
        assertThat(admin.post(base + "/archive", null).status()).isEqualTo(403);
        assertThat(admin.delete(base, Map.of("password", PASSWORD, "confirmName", "Admin test")).status()).isEqualTo(403);
    }

    // ------------------------------------------------------------------ update

    @Test
    void updateChangesFieldsChecksVersionAndAuditsChanges() {
        Actor a = actor();
        UUID id = newWorkspace(a, "Before");
        String base = "/api/v1/workspaces/" + id;
        long v = version(a.get(base));
        String newSlug = "after-" + UUID.randomUUID().toString().substring(0, 6);
        Res r = a.patch(base, Map.of("name", "After", "slug", newSlug, "description", "New", "iconColor", "PINK",
                "iconEmoji", "🌱", "preferences", Map.of("adminsCanInvite", false,
                        "allowedEmailDomains", List.of("Example.com", "example.com", "acme.org"),
                        "invitationExpiryDays", 14, "defaultInviteRole", "VIEWER"),
                "version", v));
        assertThat(r.status()).as(String.valueOf(r.body())).isEqualTo(200);
        assertThat(r.str("name")).isEqualTo("After");
        assertThat(r.str("slug")).isEqualTo(newSlug);
        assertThat(r.str("iconColor")).isEqualTo("PINK");
        assertThat(version(r)).isGreaterThan(v);
        @SuppressWarnings("unchecked")
        Map<String, Object> prefs = (Map<String, Object>) r.body().get("preferences");
        assertThat(prefs.get("allowedEmailDomains")).isEqualTo(List.of("acme.org", "example.com"));
        assertThat(prefs.get("invitationExpiryDays")).isEqualTo(14);
        assertThat((List<Object>) r.body().get("invitableRoles")).as("owner still invites").isNotEmpty();

        Res stale = a.patch(base, Map.of("name", "Stale", "version", v));
        assertThat(stale.status()).isEqualTo(409);
        assertThat(code(stale)).isEqualTo("VERSION_CONFLICT");
        assertThat(auditCount(id, "workspace.updated")).isEqualTo(1);
        assertThat(auditCount(id, "workspace.settings_changed")).isEqualTo(1);
        String meta = jdbc.queryForObject(
                "select metadata::text from audit_logs where workspace_id = ? and action = 'workspace.updated'", String.class, id);
        assertThat(meta).contains("\"from\": \"Before\"").contains("\"to\": \"After\"");

        Res noop = a.patch(base, Map.of("name", "After", "version", version(r)));
        assertThat(noop.status()).isEqualTo(200);
        assertThat(auditCount(id, "workspace.updated")).as("no-op not audited").isEqualTo(1);
    }

    @Test
    void updateRejectsTakenSlugsOwnerDefaultRoleAndBadDomains() {
        Actor a = actor();
        UUID one = newWorkspace(a, "One");
        UUID two = newWorkspace(a, "Two");
        String takenSlug = a.get("/api/v1/workspaces/" + one).str("slug");
        String base = "/api/v1/workspaces/" + two;
        long v = version(a.get(base));
        assertThat(code(a.patch(base, Map.of("slug", takenSlug, "version", v)))).isEqualTo("SLUG_TAKEN");
        assertThat(a.patch(base, Map.of("preferences", Map.of("adminsCanInvite", true, "allowedEmailDomains", List.of(),
                "invitationExpiryDays", 7, "defaultInviteRole", "OWNER"), "version", v)).status()).isEqualTo(400);
        assertThat(a.patch(base, Map.of("preferences", Map.of("adminsCanInvite", true,
                "allowedEmailDomains", List.of("not a domain"), "invitationExpiryDays", 7, "defaultInviteRole", "EDITOR"),
                "version", v)).status()).isEqualTo(400);
        assertThat(a.patch(base, Map.of("preferences", Map.of("adminsCanInvite", true, "allowedEmailDomains", List.of(),
                "invitationExpiryDays", 31, "defaultInviteRole", "EDITOR"), "version", v)).status()).isEqualTo(400);
        assertThat(a.patch(base, Map.of("name", "x")).status()).as("version required").isEqualTo(400);
    }

    // ------------------------------------------------------------------ archive / restore

    @Test
    void archivedWorkspacesDisappearFromOrdinaryOperationsUntilRestored() {
        Actor owner = actor();
        Actor admin = actor();
        UUID id = newWorkspace(owner, "Seasonal");
        addMember(id, admin, "ADMIN");
        String base = "/api/v1/workspaces/" + id;

        Res archived = owner.post(base + "/archive", null);
        assertThat(archived.status()).isEqualTo(200);
        assertThat(archived.str("status")).isEqualTo("ARCHIVED");
        assertThat(owner.post(base + "/archive", null).status()).isEqualTo(409);

        assertThat(owner.get(base).status()).isEqualTo(404);
        assertThat(admin.get(base).status()).isEqualTo(404);
        assertThat(owner.patch(base, Map.of("name", "x", "version", version(archived))).status()).isEqualTo(404);
        assertThat(owner.post(base + "/switch", null).status()).isEqualTo(404);
        assertThat(ids(owner.get("/api/v1/workspaces"))).doesNotContain(id.toString());
        assertThat(ids(owner.get("/api/v1/workspaces?status=ARCHIVED"))).contains(id.toString());
        assertThat(ids(admin.get("/api/v1/workspaces?status=ARCHIVED"))).as("only the owner sees archived")
                .doesNotContain(id.toString());
        assertThat(admin.post(base + "/restore", null).status()).isEqualTo(404);

        Res restored = owner.post(base + "/restore", null);
        assertThat(restored.str("status")).isEqualTo("ACTIVE");
        assertThat(admin.get(base).status()).isEqualTo(200);
        assertThat(owner.post(base + "/restore", null).status()).isEqualTo(409);
        assertThat(auditCount(id, "workspace.archived")).isEqualTo(1);
        assertThat(auditCount(id, "workspace.restored")).isEqualTo(1);
    }

    // ------------------------------------------------------------------ delete / purge

    @Test
    void deleteNeedsPasswordAndExactNameThenRestorableUntilPurge() {
        Actor owner = actor();
        Actor member = actor();
        UUID id = newWorkspace(owner, "Doomed");
        addMember(id, member, "EDITOR");
        String base = "/api/v1/workspaces/" + id;

        Res wrongPw = owner.delete(base, Map.of("password", "not my password", "confirmName", "Doomed"));
        assertThat(wrongPw.status()).isEqualTo(400);
        assertThat(code(wrongPw)).isEqualTo("INVALID_CURRENT_PASSWORD");
        assertThat(auditCount(id, "workspace.delete_denied")).isEqualTo(1);
        Res wrongName = owner.delete(base, Map.of("password", PASSWORD, "confirmName", "doomed"));
        assertThat(code(wrongName)).isEqualTo("CONFIRMATION_MISMATCH");
        assertThat(owner.get(base).status()).isEqualTo(200);

        Res deleted = owner.delete(base, Map.of("password", PASSWORD, "confirmName", "Doomed"));
        assertThat(deleted.status()).isEqualTo(200);
        assertThat(deleted.str("status")).isEqualTo("DELETED");
        Instant purgeAfter = Instant.parse(deleted.str("purgeAfter"));
        assertThat(purgeAfter).isCloseTo(Instant.now().plus(30, ChronoUnit.DAYS), within(5));
        assertThat(member.get(base).status()).isEqualTo(404);
        assertThat(owner.get(base).status()).isEqualTo(404);
        assertThat(ids(owner.get("/api/v1/workspaces?status=DELETED"))).contains(id.toString());
        assertThat(ids(member.get("/api/v1/workspaces?status=DELETED"))).doesNotContain(id.toString());

        assertThat(owner.post(base + "/restore", null).str("status")).isEqualTo("ACTIVE");
        assertThat(member.get(base).status()).isEqualTo(200);
        assertThat(auditCount(id, "workspace.deleted")).isEqualTo(1);
    }

    @Test
    void purgeLeavesATombstoneFreesTheSlugAndKeepsTheAuditTrail() {
        Actor owner = actor();
        Actor member = actor();
        UUID id = newWorkspace(owner, "Ephemeral");
        addMember(id, member, "VIEWER");
        String base = "/api/v1/workspaces/" + id;
        String slug = owner.get(base).str("slug");
        owner.delete(base, Map.of("password", PASSWORD, "confirmName", "Ephemeral"));

        assertThat(maintenance.purgeDue()).as("not due yet").isZero();
        jdbc.update("update workspaces set purge_after = now() - interval '1 second' where id = ?", id);
        int auditBefore = jdbc.queryForObject("select count(*) from audit_logs where workspace_id = ?", Integer.class, id);
        assertThat(maintenance.purgeDue()).isEqualTo(1);

        Map<String, Object> row = jdbc.queryForMap("select name, slug, purged_at, status from workspaces where id = ?", id);
        assertThat(row.get("slug")).isNull();
        assertThat(row.get("purged_at")).isNotNull();
        assertThat(row.get("name")).isEqualTo("Deleted workspace");
        assertThat(jdbc.queryForObject("select count(*) from workspace_memberships where workspace_id = ?", Integer.class, id))
                .isZero();
        assertThat(jdbc.queryForObject("select count(*) from audit_logs where workspace_id = ?", Integer.class, id))
                .isEqualTo(auditBefore + 1);
        assertThat(owner.post(base + "/restore", null).status()).isEqualTo(404);
        assertThat(ids(owner.get("/api/v1/workspaces?status=DELETED"))).doesNotContain(id.toString());
        Res reuse = owner.post("/api/v1/workspaces", Map.of("name", "Reborn", "slug", slug));
        assertThat(reuse.status()).as("slug released").isEqualTo(201);
    }

    @SuppressWarnings("unchecked")
    private static List<Object> ids(Res r) {
        return ((List<Map<String, Object>>) r.body().get("items")).stream().map(m -> m.get("id")).toList();
    }

    private static org.assertj.core.data.TemporalUnitOffset within(long minutes) {
        return new org.assertj.core.data.TemporalUnitWithinOffset(minutes, ChronoUnit.MINUTES);
    }

    @SuppressWarnings("unused")
    private static Map<String, Object> map(Object... kv) {
        Map<String, Object> m = new HashMap<>();
        for (int i = 0; i < kv.length; i += 2) m.put((String) kv[i], kv[i + 1]);
        return m;
    }
}
