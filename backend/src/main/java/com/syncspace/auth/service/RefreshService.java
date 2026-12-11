package com.syncspace.auth.service;

import com.syncspace.activity.AuditService;
import com.syncspace.activity.AuditService.AuditEvent;
import com.syncspace.auth.domain.RefreshToken;
import com.syncspace.auth.repository.RefreshTokenRepository;
import com.syncspace.common.error.ApiException;
import com.syncspace.common.revocation.RevocationPublisher;
import com.syncspace.common.security.RateLimiter;
import com.syncspace.common.security.SecretBox;
import com.syncspace.common.security.SecureTokens;
import com.syncspace.common.security.SecurityProperties;
import com.syncspace.user.domain.User;
import com.syncspace.user.domain.UserSession;
import com.syncspace.user.repository.UserRepository;
import com.syncspace.user.repository.UserSessionRepository;
import java.security.MessageDigest;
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
 *
 * <p>One exception keeps legitimate clients signed in when a refresh response is lost after the
 * server committed the rotation (request cancelled by a navigation, dropped connection) or when
 * uncoordinated requests race: a <em>retry of the same request</em> receives the same successor.
 * It must present the same token and the same CSRF value as the rotating request, arrive within
 * the retry window, and the successor must be unused. Anything else is reuse, as before. No new
 * token is minted for a retry, so a family never has more than one live token.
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
    private final SecretBox box;
    private final SecurityProperties props;
    private final Clock clock;
    private final RevocationPublisher revocations;

    public RefreshService(RefreshTokenRepository tokens, UserSessionRepository sessions, UserRepository users,
            SessionIssuer issuer, RateLimiter limiter, AuditService audit, TransactionTemplate tx, SecretBox box,
            SecurityProperties props, Clock clock, RevocationPublisher revocations) {
        this.tokens = tokens;
        this.sessions = sessions;
        this.users = users;
        this.issuer = issuer;
        this.limiter = limiter;
        this.audit = audit;
        this.tx = tx;
        this.box = box;
        this.props = props;
        this.clock = clock;
        this.revocations = revocations;
    }

    /**
     * @param csrfValue the request's CSRF cookie value (already verified equal to its header by
     *                  {@code CsrfProtectionFilter}); binds a retry to the browser that rotated.
     */
    public Outcome refresh(String rawToken, String csrfValue, RequestContext ctx) {
        if (rawToken == null) return new Rejected("missing");
        byte[] hash = SecureTokens.sha256(rawToken);
        byte[] csrfHash = csrfValue == null || csrfValue.isBlank() ? null : SecureTokens.sha256(csrfValue);
        return tx.execute(s -> {
            Instant now = clock.instant();
            Optional<RefreshToken> found = tokens.findByHashForUpdate(hash);
            if (found.isEmpty()) return new Rejected("unknown");
            RefreshToken token = found.get();
            limiter.enforce("refresh-session", token.getSessionId().toString());

            if (token.isRotated()) {
                Optional<Refreshed> retried = retry(token, csrfHash, now, ctx);
                if (retried.isPresent()) return retried.get();
                token.clearSealedSuccessor();
                tokens.clearSealedInFamily(token.getFamilyId());
                int revoked = tokens.revokeFamily(token.getFamilyId(), now);
                Optional<UserSession> session = sessions.findById(token.getSessionId());
                session.ifPresent(se -> {
                    se.revoke(now, "REFRESH_TOKEN_REUSE");
                    revocations.session(se.getUserId(), se.getId());
                });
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

            return new Refreshed(issuer.rotate(token, session, user, ctx, csrfHash), user);
        });
    }

    /**
     * A retry of the request that rotated {@code token}: same CSRF value, inside the window, and
     * the successor still unused and valid. Returns the same successor; otherwise empty (reuse).
     */
    private Optional<Refreshed> retry(RefreshToken token, byte[] csrfHash, Instant now, RequestContext ctx) {
        if (token.getSuccessorSealed() == null || token.getRotationCsrfHash() == null || csrfHash == null) {
            return Optional.empty();
        }
        if (!MessageDigest.isEqual(token.getRotationCsrfHash(), csrfHash)) return Optional.empty();
        if (!now.isBefore(token.getRotatedAt().plus(props.session().refreshRetryWindow()))) return Optional.empty();
        if (token.isRevoked()) return Optional.empty();

        RefreshToken successor = tokens.findByIdForUpdate(token.getReplacedById()).orElse(null);
        if (successor == null || successor.isRotated() || successor.isRevoked() || successor.isExpired(now)) {
            return Optional.empty();
        }
        UserSession session = sessions.findById(token.getSessionId()).orElse(null);
        if (session == null || !session.isActive()) return Optional.empty();
        User user = users.findById(session.getUserId()).filter(User::isActive).orElse(null);
        if (user == null) return Optional.empty();

        String raw;
        try {
            raw = box.open(token.getSuccessorSealed());
        } catch (IllegalStateException tampered) {
            return Optional.empty();
        }
        if (!MessageDigest.isEqual(SecureTokens.sha256(raw), successor.getTokenHash())) return Optional.empty();

        audit.record(new AuditEvent(AuthEvents.REFRESH_RETRIED, user.getId(), "SESSION", session.getId(),
                ctx.ipHash(), null, Map.of("familyId", token.getFamilyId().toString())));
        return Optional.of(new Refreshed(issuer.redeliver(raw, session, user, ctx), user));
    }

    /** Clears sealed successors whose retry window has ended (they are never needed again). */
    public int clearExpiredRetryState() {
        Instant cutoff = clock.instant().minus(props.session().refreshRetryWindow());
        Integer n = tx.execute(s -> tokens.clearSealedRotatedBefore(cutoff));
        return n == null ? 0 : n;
    }

    /** Ends the session behind the refresh cookie (if any). Idempotent. */
    public void logout(String rawToken, RequestContext ctx) {
        if (rawToken == null) return;
        tx.executeWithoutResult(s -> tokens.findByHash(SecureTokens.sha256(rawToken)).ifPresent(t -> {
            Instant now = clock.instant();
            sessions.findById(t.getSessionId()).ifPresent(se -> {
                if (se.isActive()) {
                    se.revoke(now, "LOGOUT");
                    revocations.session(se.getUserId(), se.getId());
                    audit.record(AuditEvent.of(AuthEvents.LOGOUT, se.getUserId(), ctx.ipHash())
                            .on("SESSION", se.getId()));
                }
            });
            tokens.revokeBySession(t.getSessionId(), now); tokens.clearSealedInSession(t.getSessionId());
        }));
    }
}
