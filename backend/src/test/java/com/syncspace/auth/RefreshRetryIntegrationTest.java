package com.syncspace.auth;

import static org.assertj.core.api.Assertions.assertThat;

import com.syncspace.auth.service.RefreshService;
import com.syncspace.support.AuthTestClient;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;

/**
 * The refresh retry window: a retry of the same refresh request (its response was lost after the
 * server rotated the token, or uncoordinated requests raced) receives the same successor, while
 * every other replay is still treated as token theft. See {@code RefreshService}.
 */
class RefreshRetryIntegrationTest extends AuthIntegrationTestBase {

    private static final String WHOAMI = "/api/v1/test/whoami";

    @Autowired RefreshService refreshService;

    /** Signs in and returns a client plus the cookies it held before its first refresh. */
    private record Signed(AuthTestClient c, String rt, String csrf) {}

    private Signed signedIn() {
        AuthTestClient c = client();
        login(c, verifiedAccount(c), PASSWORD, false);
        return new Signed(c, c.cookies.get("ss_rt"), c.cookies.get("ss_csrf"));
    }

    /** As if the last response never arrived: the browser still holds the earlier cookies. */
    private static void loseResponse(Signed s) {
        s.c.cookies.put("ss_rt", s.rt);
        s.c.cookies.put("ss_csrf", s.csrf);
    }

    private String sessionRevokeReason(String rt) {
        return jdbc.queryForObject("select coalesce(revoke_reason, 'ACTIVE') from user_sessions where id = (select"
                + " session_id from refresh_tokens where token_hash = sha256(?::bytea))", String.class, rt);
    }

    private int familySize(String rt) {
        return jdbc.queryForObject("select count(*) from refresh_tokens where family_id = (select family_id"
                + " from refresh_tokens where token_hash = sha256(?::bytea))", Integer.class, rt);
    }

    @Test
    void aRetryAfterALostResponseGetsTheSameSuccessorAndTheSessionContinues() {
        Signed s = signedIn();
        var first = s.c.postWithCsrf("/api/v1/auth/refresh");
        assertThat(first.status()).isEqualTo(200);
        String successor = s.c.cookies.get("ss_rt");
        int retriedBefore = auditCount("auth.refresh.retried");
        int reuseBefore = auditCount("auth.refresh.reuse_detected");

        loseResponse(s);
        var retry = s.c.postWithCsrf("/api/v1/auth/refresh");
        assertThat(retry.status()).isEqualTo(200);
        assertThat(s.c.cookies.get("ss_rt")).isEqualTo(successor);
        assertThat(s.c.get(WHOAMI, retry.str("accessToken")).status()).isEqualTo(200);
        assertThat(auditCount("auth.refresh.retried")).isEqualTo(retriedBefore + 1);
        assertThat(auditCount("auth.refresh.reuse_detected")).isEqualTo(reuseBefore);
        assertThat(familySize(successor)).isEqualTo(2); // no extra token was minted

        // the successor then rotates normally
        assertThat(s.c.postWithCsrf("/api/v1/auth/refresh").status()).isEqualTo(200);
        assertThat(s.c.cookies.get("ss_rt")).isNotEqualTo(successor);
        assertThat(sessionRevokeReason(successor)).isEqualTo("ACTIVE");
    }

    @Test
    void replayingAfterTheSuccessorWasUsedIsReuse() {
        Signed s = signedIn();
        assertThat(s.c.postWithCsrf("/api/v1/auth/refresh").status()).isEqualTo(200); // rt → successor
        assertThat(s.c.postWithCsrf("/api/v1/auth/refresh").status()).isEqualTo(200); // successor used
        int before = auditCount("auth.refresh.reuse_detected");

        loseResponse(s); // same token AND same CSRF value, inside the window
        assertThat(s.c.postWithCsrf("/api/v1/auth/refresh").status()).isEqualTo(401);
        assertThat(auditCount("auth.refresh.reuse_detected")).isEqualTo(before + 1);
        assertThat(sessionRevokeReason(s.rt)).isEqualTo("REFRESH_TOKEN_REUSE");
    }

    @Test
    void replayingAfterTheWindowIsReuse() {
        Signed s = signedIn();
        assertThat(s.c.postWithCsrf("/api/v1/auth/refresh").status()).isEqualTo(200);
        String successor = s.c.cookies.get("ss_rt");
        jdbc.update("update refresh_tokens set rotated_at = now() - interval '31 seconds'"
                + " where token_hash = sha256(?::bytea)", s.rt);

        loseResponse(s);
        assertThat(s.c.postWithCsrf("/api/v1/auth/refresh").status()).isEqualTo(401);
        assertThat(sessionRevokeReason(s.rt)).isEqualTo("REFRESH_TOKEN_REUSE");
        s.c.cookies.put("ss_rt", successor); // the 401 cleared both cookies
        s.c.cookies.put("ss_csrf", s.csrf);
        assertThat(s.c.postWithCsrf("/api/v1/auth/refresh").status()).isEqualTo(401); // whole family revoked
    }

