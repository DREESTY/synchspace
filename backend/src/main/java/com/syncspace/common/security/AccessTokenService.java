package com.syncspace.common.security;

import java.time.Clock;
import java.time.Instant;
import java.util.UUID;
import org.springframework.security.oauth2.jose.jws.SignatureAlgorithm;
import org.springframework.security.oauth2.jwt.JwsHeader;
import org.springframework.security.oauth2.jwt.JwtClaimsSet;
import org.springframework.security.oauth2.jwt.JwtEncoder;
import org.springframework.security.oauth2.jwt.JwtEncoderParameters;
import org.springframework.stereotype.Service;

/** Issues short-lived RS256 access tokens: sub (user), sid (session), ver (token version). */
@Service
public class AccessTokenService {

    public record IssuedAccessToken(String token, Instant expiresAt) {}

    private final JwtEncoder encoder;
    private final JwtKeys keys;
    private final SecurityProperties props;
    private final Clock clock;

    public AccessTokenService(JwtEncoder encoder, JwtKeys keys, SecurityProperties props, Clock clock) {
        this.encoder = encoder;
        this.keys = keys;
        this.props = props;
        this.clock = clock;
    }

    public IssuedAccessToken issue(UUID userId, UUID sessionId, int tokenVersion) {
        Instant now = clock.instant();
        Instant exp = now.plus(props.jwt().accessTokenTtl());
        JwtClaimsSet claims = JwtClaimsSet.builder()
                .issuer(props.jwt().issuer())
                .audience(java.util.List.of(props.jwt().audience()))
                .subject(userId.toString())
                .issuedAt(now)
                .notBefore(now)
                .expiresAt(exp)
                .id(UUID.randomUUID().toString())
                .claim("sid", sessionId.toString())
                .claim("ver", tokenVersion)
                .build();
        JwsHeader header = JwsHeader.with(SignatureAlgorithm.RS256).keyId(keys.signingKey().getKeyID()).build();
        String token = encoder.encode(JwtEncoderParameters.from(header, claims)).getTokenValue();
        return new IssuedAccessToken(token, exp);
    }
}
