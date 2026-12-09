package com.syncspace.auth;

import static org.assertj.core.api.Assertions.assertThat;

import com.syncspace.common.security.ClientInfo;
import com.syncspace.support.AuthTestClient;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;

class RegistrationIntegrationTest extends AuthIntegrationTestBase {

    @Autowired ClientInfo clientInfo;

    @Test
    void registrationSendsVerificationEmailWithFragmentTokenAndStoresOnlyItsHash() {
        AuthTestClient c = client();
        String email = uniqueEmail();
        var res = c.post("/api/v1/auth/register", registration(email, uniqueUsername(), PASSWORD));
        assertThat(res.status()).isEqualTo(202);

        var sent = deliver(email);
        assertThat(sent).singleElement().satisfies(m -> {
            assertThat(m.subject()).isEqualTo("Verify your SyncSpace email");
            assertThat(m.text()).contains("http://localhost:3000/verify-email#token=");
            assertThat(m.html()).contains("/verify-email#token=");
        });
        String token = AuthTestClient.tokenFrom(sent.get(0).text());
        assertThat(jdbc.queryForObject("select count(*) from email_verification_tokens where token_hash = sha256(?::bytea)",
                Integer.class, token)).isEqualTo(1);
        assertThat(jdbc.queryForObject("select status from users where email = ?::citext", String.class, email))
                .isEqualTo("PENDING_VERIFICATION");
        // the outbox payload no longer holds the (sealed) token after delivery
        assertThat(jdbc.queryForObject("select count(*) from outbox_events where processed_at is not null"
                + " and jsonb_exists(payload, 'secret')", Integer.class)).isZero();
    }

    @Test
    void duplicateEmailGetsIdenticalResponseNoEmailAndIsAudited() {
        AuthTestClient c = client();
        String email = uniqueEmail();
        var first = c.post("/api/v1/auth/register", registration(email, uniqueUsername(), PASSWORD));
        deliver(email);
        mail.clear();
        int before = auditCount("auth.register.duplicate_email");

        var second = c.post("/api/v1/auth/register",
                registration(email.toUpperCase(), uniqueUsername(), "another long passphrase"));
        assertThat(second.status()).isEqualTo(first.status()).isEqualTo(202);
        assertThat(second.body()).isEqualTo(first.body());
        assertThat(deliver(email)).as("no email to the existing owner").isEmpty();
        assertThat(mail.sent()).isEmpty();
        assertThat(jdbc.queryForObject("select count(*) from users where email = ?::citext", Integer.class, email))
                .isEqualTo(1);
        assertThat(auditCount("auth.register.duplicate_email")).isEqualTo(before + 1);
        assertThat(jdbc.queryForObject("select count(*) from audit_logs where action = 'auth.register.duplicate_email'"
                        + " and metadata->>'emailHash' = ? and ip_hash is not null", Integer.class,
                clientInfo.emailHash(email))).isEqualTo(1);
        // raw email never written to the audit log
        assertThat(jdbc.queryForObject("select count(*) from audit_logs where metadata::text ilike ?", Integer.class,
                "%" + email + "%")).isZero();
    }

    @Test
    void takenUsernameIs409RegardlessOfEmail() {
        AuthTestClient c = client();
        String username = uniqueUsername();
        c.post("/api/v1/auth/register", registration(uniqueEmail(), username, PASSWORD));
        var res = c.post("/api/v1/auth/register", registration(uniqueEmail(), username.toUpperCase(), PASSWORD));
        assertThat(res.status()).isEqualTo(409);
        assertThat(res.str("code")).isEqualTo("USERNAME_TAKEN");
    }

    @Test
    void weakPasswordAndInvalidFieldsAreRejected() {
        AuthTestClient c = client();
        var weak = c.post("/api/v1/auth/register", registration(uniqueEmail(), uniqueUsername(), "password1234"));
        assertThat(weak.status()).isEqualTo(422);
        assertThat(weak.str("code")).isEqualTo("WEAK_PASSWORD");

        Map<String, Object> bad = new HashMap<>(registration("not-an-email", "x", PASSWORD));
        bad.put("acceptTerms", false);
        var invalid = c.post("/api/v1/auth/register", bad);
        assertThat(invalid.status()).isEqualTo(400);
        assertThat(invalid.str("code")).isEqualTo("VALIDATION_FAILED");
        @SuppressWarnings("unchecked")
        List<Map<String, String>> errors = (List<Map<String, String>>) invalid.body().get("errors");
        assertThat(errors).extracting(e -> e.get("field")).contains("email", "username", "acceptTerms");
    }

