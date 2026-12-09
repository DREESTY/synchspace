package com.syncspace.common.security;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.syncspace.support.TestSecurityProperties;
import java.security.KeyPair;
import java.security.interfaces.RSAPublicKey;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.security.oauth2.jwt.JwtDecoder;
import org.springframework.security.oauth2.jwt.JwtException;

class JwtTokenTest {

    static KeyPair current;
    static KeyPair other;
    final SecurityProperties props = TestSecurityProperties.create();
    final JwtConfig config = new JwtConfig();

    @BeforeAll
    static void keys() throws Exception {
        current = JwtKeys.generate();
        other = JwtKeys.generate();
    }

    private AccessTokenService issuer(JwtKeys keys, Clock clock, SecurityProperties p) {
        return new AccessTokenService(config.jwtEncoder(keys), keys, p, clock);
    }

    @Test
    void issuesRs256TokenWithKidAndRequiredClaims() {
        JwtKeys keys = JwtKeys.of(current, List.of());
        UUID user = UUID.randomUUID(), session = UUID.randomUUID();
        String token = issuer(keys, Clock.systemUTC(), props).issue(user, session, 7).token();

        Jwt jwt = config.jwtDecoder(keys, props).decode(token);
        assertThat(jwt.getHeaders()).containsEntry("alg", "RS256").containsEntry("kid", keys.signingKey().getKeyID());
        assertThat(jwt.getSubject()).isEqualTo(user.toString());
        assertThat(jwt.getClaimAsString("sid")).isEqualTo(session.toString());
        assertThat(((Number) jwt.getClaims().get("ver")).intValue()).isEqualTo(7);
        assertThat(jwt.getAudience()).containsExactly("syncspace");
        assertThat(Duration.between(jwt.getIssuedAt(), jwt.getExpiresAt())).isEqualTo(Duration.ofMinutes(15));
    }

    @Test
    void rejectsTokenSignedByUnknownKey() {
        String forged = issuer(JwtKeys.of(other, List.of()), Clock.systemUTC(), props)
                .issue(UUID.randomUUID(), UUID.randomUUID(), 0).token();
        JwtDecoder decoder = config.jwtDecoder(JwtKeys.of(current, List.of()), props);
        assertThatThrownBy(() -> decoder.decode(forged)).isInstanceOf(JwtException.class);
    }

    @Test
    void rejectsExpiredToken() {
        JwtKeys keys = JwtKeys.of(current, List.of());
        Clock past = Clock.fixed(Instant.now().minus(Duration.ofHours(1)), ZoneOffset.UTC);
        String expired = issuer(keys, past, props).issue(UUID.randomUUID(), UUID.randomUUID(), 0).token();
        assertThatThrownBy(() -> config.jwtDecoder(keys, props).decode(expired))
                .isInstanceOf(JwtException.class).hasMessageContaining("Expired JWT");
    }

    @Test
    void rejectsWrongAudienceAndWrongIssuer() {
        JwtKeys keys = JwtKeys.of(current, List.of());
        SecurityProperties otherAud = new SecurityProperties(props.appBaseUrl(), props.allowedOrigins(),
                props.trustedProxies(), props.ipHashSecret(), props.payloadKey(),
                new SecurityProperties.Jwt("https://evil.test", "other", Duration.ofMinutes(15), null, "", true, List.of()),
                props.session(), props.cookies(), props.tokens(), props.rateLimits());
        String token = issuer(keys, Clock.systemUTC(), otherAud).issue(UUID.randomUUID(), UUID.randomUUID(), 0).token();
        assertThatThrownBy(() -> config.jwtDecoder(keys, props).decode(token)).isInstanceOf(JwtException.class);
    }

    @Test
    void previousKeyStillVerifiesDuringRotation() {
        String oldToken = issuer(JwtKeys.of(other, List.of()), Clock.systemUTC(), props)
                .issue(UUID.randomUUID(), UUID.randomUUID(), 0).token();
        JwtKeys rotated = JwtKeys.of(current, List.of((RSAPublicKey) other.getPublic()));
        assertThat(config.jwtDecoder(rotated, props).decode(oldToken).getSubject()).isNotBlank();
    }

    @Test
    void jwksExposesOnlyPublicKeyMaterial() {
        JwtKeys keys = JwtKeys.of(current, List.of((RSAPublicKey) other.getPublic()));
        Map<String, Object> json = keys.publicJwks().toJSONObject(true);
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> list = (List<Map<String, Object>>) json.get("keys");
        assertThat(list).hasSize(2);
        assertThat(list).allSatisfy(k -> {
            assertThat(k).containsEntry("kty", "RSA").containsEntry("use", "sig").containsEntry("alg", "RS256");
            assertThat(k).containsKeys("n", "e", "kid").doesNotContainKeys("d", "p", "q", "dp", "dq", "qi");
        });
    }
}
