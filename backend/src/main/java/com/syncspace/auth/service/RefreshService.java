package com.syncspace.auth.service;

import com.syncspace.activity.AuditService;
import com.syncspace.activity.AuditService.AuditEvent;
import com.syncspace.auth.domain.RefreshToken;
import com.syncspace.auth.repository.RefreshTokenRepository;
import com.syncspace.common.error.ApiException;
import com.syncspace.common.security.RateLimiter;
import com.syncspace.common.security.SecureTokens;
import com.syncspace.user.domain.User;
import com.syncspace.user.domain.UserSession;
import com.syncspace.user.repository.UserRepository;
import com.syncspace.user.repository.UserSessionRepository;
import java.time.Clock;
import java.time.Instant;
import java.util.Map;
import java.util.Optional;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Refresh-token rotation with reuse detection. The presented token row is locked
 * ({@code SELECT … FOR UPDATE}); a token that was already rotated means it was replayed — the
 * whole family and its session are revoked and the event is audited. The revocation commits
 * before the 401 is returned.
 */
@Service
public class RefreshService {

    public static ApiException invalidRefresh() {
        return new ApiException(HttpStatus.UNAUTHORIZED, "INVALID_REFRESH_TOKEN",
                "Your session has expired. Please sign in again.");
    }

    public sealed interface Outcome permits Refreshed, Rejected {}
    public record Refreshed(SessionIssuer.Issued issued, User user) implements Outcome {}
    public record Rejected(String reason) implements Outcome {}

    private final RefreshTokenRepository tokens;
    private final UserSessionRepository sessions;
    private final UserRepository users;
    private final SessionIssuer issuer;
    private final RateLimiter limiter;
    private final AuditService audit;
    private final TransactionTemplate tx;
    private final Clock clock;

    public RefreshService(RefreshTokenRepository tokens, UserSessionRepository sessions, UserRepository users,
            SessionIssuer issuer, RateLimiter limiter, AuditService audit, TransactionTemplate tx, Clock clock) {
        this.tokens = tokens;
        this.sessions = sessions;
        this.users = users;
        this.issuer = issuer;
        this.limiter = limiter;
        this.audit = audit;
        this.tx = tx;
        this.clock = clock;
    }

    public Outcome refresh(String rawToken, RequestContext ctx) {
        if (rawToken == null) return new Rejected("missing");
        byte[] hash = SecureTokens.sha256(rawToken);
        return tx.execute(s -> {
            Instant now = clock.instant();
            Optional<RefreshToken> found = tokens.findByHashForUpdate(hash);
            if (found.isEmpty()) return new Rejected("unknown");
            RefreshToken token = found.get();
            limiter.enforce("refresh-session", token.getSessionId().toString());

            if (token.isRotated()) {
                int revoked = tokens.revokeFamily(token.getFamilyId(), now);
                Optional<UserSession> session = sessions.findById(token.getSessionId());
                session.ifPresent(se -> se.revoke(now, "REFRESH_TOKEN_REUSE"));
                audit.record(new AuditEvent(AuthEvents.REFRESH_REUSE_DETECTED,
                        session.map(UserSession::getUserId).orElse(null), "SESSION", token.getSessionId(),
                        ctx.ipHash(), null,
                        Map.of("familyId", token.getFamilyId().toString(), "tokensRevoked", revoked)));
                return new Rejected("reuse");
            }
            if (token.isRevoked() || token.isExpired(now)) return new Rejected("revoked_or_expired");

            UserSession session = sessions.findById(token.getSessionId()).orElse(null);
            if (session == null || !session.isActive()) return new Rejected("session_revoked");
            User user = users.findById(session.getUserId()).filter(User::isActive).orElse(null);
            if (user == null) return new Rejected("user_inactive");

            return new Refreshed(issuer.rotate(token, session, user, ctx), user);
        });
    }

    /** Ends the session behind the refresh cookie (if any). Idempotent. */
    public void logout(String rawToken, RequestContext ctx) {
        if (rawToken == null) return;
        tx.executeWithoutResult(s -> tokens.findByHash(SecureTokens.sha256(rawToken)).ifPresent(t -> {
            Instant now = clock.instant();
            sessions.findById(t.getSessionId()).ifPresent(se -> {
                if (se.isActive()) {
                    se.revoke(now, "LOGOUT");
                    audit.record(AuditEvent.of(AuthEvents.LOGOUT, se.getUserId(), ctx.ipHash())
                            .on("SESSION", se.getId()));
                }
            });
            tokens.revokeBySession(t.getSessionId(), now);
        }));
    }
}
