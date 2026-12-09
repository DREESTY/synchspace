package com.syncspace.common.security;

import java.util.List;
import java.util.UUID;
import org.springframework.core.convert.converter.Converter;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.authentication.AbstractAuthenticationToken;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.security.oauth2.server.resource.InvalidBearerTokenException;
import org.springframework.stereotype.Component;

/**
 * Accepts a signature-valid access token only while its session is live: session not revoked and
 * owned by {@code sub}, user ACTIVE, and {@code ver} equal to the user's current token_version.
 * This makes logout, session revocation and password changes take effect immediately.
 */
@Component
public class SessionJwtAuthenticationConverter implements Converter<Jwt, AbstractAuthenticationToken> {

    private static final String LOOKUP = """
            select u.token_version
            from user_sessions s
            join users u on u.id = s.user_id
            where s.id = ? and s.user_id = ? and s.revoked_at is null
              and u.status = 'ACTIVE' and u.deleted_at is null
            """;

    private final JdbcTemplate jdbc;

    public SessionJwtAuthenticationConverter(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Override
    public AbstractAuthenticationToken convert(Jwt jwt) {
        UUID userId;
        UUID sessionId;
        try {
            userId = UUID.fromString(jwt.getSubject());
            sessionId = UUID.fromString(jwt.getClaimAsString("sid"));
        } catch (IllegalArgumentException | NullPointerException e) {
            throw new InvalidBearerTokenException("Malformed token subject");
        }
        int tokenVersion = ((Number) jwt.getClaims().get("ver")).intValue();
        List<Integer> current = jdbc.queryForList(LOOKUP, Integer.class, sessionId, userId);
        if (current.isEmpty() || current.get(0) != tokenVersion) {
            throw new InvalidBearerTokenException("Session is no longer valid");
        }
        return new UserAuthentication(new AuthenticatedUser(userId, sessionId));
    }
}
