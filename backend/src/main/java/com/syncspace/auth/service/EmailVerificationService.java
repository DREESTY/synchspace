package com.syncspace.auth.service;

import com.syncspace.activity.AuditService;
import com.syncspace.activity.AuditService.AuditEvent;
import com.syncspace.auth.domain.EmailVerificationToken;
import com.syncspace.auth.repository.EmailVerificationTokenRepository;
import com.syncspace.common.error.ApiException;
import com.syncspace.common.security.ClientInfo;
import com.syncspace.common.security.RateLimiter;
import com.syncspace.common.security.SecureTokens;
import com.syncspace.user.domain.User;
import com.syncspace.user.domain.UserStatus;
import com.syncspace.user.repository.UserRepository;
import java.time.Clock;
import java.time.Instant;
import java.util.Map;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class EmailVerificationService {

    public static ApiException invalidToken() {
        return new ApiException(HttpStatus.BAD_REQUEST, "INVALID_TOKEN",
                "This link is invalid or has expired. Please request a new one.");
    }

    private final EmailVerificationTokenRepository tokens;
    private final UserRepository users;
    private final UserSummaries summaries;
    private final AuthMailer mailer;
    private final RateLimiter limiter;
    private final ClientInfo clientInfo;
    private final AuditService audit;
    private final Clock clock;

    public EmailVerificationService(EmailVerificationTokenRepository tokens, UserRepository users,
            UserSummaries summaries, AuthMailer mailer, RateLimiter limiter, ClientInfo clientInfo,
            AuditService audit, Clock clock) {
        this.tokens = tokens;
        this.users = users;
        this.summaries = summaries;
        this.mailer = mailer;
        this.limiter = limiter;
        this.clientInfo = clientInfo;
        this.audit = audit;
        this.clock = clock;
    }

    /** Consumes a verification token. Returns true when it confirmed an email change. */
    @Transactional
    public boolean verify(String rawToken, RequestContext ctx) {
        limiter.enforce("verify-email-ip", ctx.ipHash());
        Instant now = clock.instant();
        EmailVerificationToken token = tokens.findByHashForUpdate(SecureTokens.sha256(rawToken))
                .filter(t -> t.isUsable(now))
                .orElseThrow(EmailVerificationService::invalidToken);
        User user = users.findById(token.getUserId()).filter(u -> u.getDeletedAt() == null)
                .orElseThrow(EmailVerificationService::invalidToken);
        token.markUsed(now);

        if (token.getNewEmail() == null) {
            user.markEmailVerified(now);
            audit.record(AuditEvent.of(AuthEvents.EMAIL_VERIFIED, user.getId(), ctx.ipHash()));
            return false;
        }
        String newEmail = Emails.normalize(token.getNewEmail());
        if (users.findActiveByEmail(newEmail).filter(u -> !u.getId().equals(user.getId())).isPresent()) {
            throw new ApiException(HttpStatus.CONFLICT, "EMAIL_UNAVAILABLE",
                    "That email address can no longer be used. Please choose another.");
        }
        String oldEmail = user.getEmail();
        user.changeEmail(newEmail, now);
        mailer.sendNotice(AuthEvents.EMAIL_EMAIL_CHANGED, user.getId(), oldEmail, summaries.displayName(user));
        audit.record(AuditEvent.of(AuthEvents.EMAIL_CHANGED, user.getId(), ctx.ipHash())
                .with(Map.of("oldEmailHash", clientInfo.emailHash(oldEmail),
                        "newEmailHash", clientInfo.emailHash(newEmail))));
        return true;
    }

    /** Always succeeds from the caller's view; only pending accounts actually get an email. */
    @Transactional
    public void resend(String email, RequestContext ctx) {
        String normalized = Emails.normalize(email);
        limiter.enforce("resend-verification-ip", ctx.ipHash());
        limiter.enforce("resend-verification-account", clientInfo.emailHash(normalized));
        users.findActiveByEmail(normalized)
                .filter(u -> u.getStatus() == UserStatus.PENDING_VERIFICATION)
                .ifPresent(u -> {
                    mailer.sendVerification(u.getId(), u.getEmail(), summaries.displayName(u));
                    audit.record(AuditEvent.of(AuthEvents.VERIFICATION_RESENT, u.getId(), ctx.ipHash()));
                });
    }
}
