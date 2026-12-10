package com.syncspace.workspace;

import static org.assertj.core.api.Assertions.assertThat;

import com.syncspace.support.AuthTestClient;
import com.syncspace.support.AuthTestClient.Res;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.function.BiFunction;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpEntity;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpMethod;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;

/**
 * M6 hardening: every workspace endpoint × every role against the permission matrix, plus request
 * size limits and error responses that leak nothing. A failure here means authorization drifted.
 */
class AuthorizationRegressionIntegrationTest extends WorkspaceIntegrationTestBase {

    enum Who { OWNER, ADMIN, EDITOR, VIEWER, OUTSIDER }

    /** A probe gets a fresh workspace, the caller, and a spare VIEWER member to act on. */
    record Ctx(UUID ws, Actor me, Actor spare) {}

    private Ctx setUp(Who who) {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Matrix " + who);
        Actor spare = actor();
        addMember(ws, spare, "VIEWER");
        Actor me = owner;
        if (who != Who.OWNER) {
            me = actor();
            if (who != Who.OUTSIDER) addMember(ws, me, who.name());
        }
        return new Ctx(ws, me, spare);
    }

    private long wsVersion(UUID ws) {
        return jdbc.queryForObject("select version from workspaces where id = ?", Long.class, ws);
    }

    private long memberVersion(UUID ws, Actor a) {
        return jdbc.queryForObject("select version from workspace_memberships where workspace_id = ? and user_id = ?",
                Long.class, ws, a.id());
    }

    @Test
    void everyEndpointEnforcesTheMatrixForEveryRole() {
        Map<String, BiFunction<Ctx, String, Res>> probes = new LinkedHashMap<>();
        probes.put("GET workspace", (c, b) -> c.me().get(b));
        probes.put("GET members", (c, b) -> c.me().get(b + "/members"));
        probes.put("GET member", (c, b) -> c.me().get(b + "/members/" + c.spare().id()));
        probes.put("POST switch", (c, b) -> c.me().post(b + "/switch", null));
        probes.put("PATCH workspace", (c, b) -> c.me().patch(b, Map.of("description", "d", "version", wsVersion(c.ws()))));
        probes.put("POST avatar upload", (c, b) -> c.me().post(b + "/avatar/uploads", Map.of("contentType", "image/png", "size", 100)));
        probes.put("GET invitations", (c, b) -> c.me().get(b + "/invitations"));
        probes.put("POST invitation", (c, b) -> c.me().post(b + "/invitations",
                Map.of("email", "m" + UUID.randomUUID() + "@example.com", "role", "VIEWER")));
        probes.put("PATCH member role", (c, b) -> c.me().patch(b + "/members/" + c.spare().id(),
                Map.of("role", "EDITOR", "version", memberVersion(c.ws(), c.spare()))));
        probes.put("DELETE member", (c, b) -> c.me().delete(b + "/members/" + c.spare().id(), null));
        probes.put("GET audit", (c, b) -> c.me().get(b + "/audit-events"));
        probes.put("POST archive", (c, b) -> c.me().post(b + "/archive", null));
        // Owner-only actions with a wrong password: 400 means authorization passed, 403/404 that it didn't.
        probes.put("DELETE workspace", (c, b) -> c.me().delete(b, Map.of("password", "wrong", "confirmName", "x")));
        probes.put("POST transfer", (c, b) -> c.me().post(b + "/transfer-ownership",
                Map.of("newOwnerId", c.spare().id(), "password", "wrong", "version", wsVersion(c.ws()))));

        // Expected status per probe for OWNER, ADMIN, EDITOR, VIEWER, OUTSIDER.
        Map<String, List<Integer>> expected = new LinkedHashMap<>();
        expected.put("GET workspace", List.of(200, 200, 200, 200, 404));
        expected.put("GET members", List.of(200, 200, 200, 200, 404));
        expected.put("GET member", List.of(200, 200, 200, 200, 404));
        expected.put("POST switch", List.of(200, 200, 200, 200, 404));
        expected.put("PATCH workspace", List.of(200, 200, 403, 403, 404));
        expected.put("POST avatar upload", List.of(200, 200, 403, 403, 404));
        expected.put("GET invitations", List.of(200, 200, 403, 403, 404));
        expected.put("POST invitation", List.of(201, 201, 403, 403, 404));
        expected.put("PATCH member role", List.of(200, 200, 403, 403, 404));
        expected.put("DELETE member", List.of(204, 204, 403, 403, 404));
        expected.put("GET audit", List.of(200, 200, 403, 403, 404));
        expected.put("POST archive", List.of(200, 403, 403, 403, 404));
        expected.put("DELETE workspace", List.of(400, 403, 403, 403, 404));
        expected.put("POST transfer", List.of(400, 403, 403, 403, 404));

        List<String> failures = new java.util.ArrayList<>();
        for (var probe : probes.entrySet()) {
            for (Who who : Who.values()) {
                Ctx c = setUp(who);
                Res r = probe.getValue().apply(c, "/api/v1/workspaces/" + c.ws());
                int want = expected.get(probe.getKey()).get(who.ordinal());
                if (r.status() != want) failures.add(probe.getKey() + " as " + who + ": " + r.status() + " (want " + want + ") " + r.body());
                if (want == 404) assertThat(code(r)).as(probe.getKey() + " outsider").isEqualTo("WORKSPACE_NOT_FOUND");
            }
        }
        assertThat(failures).isEmpty();
    }