    @Test
    void aStolenTokenWithoutTheRotatingRequestsCsrfValueIsReuseEvenInsideTheWindow() {
        Signed s = signedIn();
        assertThat(s.c.postWithCsrf("/api/v1/auth/refresh").status()).isEqualTo(200);

        AuthTestClient attacker = client();
        attacker.cookies.put("ss_rt", s.rt);
        attacker.cookies.put("ss_csrf", s.c.cookies.get("ss_csrf")); // even the *current* CSRF value
        assertThat(attacker.postWithCsrf("/api/v1/auth/refresh").status()).isEqualTo(401);
        assertThat(sessionRevokeReason(s.rt)).isEqualTo("REFRESH_TOKEN_REUSE");
        assertThat(s.c.postWithCsrf("/api/v1/auth/refresh").status()).isEqualTo(401);
    }

    @Test
    void aRetryOnARevokedSessionIsRefused() {
        Signed s = signedIn();
        var first = s.c.postWithCsrf("/api/v1/auth/refresh");
        assertThat(first.status()).isEqualTo(200);
        String successor = s.c.cookies.get("ss_rt");
        assertThat(s.c.postWithCsrf("/api/v1/auth/logout").status()).isEqualTo(204);

        s.c.cookies.put("ss_rt", s.rt);
        s.c.cookies.put("ss_csrf", s.csrf);
        assertThat(s.c.postWithCsrf("/api/v1/auth/refresh").status()).isEqualTo(401);
        assertThat(jdbc.queryForObject("select count(*) from refresh_tokens where session_id = (select session_id"
                + " from refresh_tokens where token_hash = sha256(?::bytea)) and successor_sealed is not null",
                Integer.class, successor)).isZero();
    }

    @Test
    void concurrentRefreshesWithTheSameCookiesAllGetTheSameSuccessor() throws Exception {
        Signed s = signedIn();
        int n = 8;
        ExecutorService pool = Executors.newFixedThreadPool(n);
        CountDownLatch go = new CountDownLatch(1);
        List<Future<Map.Entry<Integer, String>>> results = new ArrayList<>();
        for (int i = 0; i < n; i++) {
            AuthTestClient tab = client();
            tab.cookies.putAll(s.c.cookies);
            Callable<Map.Entry<Integer, String>> call = () -> {
                go.await();
                var r = tab.postWithCsrf("/api/v1/auth/refresh");
                return Map.entry(r.status(), String.valueOf(tab.cookies.get("ss_rt")));
            };
            results.add(pool.submit(call));
        }
        go.countDown();
        List<Integer> statuses = new ArrayList<>();
        List<String> tokens = new ArrayList<>();
        for (var f : results) {
            var e = f.get();
            statuses.add(e.getKey());
            tokens.add(e.getValue());
        }
        pool.shutdown();
        assertThat(statuses).containsOnly(200);
        assertThat(tokens).doesNotContain(s.rt).containsOnly(tokens.get(0));
        assertThat(familySize(s.rt)).isEqualTo(2);
        assertThat(sessionRevokeReason(s.rt)).isEqualTo("ACTIVE");
    }

    @Test
    void sealedSuccessorsAreEncryptedAndClearedAfterTheWindow() {
        Signed s = signedIn();
        assertThat(s.c.postWithCsrf("/api/v1/auth/refresh").status()).isEqualTo(200);
        String successor = s.c.cookies.get("ss_rt");
        String sealed = jdbc.queryForObject("select successor_sealed from refresh_tokens"
                + " where token_hash = sha256(?::bytea)", String.class, s.rt);
        assertThat(sealed).isNotBlank().doesNotContain(successor);
        assertThat(jdbc.queryForObject("select count(*) from refresh_tokens where successor_sealed like ?",
                Integer.class, "%" + successor + "%")).isZero();

        refreshService.clearExpiredRetryState();
        assertThat(jdbc.queryForObject("select successor_sealed is not null from refresh_tokens"
                + " where token_hash = sha256(?::bytea)", Boolean.class, s.rt)).isTrue(); // still in window

        jdbc.update("update refresh_tokens set rotated_at = now() - interval '31 seconds'"
                + " where token_hash = sha256(?::bytea)", s.rt);
        assertThat(refreshService.clearExpiredRetryState()).isGreaterThanOrEqualTo(1);
        assertThat(jdbc.queryForObject("select successor_sealed from refresh_tokens"
                + " where token_hash = sha256(?::bytea)", String.class, s.rt)).isNull();
    }

    @Test
    void reuseDetectionClearsSealedSuccessorsOfTheFamily() {
        Signed s = signedIn();
        assertThat(s.c.postWithCsrf("/api/v1/auth/refresh").status()).isEqualTo(200);
        AuthTestClient attacker = client();
        attacker.cookies.put("ss_rt", s.rt);
        attacker.cookies.put("ss_csrf", "attacker");
        assertThat(attacker.postWithCsrf("/api/v1/auth/refresh").status()).isEqualTo(401);
        assertThat(jdbc.queryForObject("select count(*) from refresh_tokens where family_id = (select family_id"
                + " from refresh_tokens where token_hash = sha256(?::bytea)) and successor_sealed is not null",
                Integer.class, s.rt)).isZero();
    }
}
