package com.syncspace.auth;

import static org.assertj.core.api.Assertions.assertThat;

import com.syncspace.support.AuthTestClient;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpMethod;

class SessionLifecycleIntegrationTest extends AuthIntegrationTestBase {

    private static final String WHOAMI = "/api/v1/test/whoami";

    @Test
    void loginIssuesAccessTokenAndHardenedCookies() {
        AuthTestClient c = client();
        String email = verifiedAccount(c);
        var res = login(c, email.toUpperCase(), PASSWORD, false);
        assertThat(res.status()).isEqualTo(200);
        assertThat(res.headers().getCacheControl()).contains("no-store");
        assertThat(res.str("accessToken")).isNotBlank();
        @SuppressWarnings("unchecked")
        Map<String, Object> user = (Map<String, Object>) res.body().get("user");
        assertThat(user).containsEntry("email", email).containsEntry("emailVerified", true)
                .containsEntry("fullName", "Ada Lovelace");
        assertThat(res.body()).doesNotContainKey("refreshToken");

        String rt = res.setCookie("ss_rt");
        assertThat(rt).contains("HttpOnly", "Secure", "SameSite=Lax", "Path=/api/v1/auth").doesNotContain("Max-Age");
        String csrf = res.setCookie("ss_csrf");
        assertThat(csrf).contains("Secure", "SameSite=Lax", "Path=/").doesNotContain("HttpOnly");

        assertThat(c.get(WHOAMI, res.str("accessToken")).status()).isEqualTo(200);
        // only the hash of the refresh token is stored
        assertThat(jdbc.queryForObject("select count(*) from refresh_tokens where token_hash = sha256(?::bytea)",
                Integer.class, c.cookies.get("ss_rt"))).isEqualTo(1);
    }

    @Test
    void rememberMeMakesCookiesPersistent() {
        AuthTestClient c = client();
        var res = login(c, verifiedAccount(c), PASSWORD, true);
        assertThat(res.setCookie("ss_rt")).contains("Max-Age=2592000");
        assertThat(res.setCookie("ss_csrf")).contains("Max-Age=2592000");
    }

    @Test
    void wrongPasswordAndUnknownEmailAreIndistinguishable() {
        AuthTestClient c = client();
        String email = verifiedAccount(c);
        var wrong = login(c, email, "not the right password", false);
        var unknown = login(c, uniqueEmail(), "not the right password", false);
        assertThat(wrong.status()).isEqualTo(unknown.status()).isEqualTo(401);
        assertThat(wrong.str("code")).isEqualTo(unknown.str("code")).isEqualTo("INVALID_CREDENTIALS");
        assertThat(wrong.str("detail")).isEqualTo(unknown.str("detail"));
        assertThat(wrong.setCookies()).isEmpty();
        assertThat(jdbc.queryForObject("select count(*) from audit_logs where action = 'auth.login.failed'"
                + " and metadata->>'reason' = 'unknown_email'", Integer.class)).isPositive();
    }

    @Test
    void repeatedFailuresLockTheAccountTemporarilyEvenFromNewIps() {
        String email = verifiedAccount(client());
        for (int i = 0; i < 10; i++) {
            assertThat(login(client(), email, "wrong password " + i, false).status()).isEqualTo(401);
        }
        var locked = login(client(), email, PASSWORD, false);
        assertThat(locked.status()).isEqualTo(429);
        assertThat(locked.headers().getFirst("Retry-After")).isNotNull();
    }

    @Test
    void loginIsRateLimitedPerIp() {
        AuthTestClient c = client();
        for (int i = 0; i < 30; i++) login(c, uniqueEmail(), "whatever password", false);
        assertThat(login(c, uniqueEmail(), "whatever password", false).status()).isEqualTo(429);
    }

    @Test
    void refreshRotatesTokensAndSurvivesAPageReload() {
        AuthTestClient c = client();
        login(c, verifiedAccount(c), PASSWORD, false);
        String rt1 = c.cookies.get("ss_rt");

        // "page reload": no access token in memory, only cookies
        var r1 = c.postWithCsrf("/api/v1/auth/refresh");
        assertThat(r1.status()).isEqualTo(200);
        assertThat(r1.str("accessToken")).isNotBlank();
        assertThat(r1.body()).containsKey("user");
        String rt2 = c.cookies.get("ss_rt");
        assertThat(rt2).isNotEqualTo(rt1);
        assertThat(c.get(WHOAMI, r1.str("accessToken")).status()).isEqualTo(200);

        var r2 = c.postWithCsrf("/api/v1/auth/refresh");
        assertThat(r2.status()).isEqualTo(200);
        assertThat(jdbc.queryForObject("select count(distinct family_id) from refresh_tokens"
                + " where token_hash in (sha256(?::bytea), sha256(?::bytea))", Integer.class, rt1, rt2)).isEqualTo(1);
    }

