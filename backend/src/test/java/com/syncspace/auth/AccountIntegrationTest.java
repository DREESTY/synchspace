package com.syncspace.auth;

import static org.assertj.core.api.Assertions.assertThat;

import com.syncspace.support.AuthTestClient;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpMethod;

class AccountIntegrationTest extends AuthIntegrationTestBase {

    record Signed(AuthTestClient client, String email, String token) {}

    private Signed signedIn() {
        AuthTestClient c = client();
        String email = verifiedAccount(c);
        return new Signed(c, email, login(c, email, PASSWORD, false).str("accessToken"));
    }

    private AuthTestClient.Res call(Signed s, HttpMethod m, String path, Object body) {
        return s.client().send(m, path, body, s.token(), false);
    }

    @Test
    void meRequiresAuthenticationAndReturnsProfile() {
        assertThat(client().get("/api/v1/me", null).status()).isEqualTo(401);
        Signed s = signedIn();
        var me = s.client().get("/api/v1/me", s.token());
        assertThat(me.status()).isEqualTo(200);
        assertThat(me.body()).containsEntry("email", s.email()).containsEntry("fullName", "Ada Lovelace")
                .containsEntry("timezone", "UTC").containsEntry("theme", "SYSTEM").containsEntry("emailVerified", true)
                .containsKeys("id", "username", "createdAt", "version").doesNotContainKeys("passwordHash", "tokenVersion");
    }

    @Test
    void patchUpdatesProfileWithOptimisticLocking() {
        Signed s = signedIn();
        long v0 = ((Number) s.client().get("/api/v1/me", s.token()).body().get("version")).longValue();
        String newName = uniqueUsername();
        var ok = call(s, HttpMethod.PATCH, "/api/v1/me", Map.of("fullName", "  Ada King ", "username", newName,
                "timezone", "Asia/Kolkata", "theme", "DARK", "version", v0));
        assertThat(ok.status()).isEqualTo(200);
        assertThat(ok.body()).containsEntry("fullName", "Ada King").containsEntry("username", newName)
                .containsEntry("timezone", "Asia/Kolkata").containsEntry("theme", "DARK");
        long v1 = ((Number) ok.body().get("version")).longValue();
        assertThat(v1).isGreaterThan(v0);

        var stale = call(s, HttpMethod.PATCH, "/api/v1/me", Map.of("fullName", "Lost update", "version", v0));
        assertThat(stale.status()).isEqualTo(409);
        assertThat(stale.str("code")).isEqualTo("VERSION_CONFLICT");

        // a profile-only edit also bumps the version
        var nameOnly = call(s, HttpMethod.PATCH, "/api/v1/me", Map.of("theme", "LIGHT", "version", v1));
        assertThat(((Number) nameOnly.body().get("version")).longValue()).isGreaterThan(v1);
    }

    @Test
    void patchValidatesInput() {
        Signed s = signedIn();
        long v = ((Number) s.client().get("/api/v1/me", s.token()).body().get("version")).longValue();
        Signed other = signedIn();
        String taken = (String) other.client().get("/api/v1/me", other.token()).body().get("username");

        var takenRes = call(s, HttpMethod.PATCH, "/api/v1/me", Map.of("username", taken.toUpperCase(), "version", v));
        assertThat(takenRes.status()).isEqualTo(409);
        assertThat(takenRes.str("code")).isEqualTo("USERNAME_TAKEN");
        assertThat(call(s, HttpMethod.PATCH, "/api/v1/me", Map.of("timezone", "Mars/Olympus", "version", v)).status())
                .isEqualTo(400);
        assertThat(call(s, HttpMethod.PATCH, "/api/v1/me", Map.of("username", "no spaces!", "version", v)).status())
                .isEqualTo(400);
        assertThat(call(s, HttpMethod.PATCH, "/api/v1/me", Map.of("fullName", "x")).status()).isEqualTo(400);
    }

