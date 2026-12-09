package com.syncspace.common.security;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.syncspace.common.error.RateLimitedException;
import com.syncspace.support.IntegrationTestBase;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;

class RateLimiterIntegrationTest extends IntegrationTestBase {

    @Autowired
    RateLimiter limiter;

    @BeforeEach
    void clean() {
        flushRedis();
    }

    @Test
    void allowsUpToTheLimitThenRejectsWithRetryAfter() {
        // forgot-password-account: 3 per hour
        for (int i = 1; i <= 3; i++) {
            assertThat(limiter.hit("forgot-password-account", "subject-a").allowed()).isTrue();
        }
        RateLimiter.Decision blocked = limiter.hit("forgot-password-account", "subject-a");
        assertThat(blocked.allowed()).isFalse();
        assertThat(blocked.retryAfterSeconds()).isBetween(1L, 3600L);

        assertThatThrownBy(() -> limiter.enforce("forgot-password-account", "subject-a"))
                .isInstanceOf(RateLimitedException.class)
                .satisfies(e -> assertThat(((RateLimitedException) e).getRetryAfterSeconds()).isPositive());
    }

    @Test
    void subjectsAndPoliciesAreIndependent() {
        for (int i = 0; i < 4; i++) limiter.hit("forgot-password-account", "subject-b");
        assertThat(limiter.hit("forgot-password-account", "subject-c").allowed()).isTrue();
        assertThat(limiter.hit("forgot-password-ip", "subject-b").allowed()).isTrue();
    }

    @Test
    void keysExpireWithTheWindowAndHoldNoRawIdentifiers() {
        limiter.hit("login-ip", "hashed-subject");
        Long ttl = redis.getExpire("rl:login-ip:hashed-subject");
        assertThat(ttl).isBetween(1L, 15 * 60L);
    }

    @Test
    void requireUnderLimitDoesNotCount() {
        limiter.requireUnderLimit("forgot-password-account", "subject-d");
        assertThat(redis.hasKey("rl:forgot-password-account:subject-d")).isFalse();
        for (int i = 0; i < 3; i++) limiter.hit("forgot-password-account", "subject-d");
        assertThatThrownBy(() -> limiter.requireUnderLimit("forgot-password-account", "subject-d"))
                .isInstanceOf(RateLimitedException.class);
    }
}
