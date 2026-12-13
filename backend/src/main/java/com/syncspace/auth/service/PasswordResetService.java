package com.syncspace.auth.service;

import com.syncspace.activity.AuditService;
import com.syncspace.activity.AuditService.AuditEvent;
import com.syncspace.auth.domain.PasswordResetToken;
import com.syncspace.auth.repository.PasswordResetTokenRepository;
import com.syncspace.auth.repository.RefreshTokenRepository;
import com.syncspace.common.revocation.RevocationPublisher;
import com.syncspace.common.security.ClientInfo;
import com.syncspace.common.security.PasswordHasher;
import com.syncspace.common.security.PasswordPolicy;
import com.syncspace.common.security.RateLimiter;
import com.syncspace.common.security.SecureTokens;
import com.syncspace.user.domain.User;
import com.syncspace.user.domain.UserSession;
import com.syncspace.user.domain.UserStatus;
import com.syncspace.user.repository.UserRepository;
import com.syncspace.user.repository.UserSessionRepository;
import java.time.Clock;
import java.time.Instant;
import java.util.Map;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class PasswordResetService {

    private final UserRepository users;
    private final PasswordResetTokenRepository resetTokens;
    private final UserSessionRepository sessions;
    private final RefreshTokenRepository refreshTokens;
    private final PasswordHasher hasher;
    private final PasswordPolicy policy;
    private final RateLimiter limiter;
    private final ClientInfo clientInfo;
    private final AuthMailer mailer;
    private final UserSummaries summaries;
    private final AuditService audit;
    private final Clock clock;
    private final RevocationPublisher revocations;

    public PasswordResetService(UserRepository users, PasswordResetTokenRepository resetTokens,
            UserSessionRepository sessions, RefreshTokenRepository refreshTokens, PasswordHasher hasher,
            PasswordPolicy policy, RateLimiter limiter, ClientInfo clientInfo, AuthMailer mailer,
            UserSummaries summaries, AuditService audit, Clock clock,
            RevocationPublisher revocations) {
        this.users = users;
        this.resetTokens = resetTokens;
        this.sessions = sessions;
        this.refreshTokens = refreshTokens;
        this.hasher = hasher;
        this.policy = policy;
        this.limiter = limiter;
        this.clientInfo = clientInfo;
        this.mailer = mailer;
        this.summaries = summaries;
        this.audit = audit;
        this.clock = clock;
        this.revocations = revocations;
    }

    /** Generic from the caller's view. Limits apply per IP and per (hashed) email, existing or not. */
    @Transactional
    public void requestReset(String email, RequestContext ctx) {
        String normalized = Emails.normalize(email);
        limiter.enforce("forgot-password-ip", ctx.ipHash());
        limiter.enforce("forgot-password-account", clientInfo.emailHash(normalized));
        users.findActiveByEmail(normalized)
                .filter(u -> u.getStatus() == UserStatus.ACTIVE || u.getStatus() == UserStatus.PENDING_VERIFICATION)
                .ifPresent(u -> {
                    mailer.sendPasswordReset(u.getId(), u.getEmail(), summaries.displayName(u));
                    audit.record(AuditEvent.of(AuthEvents.PASSWORD_RESET_REQUESTED, u.getId(), ctx.ipHash()));
                });
    }

    /**
     * Sets a new password, bumps token_version (invalidating every access token) and revokes every
     * session and refresh token. A weak password is rejected without consuming the token.
     */
    @Transactional
    public void reset(String rawToken, String newPassword, RequestContext ctx) {
        limiter.enforce("reset-password-ip", ctx.ipHash());
        Instant now = clock.instant();
        PasswordResetToken token = resetTokens.findByHashForUpdate(SecureTokens.sha256(rawToken))
                .filter(t -> t.isUsable(now))
                .orElseThrow(EmailVerificationService::invalidToken);
        User user = users.findById(token.getUserId()).filter(u -> u.getDeletedAt() == null
                        && u.getStatus() != UserStatus.DISABLED)
                .orElseThrow(EmailVerificationService::invalidToken);
        policy.enforce(newPassword, user.getEmail(), user.getUsername());

        token.markUsed(now);
        resetTokens.invalidateOutstanding(user.getId(), now);
        user.changePassword(hasher.hash(newPassword));
        revocations.user(user.getId());
        if (user.getStatus() == UserStatus.PENDING_VERIFICATION) {
            user.markEmailVerified(now); // the reset link proved control of the mailbox
        }
        int revoked = 0;
        for (UserSession s : sessions.findActiveByUserId(user.getId())) {
            s.revoke(now, "PASSWORD_RESET");
            refreshTokens.revokeBySession(s.getId(), now); refreshTokens.clearSealedInSession(s.getId());
            revoked++;
        }
        mailer.sendNotice(AuthEvents.EMAIL_PASSWORD_CHANGED, user.getId(), user.getEmail(), summaries.displayName(user));
        audit.record(AuditEvent.of(AuthEvents.PASSWORD_RESET_COMPLETED, user.getId(), ctx.ipHash())
                .with(Map.of("sessionsRevoked", revoked)));
    }
}
