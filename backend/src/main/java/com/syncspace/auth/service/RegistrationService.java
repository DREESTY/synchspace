package com.syncspace.auth.service;

import com.syncspace.activity.AuditService;
import com.syncspace.activity.AuditService.AuditEvent;
import com.syncspace.auth.api.AuthDtos.RegisterRequest;
import com.syncspace.common.error.ApiException;
import com.syncspace.common.security.ClientInfo;
import com.syncspace.common.security.PasswordHasher;
import com.syncspace.common.security.PasswordPolicy;
import com.syncspace.common.security.RateLimiter;
import com.syncspace.user.domain.User;
import com.syncspace.user.domain.UserProfile;
import com.syncspace.user.repository.UserProfileRepository;
import com.syncspace.user.repository.UserRepository;
import java.time.Clock;
import java.time.Instant;
import java.util.Map;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Registration never reveals whether an email is registered: a new and an already-registered
 * email get the identical 202 and comparable work (an Argon2 hash either way). For an existing
 * email no account is created and NO email is sent; the attempt is audit-logged (hashed email)
 * and counted against the per-IP limit.
 *
 * <p>Username availability is inherently public (it is a handle), so a taken username returns 409 —
 * checked before the email so the response never depends on whether the email exists.
 */
@Service
public class RegistrationService {

    private final UserRepository users;
    private final UserProfileRepository profiles;
    private final PasswordHasher hasher;
    private final PasswordPolicy policy;
    private final RateLimiter limiter;
    private final ClientInfo clientInfo;
    private final AuthMailer mailer;
    private final AuditService audit;
    private final TransactionTemplate tx;
    private final Clock clock;

    public RegistrationService(UserRepository users, UserProfileRepository profiles, PasswordHasher hasher,
            PasswordPolicy policy, RateLimiter limiter, ClientInfo clientInfo, AuthMailer mailer, AuditService audit,
            TransactionTemplate tx, Clock clock) {
        this.users = users;
        this.profiles = profiles;
        this.hasher = hasher;
        this.policy = policy;
        this.limiter = limiter;
        this.clientInfo = clientInfo;
        this.mailer = mailer;
        this.audit = audit;
        this.tx = tx;
        this.clock = clock;
    }

    public void register(RegisterRequest req, RequestContext ctx) {
        limiter.enforce("register-ip", ctx.ipHash());
        String email = Emails.normalize(req.email());
        String username = req.username().trim();
        String fullName = req.fullName().trim();

        if (users.existsByUsername(username)) {
            throw new ApiException(HttpStatus.CONFLICT, "USERNAME_TAKEN", "That username is already taken.",
                    Map.of("errors", java.util.List.of(Map.of("field", "username", "message", "USERNAME_TAKEN"))));
        }
        policy.enforce(req.password(), email, username);
        String hash = hasher.hash(req.password()); // always hashed: equal cost for new and existing emails

        try {
            tx.executeWithoutResult(s -> {
                if (users.existsActiveByEmail(email)) {
                    recordDuplicate(email, ctx);
                    return;
                }
                Instant now = clock.instant();
                User user = users.saveAndFlush(User.register(email, username, hash, now));
                profiles.save(UserProfile.create(user.getId(), fullName, now));
                mailer.sendVerification(user.getId(), email, fullName);
                audit.record(AuditEvent.of(AuthEvents.REGISTERED, user.getId(), ctx.ipHash()));
            });
        } catch (DataIntegrityViolationException race) {
            // Concurrent registration: decide by what actually collided.
            if (users.existsActiveByEmail(email)) {
                tx.executeWithoutResult(s -> recordDuplicate(email, ctx));
                return;
            }
            throw new ApiException(HttpStatus.CONFLICT, "USERNAME_TAKEN", "That username is already taken.");
        }
    }

    private void recordDuplicate(String email, RequestContext ctx) {
        audit.record(new AuditEvent(AuthEvents.REGISTER_DUPLICATE_EMAIL, null, null, null, ctx.ipHash(), null,
                Map.of("emailHash", clientInfo.emailHash(email))));
    }
}
