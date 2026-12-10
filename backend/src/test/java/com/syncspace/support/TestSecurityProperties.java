package com.syncspace.support;

import com.syncspace.common.security.SecurityProperties;
import java.time.Duration;
import java.util.List;
import java.util.Map;

public final class TestSecurityProperties {

    private TestSecurityProperties() {}

    public static SecurityProperties create() {
        return new SecurityProperties(
                "http://localhost:3000",
                List.of("http://localhost:3000"),
                List.of("127.0.0.1", "::1"),
                "test-ip-secret",
                "test-payload-key",
                new SecurityProperties.Jwt("https://issuer.test", "syncspace", Duration.ofMinutes(15), null, "",
                        true, List.of()),
                new SecurityProperties.Session(Duration.ofDays(30), Duration.ofDays(1), Duration.ofSeconds(30)),
                new SecurityProperties.Cookies(true, "Lax"),
                new SecurityProperties.Tokens(Duration.ofHours(24), Duration.ofMinutes(30)),
                Map.of("test", new SecurityProperties.RateLimit(3, Duration.ofMinutes(1))));
    }
}
