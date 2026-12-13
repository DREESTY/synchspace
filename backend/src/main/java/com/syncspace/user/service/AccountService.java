package com.syncspace.user.service;

import com.syncspace.activity.AuditService;
import com.syncspace.activity.AuditService.AuditEvent;
import com.syncspace.auth.repository.RefreshTokenRepository;
import com.syncspace.auth.service.AuthEvents;
import com.syncspace.auth.service.AuthMailer;
import com.syncspace.auth.service.Emails;
import com.syncspace.auth.service.RequestContext;
import com.syncspace.common.error.ApiException;
import com.syncspace.common.revocation.RevocationPublisher;
import com.syncspace.common.security.AccessTokenService;
import com.syncspace.common.security.AuthenticatedUser;
import com.syncspace.common.security.ClientInfo;
import com.syncspace.common.security.PasswordHasher;
import com.syncspace.common.security.PasswordPolicy;
import com.syncspace.common.security.RateLimiter;
import com.syncspace.user.api.MeDtos.ChangePasswordResponse;
import com.syncspace.user.api.MeDtos.MeResponse;
import com.syncspace.user.api.MeDtos.SessionView;
import com.syncspace.user.api.MeDtos.UpdateMeRequest;
import com.syncspace.user.domain.User;
import com.syncspace.user.domain.UserProfile;
import com.syncspace.user.domain.UserSession;
import com.syncspace.user.repository.UserProfileRepository;
import com.syncspace.user.repository.UserRepository;
import com.syncspace.user.repository.UserSessionRepository;
import jakarta.persistence.EntityManager;
import jakarta.persistence.LockModeType;
import java.time.Clock;
import java.time.DateTimeException;
import java.time.Instant;
import java.time.ZoneId;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class AccountService {

    private final UserRepository users;
    private final UserProfileRepository profiles;
    private final UserSessionRepository sessions;
    private final RefreshTokenRepository refreshTokens;
    private final PasswordHasher hasher;
    private final PasswordPolicy policy;
    private final RateLimiter limiter;
    private final ClientInfo clientInfo;
    private final AccessTokenService accessTokens;
    private final AuthMailer mailer;
    private final AuditService audit;
    private final EntityManager em;
    private final Clock clock;
    private final RevocationPublisher revocations;

    public AccountService(UserRepository users, UserProfileRepository profiles, UserSessionRepository sessions,
            RefreshTokenRepository refreshTokens, PasswordHasher hasher, PasswordPolicy policy, RateLimiter limiter,
            ClientInfo clientInfo, AccessTokenService accessTokens, AuthMailer mailer, AuditService audit,
            EntityManager em, Clock clock, RevocationPublisher revocations) {
        this.users = users;
        this.profiles = profiles;
        this.sessions = sessions;
        this.refreshTokens = refreshTokens;
        this.hasher = hasher;
        this.policy = policy;
        this.limiter = limiter;
        this.clientInfo = clientInfo;
        this.accessTokens = accessTokens;
        this.mailer = mailer;
        this.audit = audit;
        this.em = em;
        this.clock = clock;
        this.revocations = revocations;
    }

    @Transactional(readOnly = true)
    public MeResponse me(AuthenticatedUser principal) {
        return view(user(principal), profile(principal));
    }

    @Transactional
    public MeResponse update(AuthenticatedUser principal, UpdateMeRequest req) {
        // Row lock: concurrent PATCHes serialise here, so the version check below can't race.
        User user = em.find(User.class, principal.userId(), LockModeType.PESSIMISTIC_WRITE);
        if (user == null) throw new ApiException(HttpStatus.UNAUTHORIZED, "UNAUTHENTICATED", "Please sign in.");
        if (user.getVersion() != req.version()) {
            throw new ApiException(HttpStatus.CONFLICT, "VERSION_CONFLICT",
                    "Your profile was changed elsewhere. Reload and try again.");
        }
        UserProfile profile = profile(principal);
        if (req.timezone() != null) {
            try {
                ZoneId.of(req.timezone());
            } catch (DateTimeException e) {
                throw fieldError(HttpStatus.BAD_REQUEST, "VALIDATION_FAILED", "timezone", "Unknown time zone");
            }
        }
        if (req.username() != null && !req.username().equalsIgnoreCase(user.getUsername())) {
            if (users.existsByUsername(req.username())) {
                throw fieldError(HttpStatus.CONFLICT, "USERNAME_TAKEN", "username", "USERNAME_TAKEN");
            }
            user.changeUsername(req.username());
        } else if (req.username() != null) {
            user.changeUsername(req.username()); // case-only change
        }
        profile.update(req.fullName() == null ? null : req.fullName().trim(), req.timezone(), req.theme());
        user.markModified(clock.instant()); // profile edits advance users.version too (exactly once)
        em.flush();
        return view(user, profile);
    }

    /**
     * Changes the password, bumps token_version and revokes every other session. The caller's session
     * survives with a freshly issued access token.
     */
    @Transactional
    public ChangePasswordResponse changePassword(AuthenticatedUser principal, String current, String next,
            RequestContext ctx) {
        limiter.enforce("change-password-user", principal.userId().toString());
        User user = user(principal);
        if (!hasher.matches(current, user.getPasswordHash())) {
            throw fieldError(HttpStatus.BAD_REQUEST, "INVALID_CURRENT_PASSWORD", "currentPassword",
                    "INVALID_CURRENT_PASSWORD");
        }
        policy.enforce(next, user.getEmail(), user.getUsername());
        if (hasher.matches(next, user.getPasswordHash())) {
            throw fieldError(HttpStatus.UNPROCESSABLE_ENTITY, "WEAK_PASSWORD", "newPassword", "PASSWORD_UNCHANGED");
        }
        user.changePassword(hasher.hash(next));
        revocations.user(user.getId());
        int revoked = revokeOthers(principal, "PASSWORD_CHANGED");
        mailer.sendNotice(AuthEvents.EMAIL_PASSWORD_CHANGED, user.getId(), user.getEmail(), displayName(principal));
        audit.record(AuditEvent.of(AuthEvents.PASSWORD_CHANGED, user.getId(), ctx.ipHash())
                .with(Map.of("sessionsRevoked", revoked)));
        em.flush();
        var token = accessTokens.issue(user.getId(), principal.sessionId(), user.getTokenVersion());
        return new ChangePasswordResponse(token.token(), token.expiresAt(), revoked);
    }

    /**
     * Sends a confirmation link to the new address. The response never reveals whether the new
     * address belongs to someone else: in that case nothing is sent and the attempt is audited.
     */
    @Transactional
    public void requestEmailChange(AuthenticatedUser principal, String newEmail, String password, RequestContext ctx) {
        limiter.enforce("change-email-user", principal.userId().toString());
        User user = user(principal);
        if (!hasher.matches(password, user.getPasswordHash())) {
            throw fieldError(HttpStatus.BAD_REQUEST, "INVALID_CURRENT_PASSWORD", "password",
                    "INVALID_CURRENT_PASSWORD");
        }
        String normalized = Emails.normalize(newEmail);
        if (normalized.equals(Emails.normalize(user.getEmail()))) {
            throw fieldError(HttpStatus.BAD_REQUEST, "SAME_EMAIL", "newEmail", "SAME_EMAIL");
        }
        boolean taken = users.existsActiveByEmail(normalized);
        if (!taken) {
            mailer.sendNewEmailVerification(user.getId(), normalized, displayName(principal));
        }
        audit.record(AuditEvent.of(AuthEvents.EMAIL_CHANGE_REQUESTED, user.getId(), ctx.ipHash())
                .with(Map.of("newEmailHash", clientInfo.emailHash(normalized), "addressInUse", taken)));
    }

    @Transactional(readOnly = true)
    public List<SessionView> sessions(AuthenticatedUser principal) {
        return sessions.findActiveByUserId(principal.userId()).stream()
                .map(s -> new SessionView(s.getId(), s.getUserAgent(), s.isRememberMe(), s.getCreatedAt(),
                        s.getLastSeenAt(), s.getId().equals(principal.sessionId())))
                .toList();
    }

    /** Revokes one of the caller's own sessions; someone else's or an unknown id → 404. */
    @Transactional
    public void revokeSession(AuthenticatedUser principal, UUID sessionId, RequestContext ctx) {
        UserSession s = sessions.findById(sessionId)
                .filter(x -> x.getUserId().equals(principal.userId()) && x.isActive())
                .orElseThrow(() -> new ApiException(HttpStatus.NOT_FOUND, "NOT_FOUND", "Session not found."));
        Instant now = clock.instant();
        s.revoke(now, "USER_REVOKED");
        revocations.session(s.getUserId(), s.getId());
        refreshTokens.revokeBySession(s.getId(), now); refreshTokens.clearSealedInSession(s.getId());
        audit.record(AuditEvent.of(AuthEvents.SESSION_REVOKED, principal.userId(), ctx.ipHash())
                .on("SESSION", s.getId()));
    }

    @Transactional
    public int revokeOtherSessions(AuthenticatedUser principal, RequestContext ctx) {
        int n = revokeOthers(principal, "USER_REVOKED_OTHERS");
        audit.record(AuditEvent.of(AuthEvents.SESSION_REVOKED, principal.userId(), ctx.ipHash())
                .with(Map.of("others", true, "count", n)));
        return n;
    }

    private int revokeOthers(AuthenticatedUser principal, String reason) {
        Instant now = clock.instant();
        int n = 0;
        for (UserSession s : sessions.findActiveByUserId(principal.userId())) {
            if (s.getId().equals(principal.sessionId())) continue;
            s.revoke(now, reason);
            revocations.session(s.getUserId(), s.getId());
            refreshTokens.revokeBySession(s.getId(), now); refreshTokens.clearSealedInSession(s.getId());
            n++;
        }
        return n;
    }

    private User user(AuthenticatedUser principal) {
        return users.findById(principal.userId())
                .orElseThrow(() -> new ApiException(HttpStatus.UNAUTHORIZED, "UNAUTHENTICATED", "Please sign in."));
    }

    private UserProfile profile(AuthenticatedUser principal) {
        return profiles.findById(principal.userId()).orElseThrow();
    }

    private String displayName(AuthenticatedUser principal) {
        return profiles.findById(principal.userId()).map(UserProfile::getFullName).orElse("there");
    }

    private static MeResponse view(User u, UserProfile p) {
        return new MeResponse(u.getId(), u.getEmail(), u.getUsername(), p.getFullName(), p.getTimezone(),
                p.getTheme(), u.getEmailVerifiedAt() != null, u.getCreatedAt(), u.getVersion());
    }

    private static ApiException fieldError(HttpStatus status, String code, String field, String message) {
        String detail = switch (code) {
            case "INVALID_CURRENT_PASSWORD" -> "Your current password is incorrect.";
            case "USERNAME_TAKEN" -> "That username is already taken.";
            case "SAME_EMAIL" -> "That's already your email address.";
            case "WEAK_PASSWORD" -> "Choose a password different from your current one.";
            default -> "Some fields are invalid.";
        };
        return new ApiException(status, code, detail, Map.of("errors", List.of(Map.of("field", field, "message", message))));
    }
}
