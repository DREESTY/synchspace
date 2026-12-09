package com.syncspace.auth.service;

import com.syncspace.auth.domain.RefreshToken;
import com.syncspace.auth.repository.RefreshTokenRepository;
import com.syncspace.common.id.Ids;
import com.syncspace.common.security.AccessTokenService;
import com.syncspace.common.security.AccessTokenService.IssuedAccessToken;
import com.syncspace.common.security.SecureTokens;
import com.syncspace.common.security.SecurityProperties;
import com.syncspace.user.domain.User;
import com.syncspace.user.domain.UserSession;
import com.syncspace.user.repository.UserSessionRepository;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.UUID;
import org.springframework.stereotype.Component;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

/** Creates sessions and refresh-token families; issues access tokens. */
@Component
public class SessionIssuer {

    public record Issued(IssuedAccessToken access, String refreshToken, boolean rememberMe, UUID sessionId) {}

    private final UserSessionRepository sessions;
    private final RefreshTokenRepository refreshTokens;
    private final AccessTokenService accessTokens;
    private final SecurityProperties props;
    private final Clock clock;

    public SessionIssuer(UserSessionRepository sessions, RefreshTokenRepository refreshTokens,
            AccessTokenService accessTokens, SecurityProperties props, Clock clock) {
        this.sessions = sessions;
        this.refreshTokens = refreshTokens;
        this.accessTokens = accessTokens;
        this.props = props;
        this.clock = clock;
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public Issued start(User user, boolean rememberMe, RequestContext ctx) {
        Instant now = clock.instant();
        UserSession session = sessions.save(UserSession.start(user.getId(), ctx.userAgent(), ctx.ipHash(), rememberMe, now));
        String raw = SecureTokens.newToken();
        refreshTokens.save(RefreshToken.issue(session.getId(), Ids.newId(), SecureTokens.sha256(raw),
                now.plus(ttl(rememberMe)), now));
        return new Issued(accessTokens.issue(user.getId(), session.getId(), user.getTokenVersion()), raw, rememberMe,
                session.getId());
    }

    /** Rotates {@code current} (already locked by the caller) to a successor in the same family. */
    @Transactional(propagation = Propagation.MANDATORY)
    public Issued rotate(RefreshToken current, UserSession session, User user, RequestContext ctx) {
        Instant now = clock.instant();
        String raw = SecureTokens.newToken();
        RefreshToken next = refreshTokens.save(RefreshToken.issue(session.getId(), current.getFamilyId(),
                SecureTokens.sha256(raw), now.plus(ttl(session.isRememberMe())), now));
        current.markRotated(next.getId(), now);
        session.touch(now, ctx.ipHash());
        return new Issued(accessTokens.issue(user.getId(), session.getId(), user.getTokenVersion()), raw,
                session.isRememberMe(), session.getId());
    }

    /** Sliding lifetime: 30 days with "remember me", otherwise 1 day. */
    public Duration ttl(boolean rememberMe) {
        return rememberMe ? props.session().rememberMeTtl() : props.session().defaultTtl();
    }
}