    @Test
    void registrationIsRateLimitedPerIp() {
        AuthTestClient c = client();
        for (int i = 0; i < 10; i++) {
            assertThat(c.post("/api/v1/auth/register", registration(uniqueEmail(), uniqueUsername(), PASSWORD))
                    .status()).isEqualTo(202);
        }
        var limited = c.post("/api/v1/auth/register", registration(uniqueEmail(), uniqueUsername(), PASSWORD));
        assertThat(limited.status()).isEqualTo(429);
        assertThat(limited.str("code")).isEqualTo("RATE_LIMITED");
        assertThat(Long.parseLong(limited.headers().getFirst("Retry-After"))).isPositive();
        // duplicate-email attempts count against the same limit
        assertThat(client().post("/api/v1/auth/register", registration(uniqueEmail(), uniqueUsername(), PASSWORD))
                .status()).isEqualTo(202);
    }

    @Test
    void verificationTokenIsSingleUseAndUnverifiedLoginIsRefused() {
        AuthTestClient c = client();
        String email = uniqueEmail();
        c.post("/api/v1/auth/register", registration(email, uniqueUsername(), PASSWORD));
        String token = lastTokenSentTo(email);

        var unverified = login(c, email, PASSWORD, false);
        assertThat(unverified.status()).isEqualTo(403);
        assertThat(unverified.str("code")).isEqualTo("EMAIL_NOT_VERIFIED");
        assertThat(unverified.setCookie("ss_rt")).isNull();

        assertThat(c.post("/api/v1/auth/verify-email", Map.of("token", token)).status()).isEqualTo(200);
        var reused = c.post("/api/v1/auth/verify-email", Map.of("token", token));
        assertThat(reused.status()).isEqualTo(400);
        assertThat(reused.str("code")).isEqualTo("INVALID_TOKEN");
        assertThat(login(c, email, PASSWORD, false).status()).isEqualTo(200);
    }

    @Test
    void expiredOrUnknownVerificationTokenIsRejected() {
        AuthTestClient c = client();
        String email = uniqueEmail();
        c.post("/api/v1/auth/register", registration(email, uniqueUsername(), PASSWORD));
        String token = lastTokenSentTo(email);
        jdbc.update("update email_verification_tokens set expires_at = now() - interval '1 minute'"
                + " where token_hash = sha256(?::bytea)", token);
        assertThat(c.post("/api/v1/auth/verify-email", Map.of("token", token)).str("code")).isEqualTo("INVALID_TOKEN");
        assertThat(c.post("/api/v1/auth/verify-email", Map.of("token", "x".repeat(43))).status()).isEqualTo(400);
    }

    @Test
    void resendIsGenericInvalidatesOldTokenAndSkipsVerifiedAccounts() {
        AuthTestClient c = client();
        String email = uniqueEmail();
        c.post("/api/v1/auth/register", registration(email, uniqueUsername(), PASSWORD));
        String first = lastTokenSentTo(email);
        mail.clear();

        var pending = c.post("/api/v1/auth/resend-verification", Map.of("email", email));
        var unknown = c.post("/api/v1/auth/resend-verification", Map.of("email", uniqueEmail()));
        assertThat(pending.status()).isEqualTo(unknown.status()).isEqualTo(202);
        assertThat(pending.body()).isEqualTo(unknown.body());
        String second = lastTokenSentTo(email);
        assertThat(second).isNotEqualTo(first);
        assertThat(c.post("/api/v1/auth/verify-email", Map.of("token", first)).status()).isEqualTo(400);
        assertThat(c.post("/api/v1/auth/verify-email", Map.of("token", second)).status()).isEqualTo(200);

        mail.clear();
        assertThat(c.post("/api/v1/auth/resend-verification", Map.of("email", email)).status()).isEqualTo(202);
        assertThat(deliver(email)).as("verified account gets no new link").isEmpty();
    }

    @Test
    void resendIsRateLimitedPerAccount() {
        AuthTestClient c = client();
        String email = uniqueEmail();
        for (int i = 0; i < 3; i++) {
            assertThat(c.post("/api/v1/auth/resend-verification", Map.of("email", email)).status()).isEqualTo(202);
        }
        assertThat(client().post("/api/v1/auth/resend-verification", Map.of("email", email)).status()).isEqualTo(429);
    }
}