    @Test
    void everyWorkspaceEndpointRequiresAuthentication() {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Anon");
        AuthTestClient anon = client();
        String b = "/api/v1/workspaces/" + ws;
        for (String[] p : new String[][] {{"GET", "/api/v1/workspaces"}, {"POST", "/api/v1/workspaces"}, {"GET", b},
                {"PATCH", b}, {"DELETE", b}, {"GET", b + "/members"}, {"GET", b + "/invitations"},
                {"POST", b + "/invitations"}, {"GET", b + "/audit-events"}, {"POST", b + "/transfer-ownership"},
                {"POST", b + "/archive"}, {"GET", "/api/v1/me/invitations"}, {"POST", "/api/v1/invitations/accept"}}) {
            Res r = anon.send(HttpMethod.valueOf(p[0]), p[1], Map.of(), null, false);
            assertThat(r.status()).as(p[0] + " " + p[1]).isEqualTo(401);
        }
    }

    @Test
    void pathIdsCannotBeSwappedAcrossWorkspaces() {
        Actor a = actor();
        Actor b = actor();
        UUID wsA = newWorkspace(a, "A side");
        UUID wsB = newWorkspace(b, "B side");
        Actor bMember = actor();
        addMember(wsB, bMember, "VIEWER");
        String inviteB = b.post("/api/v1/workspaces/" + wsB + "/invitations",
                Map.of("email", "s" + UUID.randomUUID() + "@example.com")).str("id");
        // a owns A; every attempt to reach B's objects through A's path finds nothing.
        String pa = "/api/v1/workspaces/" + wsA;
        assertThat(a.get(pa + "/members/" + bMember.id()).status()).isEqualTo(404);
        assertThat(a.patch(pa + "/members/" + bMember.id(), Map.of("role", "EDITOR", "version", 0)).status()).isEqualTo(404);
        assertThat(a.delete(pa + "/members/" + bMember.id(), null).status()).isEqualTo(404);
        assertThat(a.post(pa + "/invitations/" + inviteB + "/resend", null).status()).isEqualTo(404);
        assertThat(a.delete(pa + "/invitations/" + inviteB, null).status()).isEqualTo(404);
        assertThat(a.post(pa + "/transfer-ownership", Map.of("newOwnerId", bMember.id(), "password", PASSWORD,
                "version", version(a.get(pa)))).status()).isEqualTo(404);
        assertThat(a.post("/api/v1/me/invitations/" + inviteB + "/accept", null).status()).isEqualTo(404);
        assertThat(jdbc.queryForObject("select role from workspace_memberships where workspace_id = ? and user_id = ?",
                String.class, wsB, bMember.id())).isEqualTo("VIEWER");
        assertThat(jdbc.queryForObject("select status from workspace_invitations where id = ?::uuid", String.class, inviteB))
                .isEqualTo("PENDING");
    }

    @Test
    void oversizedBodiesAreRefusedBeforeParsing() {
        Actor a = actor();
        String big = "{\"name\":\"" + "x".repeat(70_000) + "\"}";
        HttpHeaders h = new HttpHeaders();
        h.setContentType(MediaType.APPLICATION_JSON);
        h.setBearerAuth(a.token());
        ResponseEntity<String> r = http.exchange("/api/v1/workspaces", HttpMethod.POST, new HttpEntity<>(big, h), String.class);
        assertThat(r.getStatusCode().value()).isEqualTo(413);
        assertThat(r.getBody()).contains("PAYLOAD_TOO_LARGE");
        ResponseEntity<String> anon = http.exchange("/api/v1/auth/login", HttpMethod.POST,
                new HttpEntity<>("{\"email\":\"" + "y".repeat(70_000) + "\"}", jsonHeaders()), String.class);
        assertThat(anon.getStatusCode().value()).as("before authentication too").isEqualTo(413);
        assertThat(createWorkspace(a, "Normal size").status()).isEqualTo(201);
    }

    @Test
    void errorResponsesLeakNoInternals() {
        Actor a = actor();
        UUID ws = newWorkspace(a, "Errors");
        HttpHeaders h = jsonHeaders();
        h.setBearerAuth(a.token());
        for (String body : List.of("{not json", "{\"name\": {\"$ne\": 1}}", "[]", "{\"name\":\"" + "\u0000" + "\"}")) {
            ResponseEntity<String> r = http.exchange("/api/v1/workspaces", HttpMethod.POST, new HttpEntity<>(body, h), String.class);
            assertThat(r.getStatusCode().value()).as(body).isEqualTo(400);
            assertThat(r.getBody()).as(body).doesNotContainIgnoringCase("exception").doesNotContain("at com.")
                    .doesNotContain("org.springframework").doesNotContain("jackson").doesNotContainIgnoringCase("sql");
        }
        ResponseEntity<String> badUuid = http.exchange("/api/v1/workspaces/not-a-uuid", HttpMethod.GET, new HttpEntity<>(h), String.class);
        assertThat(badUuid.getStatusCode().value()).isEqualTo(400);
        assertThat(badUuid.getBody()).doesNotContain("java.").doesNotContain("UUID.fromString");
        ResponseEntity<String> sqlish = http.exchange("/api/v1/workspaces/" + ws + "/members?query=' or 1=1 --&sort=NAME",
                HttpMethod.GET, new HttpEntity<>(h), String.class);
        assertThat(sqlish.getStatusCode().value()).isEqualTo(200);
        assertThat(sqlish.getBody()).contains("\"items\":[]");
    }

    private static HttpHeaders jsonHeaders() {
        HttpHeaders h = new HttpHeaders();
        h.setContentType(MediaType.APPLICATION_JSON);
        return h;
    }
}
