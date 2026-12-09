package com.syncspace.auth;

import static org.assertj.core.api.Assertions.assertThat;

import com.syncspace.support.AuthTestClient;
import java.util.Map;
import org.junit.jupiter.api.Test;

class PasswordResetIntegrationTest extends AuthIntegrationTestBase {

    private static final String NEW_PASSWORD = "amber lantern orchard";

    @Test
    void forgotPasswordIsGenericAndOnlyEmailsRealAccounts() {
        AuthTestClient c = client();
        String email = verifiedAccount(c);
        String ghost = uniqueEmail();
        var known = c.post("/api/v1/auth/forgot-password", Map.of("email", email));
        var unknown = c.post("/api/v1/auth/forgot-password", Map.of("email", ghost));
        assertThat(known.status()).isEqualTo(unknown.status()).isEqualTo(202);
        assertThat(known.body()).isEqualTo(unknown.body());
        assertThat(deliver(email)).singleElement().satisfies(m -> {
            assertThat(m.subject()).isEqualTo("Reset your SyncSpace password");
            assertThat(m.text()).contains("/reset-password#token=", "30 minutes");
        });
        assertThat(deliver(ghost)).isEmpty();
    }

    @Test
    void resetChangesPasswordRevokesEverySessionAndNotifies() {
        AuthTestClient laptop = client();
        String email = verifiedAccount(laptop);
        var s1 = login(laptop, email, PASSWORD, true);
        AuthTestClient phone = client();
        var s2 = login(phone, email, PASSWORD, false);

        laptop.post("/api/v1/auth/forgot-password", Map.of("email", email));
        String token = lastTokenSentTo(email);
        mail.clear();

        var weak = laptop.post("/api/v1/auth/reset-password", Map.of("token", token, "newPassword", "password1234"));
        assertThat(weak.status()).isEqualTo(422);
        assertThat(weak.str("code")).isEqualTo("WEAK_PASSWORD");

        // weak attempt did not consume the token
        var ok = laptop.post("/api/v1/auth/reset-password", Map.of("token", token, "newPassword", NEW_PASSWORD));
        assertThat(ok.status()).isEqualTo(204);
        assertThat(ok.setCookie("ss_rt")).contains("Max-Age=0");

        for (var s : new AuthTestClient.Res[] {s1, s2}) {
            assertThat(phone.get("/api/v1/test/whoami", s.str("accessToken")).status()).isEqualTo(401);
        }
        assertThat(phone.postWithCsrf("/api/v1/auth/refresh").status()).isEqualTo(401);

        assertThat(login(client(), email, PASSWORD, false).status()).isEqualTo(401);
        assertThat(login(client(), email, NEW_PASSWORD, false).status()).isEqualTo(200);

        var reused = laptop.post("/api/v1/auth/reset-password", Map.of("token", token, "newPassword", "another fine passphrase"));
        assertThat(reused.status()).isEqualTo(400);
        assertThat(reused.str("code")).isEqualTo("INVALID_TOKEN");

        assertThat(deliver(email)).extracting(m -> m.subject()).contains("Your SyncSpace password was changed");
        assertThat(auditCount("auth.password_reset.completed")).isPositive();
    }

    @Test
    void newerResetLinkInvalidatesOlderOneAndExpiryIsEnforced() {
        AuthTestClient c = client();
        String email = verifiedAccount(c);
        c.post("/api/v1/auth/forgot-password", Map.of("email", email));
        String first = lastTokenSentTo(email);
        c.post("/api/v1/auth/forgot-password", Map.of("email", email));
        String second = lastTokenSentTo(email);
        assertThat(c.post("/api/v1/auth/reset-password", Map.of("token", first, "newPassword", NEW_PASSWORD))
                .status()).isEqualTo(400);

        jdbc.update("update password_reset_tokens set expires_at = now() - interval '1 second'"
                + " where token_hash = sha256(?::bytea)", second);
        assertThat(c.post("/api/v1/auth/reset-password", Map.of("token", second, "newPassword", NEW_PASSWORD))
                .status()).isEqualTo(400);
        assertThat(login(c, email, PASSWORD, false).status()).isEqualTo(200);
    }

    @Test
    void resetLinkAlsoVerifiesAPendingAccount() {
        AuthTestClient c = client();
        String email = uniqueEmail();
        c.post("/api/v1/auth/register", registration(email, uniqueUsername(), PASSWORD));
        deliver(email);
        mail.clear();
        c.post("/api/v1/auth/forgot-password", Map.of("email", email));
        String token = lastTokenSentTo(email);
        assertThat(c.post("/api/v1/auth/reset-password", Map.of("token", token, "newPassword", NEW_PASSWORD))
                .status()).isEqualTo(204);
        assertThat(login(c, email, NEW_PASSWORD, false).status()).isEqualTo(200);
    }

    @Test
    void forgotPasswordIsRateLimitedPerAccountAcrossIps() {
        String email = verifiedAccount(client());
        for (int i = 0; i < 3; i++) {
            assertThat(client().post("/api/v1/auth/forgot-password", Map.of("email", email)).status()).isEqualTo(202);
        }
        var limited = client().post("/api/v1/auth/forgot-password", Map.of("email", email));
        assertThat(limited.status()).isEqualTo(429);
        assertThat(deliver(email)).hasSize(3);
    }

    @Test
    void forgotPasswordIsRateLimitedPerIp() {
        AuthTestClient c = client();
        for (int i = 0; i < 10; i++) c.post("/api/v1/auth/forgot-password", Map.of("email", uniqueEmail()));
        assertThat(c.post("/api/v1/auth/forgot-password", Map.of("email", uniqueEmail())).status()).isEqualTo(429);
    }
}
