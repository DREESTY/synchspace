package com.syncspace.common.security;

import com.syncspace.common.error.RateLimitedException;
import java.util.List;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.DefaultRedisScript;
import org.springframework.stereotype.Component;

/**
 * Fixed-window counters in Redis (atomic INCR + PEXPIRE via Lua), shared by every backend
 * instance. Subjects are already hashed (see {@link ClientInfo}); keys never hold raw IPs/emails.
 */
@Component
public class RateLimiter {

    public record Decision(boolean allowed, long count, long retryAfterSeconds) {}

    private static final DefaultRedisScript<List> SCRIPT = new DefaultRedisScript<>("""
            local c = redis.call('INCR', KEYS[1])
            if c == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
            local ttl = redis.call('PTTL', KEYS[1])
            if ttl < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[1]); ttl = tonumber(ARGV[1]) end
            return {c, ttl}
            """, List.class);

    private final StringRedisTemplate redis;
    private final SecurityProperties props;

    public RateLimiter(StringRedisTemplate redis, SecurityProperties props) {
        this.redis = redis;
        this.props = props;
    }

    /** Counts one hit against {@code policy} for {@code subject}. */
    public Decision hit(String policy, String subject) {
        SecurityProperties.RateLimit rl = props.rateLimit(policy);
        @SuppressWarnings("unchecked")
        List<Long> r = redis.execute(SCRIPT, List.of("rl:" + policy + ":" + subject),
                Long.toString(rl.window().toMillis()));
        long count = r.get(0);
        long ttlMs = r.get(1);
        boolean allowed = count <= rl.limit();
        return new Decision(allowed, count, allowed ? 0 : Math.max(1, (ttlMs + 999) / 1000));
    }

    /** Counts a hit and throws 429 (with Retry-After) once the policy's limit is exceeded. */
    public void enforce(String policy, String subject) {
        Decision d = hit(policy, subject);
        if (!d.allowed()) throw new RateLimitedException(d.retryAfterSeconds());
    }

    /** Checks without counting (e.g. "too many failures already?"). */
    public void requireUnderLimit(String policy, String subject) {
        SecurityProperties.RateLimit rl = props.rateLimit(policy);
        String key = "rl:" + policy + ":" + subject;
        String v = redis.opsForValue().get(key);
        if (v != null && Long.parseLong(v) >= rl.limit()) {
            Long ttl = redis.getExpire(key);
            throw new RateLimitedException(ttl == null || ttl < 1 ? 1 : ttl);
        }
    }
}
