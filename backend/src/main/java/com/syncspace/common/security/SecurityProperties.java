package com.syncspace.common.security;

import java.time.Duration;
import java.util.List;
import java.util.Map;
import org.springframework.boot.context.properties.ConfigurationProperties;

/**
 * All security-relevant settings under {@code syncspace.security}. Development defaults live in
 * application.yml; {@link ProductionSecretsGuard} refuses to start the {@code prod} profile while
 * any development secret is still in use.
 */
@ConfigurationProperties("syncspace.security")
public record SecurityProperties(
        String appBaseUrl,
        List<String> allowedOrigins,
        List<String> trustedProxies,
        String ipHashSecret,
        String payloadKey,
        Jwt jwt,
        Session session,
        Cookies cookies,
        Tokens tokens,
        Map<String, RateLimit> rateLimits) {

    public record Jwt(
            String issuer,
            String audience,
            Duration accessTokenTtl,
            String privateKeyPem,
            String keyFile,
            boolean generateDevKey,
            List<String> previousPublicKeysPem) {}

    /**
     * {@code refreshRetryWindow}: how long after a rotation a retry of the same refresh request
     * (same token and CSRF value, successor unused) receives the same successor instead of being
     * treated as token reuse. Zero disables retries.
     */
    public record Session(Duration rememberMeTtl, Duration defaultTtl, Duration refreshRetryWindow) {
        public Session {
            if (refreshRetryWindow == null) refreshRetryWindow = Duration.ZERO;
            if (refreshRetryWindow.isNegative() || refreshRetryWindow.compareTo(Duration.ofMinutes(2)) > 0)
                throw new IllegalArgumentException("refresh-retry-window must be between 0 and 2 minutes");
        }
    }

    public record Cookies(boolean secure, String sameSite) {}

    public record Tokens(Duration emailVerificationTtl, Duration passwordResetTtl) {}

    public record RateLimit(int limit, Duration window) {}

    public RateLimit rateLimit(String name) {
        RateLimit rl = rateLimits == null ? null : rateLimits.get(name);
        if (rl == null) throw new IllegalStateException("No rate limit configured for '" + name + "'");
        return rl;
    }
}