    @Test
    void refreshRequiresOriginAndCsrfToken() {
        AuthTestClient c = client();
        login(c, verifiedAccount(c), PASSWORD, false);
        String rt = c.cookies.get("ss_rt");

        var noCsrf = c.send(HttpMethod.POST, "/api/v1/auth/refresh", null, null, false);
        assertThat(noCsrf.status()).isEqualTo(403);
        assertThat(noCsrf.str("code")).isEqualTo("CSRF_FAILED");

        c.csrfHeaderOverride = "forged";   // header does not match the ss_csrf cookie
        var forged = c.postWithCsrf("/api/v1/auth/refresh");
        assertThat(forged.status()).isEqualTo(403);
        assertThat(forged.str("code")).isEqualTo("CSRF_FAILED");
        c.csrfHeaderOverride = null;

        // rejected attempts did not consume the refresh token
        assertThat(c.cookies.get("ss_rt")).isEqualTo(rt);
        assertThat(c.postWithCsrf("/api/v1/auth/refresh").status()).isEqualTo(200);
    }

    @Test
    void replayedRefreshTokenRevokesTheWholeSession() {
        AuthTestClient c = client();
        var login = login(c, verifiedAccount(c), PASSWORD, false);
        String stolen = c.cookies.get("ss_rt");
        var legit = c.postWithCsrf("/api/v1/auth/refresh");
        assertThat(legit.status()).isEqualTo(200);
        String current = c.cookies.get("ss_rt");
        int before = auditCount("auth.refresh.reuse_detected");

        // attacker replays the already-rotated token
        AuthTestClient attacker = client();
        attacker.cookies.put("ss_rt", stolen);
        attacker.cookies.put("ss_csrf", "attacker-csrf");
        var replay = attacker.postWithCsrf("/api/v1/auth/refresh");
        assertThat(replay.status()).isEqualTo(401);
        assertThat(replay.str("code")).isEqualTo("INVALID_REFRESH_TOKEN");
        assertThat(replay.setCookie("ss_rt")).contains("Max-Age=0");
        assertThat(auditCount("auth.refresh.reuse_detected")).isEqualTo(before + 1);

        // the legitimate holder's newest token and access tokens are dead too
        assertThat(c.cookies.get("ss_rt")).isEqualTo(current);
        assertThat(c.postWithCsrf("/api/v1/auth/refresh").status()).isEqualTo(401);
        assertThat(c.get(WHOAMI, legit.str("accessToken")).status()).isEqualTo(401);
        assertThat(c.get(WHOAMI, login.str("accessToken")).status()).isEqualTo(401);
        assertThat(jdbc.queryForObject("select revoke_reason from user_sessions where id = (select session_id"
                + " from refresh_tokens where token_hash = sha256(?::bytea))", String.class, stolen))
                .isEqualTo("REFRESH_TOKEN_REUSE");
    }

    @Test
    void expiredRefreshTokenIsRejected() {
        AuthTestClient c = client();
        login(c, verifiedAccount(c), PASSWORD, false);
        jdbc.update("update refresh_tokens set expires_at = now() - interval '1 second'"
                + " where token_hash = sha256(?::bytea)", c.cookies.get("ss_rt"));
        assertThat(c.postWithCsrf("/api/v1/auth/refresh").status()).isEqualTo(401);
    }

    @Test
    void refreshWithoutCookieIs401() {
        AuthTestClient c = client();
        c.cookies.put("ss_csrf", "x");
        assertThat(c.postWithCsrf("/api/v1/auth/refresh").status()).isEqualTo(401);
    }

    @Test
    void logoutRevokesOnlyThisSession() {
        AuthTestClient laptop = client();
        String email = verifiedAccount(laptop);
        var a = login(laptop, email, PASSWORD, false);
        AuthTestClient phone = client();
        var b = login(phone, email, PASSWORD, false);

        var out = laptop.postWithCsrf("/api/v1/auth/logout");
        assertThat(out.status()).isEqualTo(204);
        assertThat(out.setCookie("ss_rt")).contains("Max-Age=0");
        assertThat(laptop.get(WHOAMI, a.str("accessToken")).status()).isEqualTo(401);

        AuthTestClient replay = client();
        replay.cookies.put("ss_rt", extractRevoked(a));
        replay.cookies.put("ss_csrf", "x");
        assertThat(replay.postWithCsrf("/api/v1/auth/refresh").status()).isEqualTo(401);

        assertThat(phone.get(WHOAMI, b.str("accessToken")).status()).isEqualTo(200);
        assertThat(phone.postWithCsrf("/api/v1/auth/refresh").status()).isEqualTo(200);
    }

    @Test
    void logoutRequiresCsrf() {
        AuthTestClient c = client();
        var res = login(c, verifiedAccount(c), PASSWORD, false);
        assertThat(c.send(HttpMethod.POST, "/api/v1/auth/logout", null, null, false).status()).isEqualTo(403);
        assertThat(c.get(WHOAMI, res.str("accessToken")).status()).isEqualTo(200);
    }

    private static String extractRevoked(AuthTestClient.Res loginRes) {
        String c = loginRes.setCookie("ss_rt");
        return c.substring("ss_rt=".length(), c.indexOf(';'));
    }

    @Test
    void disabledAccountCannotLogInOrRefresh() {
        AuthTestClient c = client();
        String email = verifiedAccount(c);
        login(c, email, PASSWORD, false);
        UUID id = jdbc.queryForObject("select id from users where email = ?::citext", UUID.class, email);
        jdbc.update("update users set status = 'DISABLED' where id = ?", id);
        assertThat(c.postWithCsrf("/api/v1/auth/refresh").status()).isEqualTo(401);
        var res = login(client(), email, PASSWORD, false);
        assertThat(res.status()).isEqualTo(403);
        assertThat(res.str("code")).isEqualTo("ACCOUNT_DISABLED");
    }
}
