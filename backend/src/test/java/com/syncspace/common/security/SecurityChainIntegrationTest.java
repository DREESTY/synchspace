package com.syncspace.common.security;

import static org.assertj.core.api.Assertions.assertThat;

import com.syncspace.common.id.Ids;
import com.syncspace.support.IntegrationTestBase;
import com.syncspace.user.domain.User;
import com.syncspace.user.domain.UserSession;
import com.syncspace.user.repository.UserRepository;
import com.syncspace.user.repository.UserSessionRepository;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.web.client.TestRestTemplate;
import org.springframework.http.HttpEntity;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;

class SecurityChainIntegrationTest extends IntegrationTestBase {

    @Autowired TestRestTemplate http;
    @Autowired AccessTokenService tokens;
    @Autowired UserRepository users;
    @Autowired UserSessionRepository sessions;
    @Autowired JdbcTemplate jdbc;
    @Autowired JwtKeys keys;

    record Fixture(User user, UserSession session) {}

    private Fixture activeUserWithSession() {
        Instant now = Instant.now();
        User u = User.register("chain-" + Ids.newId() + "@example.com",
                "c" + Ids.newId().toString().replace("-", "").substring(0, 12), "hash", now);
        u.markEmailVerified(now);
        users.saveAndFlush(u);
        UserSession s = sessions.saveAndFlush(UserSession.start(u.getId(), "JUnit", null, false, now));
        return new Fixture(u, s);
    }

    @SuppressWarnings("rawtypes")
    private ResponseEntity<Map> whoami(String token) {
        HttpHeaders h = new HttpHeaders();
        if (token != null) h.setBearerAuth(token);
        return http.exchange("/api/v1/test/whoami", HttpMethod.GET, new HttpEntity<>(h), Map.class);
    }

    @Test
    void jwksIsPublicAndMatchesTheSigningKey() {
        @SuppressWarnings("rawtypes")
        ResponseEntity<Map> res = http.getForEntity("/.well-known/jwks.json", Map.class);
        assertThat(res.getStatusCode()).isEqualTo(HttpStatus.OK);
        assertThat(res.getHeaders().getCacheControl()).contains("max-age=300");
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> list = (List<Map<String, Object>>) res.getBody().get("keys");
        assertThat(list).extracting(k -> k.get("kid")).contains(keys.signingKey().getKeyID());
        assertThat(list).allSatisfy(k -> assertThat(k).doesNotContainKey("d"));
    }

    @Test
    void validTokenForLiveSessionIsAccepted() {
        Fixture f = activeUserWithSession();
        String token = tokens.issue(f.user().getId(), f.session().getId(), f.user().getTokenVersion()).token();
        var res = whoami(token);
        assertThat(res.getStatusCode()).isEqualTo(HttpStatus.OK);
        assertThat(res.getBody()).containsEntry("userId", f.user().getId().toString())
                .containsEntry("sessionId", f.session().getId().toString());
    }

    @Test
    void missingOrGarbageTokenIs401ProblemJson() {
        assertThat(whoami(null).getStatusCode()).isEqualTo(HttpStatus.UNAUTHORIZED);
        var res = whoami("not-a-jwt");
        assertThat(res.getStatusCode()).isEqualTo(HttpStatus.UNAUTHORIZED);
        assertThat(res.getBody()).containsEntry("code", "UNAUTHENTICATED");
        assertThat(res.getHeaders().getFirst("WWW-Authenticate")).startsWith("Bearer");
    }

    @Test
    void revokedSessionInvalidatesItsAccessTokenImmediately() {
        Fixture f = activeUserWithSession();
        String token = tokens.issue(f.user().getId(), f.session().getId(), 0).token();
        assertThat(whoami(token).getStatusCode()).isEqualTo(HttpStatus.OK);
        jdbc.update("update user_sessions set revoked_at = now() where id = ?", f.session().getId());
        assertThat(whoami(token).getStatusCode()).isEqualTo(HttpStatus.UNAUTHORIZED);
    }

    @Test
    void tokenVersionBumpInvalidatesOldTokens() {
        Fixture f = activeUserWithSession();
        String token = tokens.issue(f.user().getId(), f.session().getId(), 0).token();
        jdbc.update("update users set token_version = token_version + 1 where id = ?", f.user().getId());
        assertThat(whoami(token).getStatusCode()).isEqualTo(HttpStatus.UNAUTHORIZED);
        assertThat(whoami(tokens.issue(f.user().getId(), f.session().getId(), 1).token()).getStatusCode())
                .isEqualTo(HttpStatus.OK);
    }

    @Test
    void disabledUserAndForeignSessionAreRejected() {
        Fixture a = activeUserWithSession();
        Fixture b = activeUserWithSession();
        // token for user A claiming user B's session
        assertThat(whoami(tokens.issue(a.user().getId(), b.session().getId(), 0).token()).getStatusCode())
                .isEqualTo(HttpStatus.UNAUTHORIZED);
        jdbc.update("update users set status = 'DISABLED' where id = ?", a.user().getId());
        assertThat(whoami(tokens.issue(a.user().getId(), a.session().getId(), 0).token()).getStatusCode())
                .isEqualTo(HttpStatus.UNAUTHORIZED);
    }

    @Test
    void securityHeadersArePresent() {
        var res = http.getForEntity("/api/v1/health", Map.class);
        assertThat(res.getHeaders().getFirst("X-Content-Type-Options")).isEqualTo("nosniff");
        assertThat(res.getHeaders().getFirst("X-Frame-Options")).isEqualTo("DENY");
        assertThat(res.getHeaders().getFirst("Referrer-Policy")).isEqualTo("no-referrer");
    }

    @Test
    void prometheusIsNotPublic() {
        assertThat(http.getForEntity("/actuator/prometheus", String.class).getStatusCode())
                .isEqualTo(HttpStatus.UNAUTHORIZED);
    }
}