    @Test
    void changePasswordKeepsThisSessionAndRevokesOthers() {
        Signed s = signedIn();
        AuthTestClient phone = client();
        var phoneLogin = login(phone, s.email(), PASSWORD, false);

        var wrong = call(s, HttpMethod.POST, "/api/v1/me/password",
                Map.of("currentPassword", "nope nope nope", "newPassword", "amber lantern orchard"));
        assertThat(wrong.status()).isEqualTo(400);
        assertThat(wrong.str("code")).isEqualTo("INVALID_CURRENT_PASSWORD");
        var weak = call(s, HttpMethod.POST, "/api/v1/me/password",
                Map.of("currentPassword", PASSWORD, "newPassword", "password1234"));
        assertThat(weak.status()).isEqualTo(422);
        var same = call(s, HttpMethod.POST, "/api/v1/me/password",
                Map.of("currentPassword", PASSWORD, "newPassword", PASSWORD));
        assertThat(same.status()).isEqualTo(422);

        var ok = call(s, HttpMethod.POST, "/api/v1/me/password",
                Map.of("currentPassword", PASSWORD, "newPassword", "amber lantern orchard"));
        assertThat(ok.status()).isEqualTo(200);
        assertThat(ok.body()).containsEntry("sessionsRevoked", 1);
        assertThat(ok.headers().getCacheControl()).contains("no-store");

        // old access token (old token_version) is dead, the new one works; this session can still refresh
        assertThat(s.client().get("/api/v1/me", s.token()).status()).isEqualTo(401);
        assertThat(s.client().get("/api/v1/me", ok.str("accessToken")).status()).isEqualTo(200);
        assertThat(s.client().postWithCsrf("/api/v1/auth/refresh").status()).isEqualTo(200);
        // the other device is signed out
        assertThat(phone.get("/api/v1/me", phoneLogin.str("accessToken")).status()).isEqualTo(401);
        assertThat(phone.postWithCsrf("/api/v1/auth/refresh").status()).isEqualTo(401);

        assertThat(login(client(), s.email(), "amber lantern orchard", false).status()).isEqualTo(200);
        assertThat(deliver(s.email())).extracting(m -> m.subject()).contains("Your SyncSpace password was changed");
    }

    @Test
    void emailChangeIsConfirmedFromTheNewAddressAndNotifiesTheOldOne() {
        Signed s = signedIn();
        String newEmail = uniqueEmail();
        var wrongPw = call(s, HttpMethod.POST, "/api/v1/me/email", Map.of("newEmail", newEmail, "password", "bad bad bad"));
        assertThat(wrongPw.status()).isEqualTo(400);
        assertThat(call(s, HttpMethod.POST, "/api/v1/me/email", Map.of("newEmail", s.email().toUpperCase(),
                "password", PASSWORD)).str("code")).isEqualTo("SAME_EMAIL");

        var req = call(s, HttpMethod.POST, "/api/v1/me/email", Map.of("newEmail", newEmail, "password", PASSWORD));
        assertThat(req.status()).isEqualTo(202);
        assertThat(s.client().get("/api/v1/me", s.token()).body()).containsEntry("email", s.email()); // not yet

        String token = lastTokenSentTo(newEmail);
        var verified = s.client().post("/api/v1/auth/verify-email", Map.of("token", token));
        assertThat(verified.status()).isEqualTo(200);
        assertThat(verified.body()).containsEntry("emailChanged", true);
        assertThat(s.client().get("/api/v1/me", s.token()).body()).containsEntry("email", newEmail);
        assertThat(deliver(s.email())).extracting(m -> m.subject()).contains("Your SyncSpace email was changed");

        assertThat(login(client(), newEmail, PASSWORD, false).status()).isEqualTo(200);
        assertThat(login(client(), s.email(), PASSWORD, false).status()).isEqualTo(401);
    }

    @Test
    void emailChangeToAnAddressInUseLooksIdenticalButSendsNothing() {
        Signed s = signedIn();
        Signed other = signedIn();
        String fresh = uniqueEmail();
        var inUse = call(s, HttpMethod.POST, "/api/v1/me/email", Map.of("newEmail", other.email(), "password", PASSWORD));
        var free = call(s, HttpMethod.POST, "/api/v1/me/email", Map.of("newEmail", fresh, "password", PASSWORD));
        assertThat(inUse.status()).isEqualTo(free.status()).isEqualTo(202);
        assertThat(inUse.body()).isEqualTo(free.body());
        assertThat(deliver(other.email())).isEmpty();
        assertThat(deliver(fresh)).hasSize(1);
    }

