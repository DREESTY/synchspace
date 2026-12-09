package com.syncspace.auth.service;

import com.syncspace.activity.AuditService;
import com.syncspace.activity.AuditService.AuditEvent;
import com.syncspace.auth.api.AuthDtos.LoginRequest;
import com.syncspace.common.error.ApiException;
import com.syncspace.common.security.ClientInfo;
import com.syncspace.common.security.PasswordHasher;
import com.syncspace.common.security.RateLimiter;
import com.syncspace.user.domain.User;
import com.syncspace.user.domain.UserStatus;
import com.syncspace.user.repository.UserRepository;
import java.time.Clock;
import java.util.Map;
import java.util.Optional;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Unknown email and wrong password produce the identical 401 INVALID_CREDENTIALS after the same
 * Argon2 work. Account state (unverified, disabled) is revealed only after a correct password.
 * Limits: every attempt per IP, and failed attempts per account (hashed email).
 */
@Service
public class LoginService {

    public static ApiException invalidCredentials() {
        return new ApiException(HttpStatus.UNAUTHORIZED, "INVALID_CREDENTIALS", "Incorrect email or password.");
    }

    private final UserRepository users;
    private final PasswordHasher hasher;
    private final RateLimiter limiter;
    private final ClientInfo clientInfo;
    private final SessionIssuer issuer;
    private final AuditService audit;
    private final TransactionTemplate tx;
    private final Clock clock;

    public LoginService(UserRepository users, PasswordHasher hasher, RateLimiter limiter, ClientInfo clientInfo,
            SessionIssuer issuer, AuditService audit, TransactionTemplate tx, Clock clock) {
        this.users = users;
        this.hasher = hasher;
        this.limiter = limiter;
        this.clientInfo = clientInfo;
        this.issuer = issuer;
        this.audit = audit;
        this.tx = tx;
        this.clock = clock;
    }

    public record Result(SessionIssuer.Issued issued, User user) {}

    public Result login(LoginRequest req, RequestContext ctx) {
        String email = Emails.normalize(req.email());
        String accountKey = clientInfo.emailHash(email);
        limiter.enforce("login-ip", ctx.ipHash());
        limiter.requireUnderLimit("login-account-failures", accountKey);

        Optional<User> found = users.findActiveByEmail(email);
        boolean passwordOk;
        if (found.isEmpty()) {
            hasher.verifyAgainstDummy(req.password());
            passwordOk = false;
        } else {
            passwordOk = hasher.matches(req.password(), found.get().getPasswordHash());
        }
        if (!passwordOk) {
            limiter.hit("login-account-failures", accountKey);
            audit.recordIndependently(new AuditEvent(AuthEvents.LOGIN_FAILED, found.map(User::getId).orElse(null),
                    found.isPresent() ? "USER" : null, found.map(User::getId).orElse(null), ctx.ipHash(), null,
                    Map.of("emailHash", accountKey, "reason", found.isPresent() ? "bad_password" : "unknown_email")));
            throw invalidCredentials();
        }

        User user = found.get();
        if (user.getStatus() == UserStatus.PENDING_VERIFICATION) {
            audit.recordIndependently(AuditEvent.of(AuthEvents.LOGIN_UNVERIFIED, user.getId(), ctx.ipHash()));
            throw new ApiException(HttpStatus.FORBIDDEN, "EMAIL_NOT_VERIFIED",
                    "Please verify your email address before signing in.");
        }
        if (!user.isActive()) {
            audit.recordIndependently(AuditEvent.of(AuthEvents.LOGIN_FAILED, user.getId(), ctx.ipHash())
                    .with(Map.of("reason", "account_" + user.getStatus().name().toLowerCase())));
            throw new ApiException(HttpStatus.FORBIDDEN, "ACCOUNT_DISABLED", "This account is disabled.");
        }

        return tx.execute(s -> {
            User fresh = users.findById(user.getId()).orElseThrow(LoginService::invalidCredentials);
            fresh.recordActivity(clock.instant());
            SessionIssuer.Issued issued = issuer.start(fresh, req.rememberMe(), ctx);
            audit.record(AuditEvent.of(AuthEvents.LOGIN_SUCCEEDED, fresh.getId(), ctx.ipHash())
                    .with(Map.of("sessionId", issued.sessionId().toString(), "rememberMe", req.rememberMe())));
            return new Result(issued, fresh);
        });
    }
}