    @Test
    void emailChangeLinkFailsIfTheAddressWasTakenMeanwhile() {
        Signed s = signedIn();
        String target = uniqueEmail();
        call(s, HttpMethod.POST, "/api/v1/me/email", Map.of("newEmail", target, "password", PASSWORD));
        String token = lastTokenSentTo(target);
        AuthTestClient squatter = client();
        squatter.post("/api/v1/auth/register", registration(target, uniqueUsername(), PASSWORD));
        var res = s.client().post("/api/v1/auth/verify-email", Map.of("token", token));
        assertThat(res.status()).isEqualTo(409);
        assertThat(res.str("code")).isEqualTo("EMAIL_UNAVAILABLE");
    }

    @Test
    void sessionsCanBeListedAndRevoked() {
        Signed laptop = signedIn();
        AuthTestClient phone = client();
        var phoneLogin = login(phone, laptop.email(), PASSWORD, true);
        AuthTestClient tablet = client();
        var tabletLogin = login(tablet, laptop.email(), PASSWORD, false);

        @SuppressWarnings("unchecked")
        List<Map<String, Object>> items = (List<Map<String, Object>>) (Object) listBody(laptop, "/api/v1/me/sessions");
        assertThat(items).hasSize(3);
        assertThat(items).filteredOn(i -> Boolean.TRUE.equals(i.get("current"))).hasSize(1);
        assertThat(items).allSatisfy(i -> assertThat(i).containsKeys("id", "userAgent", "createdAt", "lastSeenAt")
                .doesNotContainKeys("ipHash", "ip"));

        String phoneSession = items.stream().filter(i -> Boolean.TRUE.equals(i.get("rememberMe")))
                .map(i -> (String) i.get("id")).findFirst().orElseThrow();
        assertThat(call(laptop, HttpMethod.DELETE, "/api/v1/me/sessions/" + phoneSession, null).status()).isEqualTo(204);
        assertThat(phone.get("/api/v1/me", phoneLogin.str("accessToken")).status()).isEqualTo(401);
        assertThat(phone.postWithCsrf("/api/v1/auth/refresh").status()).isEqualTo(401);
        assertThat(tablet.get("/api/v1/me", tabletLogin.str("accessToken")).status()).isEqualTo(200);

        var others = call(laptop, HttpMethod.DELETE, "/api/v1/me/sessions?others=true", null);
        assertThat(others.status()).isEqualTo(200);
        assertThat(others.body()).containsEntry("revoked", 1);
        assertThat(tablet.get("/api/v1/me", tabletLogin.str("accessToken")).status()).isEqualTo(401);
        assertThat(laptop.client().get("/api/v1/me", laptop.token()).status()).isEqualTo(200);
        assertThat(listBody(laptop, "/api/v1/me/sessions")).hasSize(1);
    }

    @Test
    void cannotRevokeSomeoneElsesSession() {
        Signed a = signedIn();
        Signed b = signedIn();
        @SuppressWarnings("unchecked")
        String bSession = (String) ((Map<String, Object>) listBody(b, "/api/v1/me/sessions").get(0)).get("id");
        var res = call(a, HttpMethod.DELETE, "/api/v1/me/sessions/" + bSession, null);
        assertThat(res.status()).isEqualTo(404);
        assertThat(b.client().get("/api/v1/me", b.token()).status()).isEqualTo(200);
    }

    @Test
    void passwordChangeIsRateLimited() {
        Signed s = signedIn();
        for (int i = 0; i < 10; i++) {
            call(s, HttpMethod.POST, "/api/v1/me/password",
                    Map.of("currentPassword", "wrong wrong wrong", "newPassword", "amber lantern orchard"));
        }
        assertThat(call(s, HttpMethod.POST, "/api/v1/me/password",
                Map.of("currentPassword", PASSWORD, "newPassword", "amber lantern orchard")).status()).isEqualTo(429);
    }

    /** GET returning a JSON array (AuthTestClient parses objects only). */
    private List<Object> listBody(Signed s, String path) {
        var h = new org.springframework.http.HttpHeaders();
        h.setBearerAuth(s.token());
        h.set("X-Forwarded-For", "198.51.200.1");
        var r = http.exchange(path, HttpMethod.GET, new org.springframework.http.HttpEntity<>(h), List.class);
        @SuppressWarnings("unchecked")
        List<Object> body = r.getBody();
        return body;
    }
}
