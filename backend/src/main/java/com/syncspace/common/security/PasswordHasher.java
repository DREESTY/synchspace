package com.syncspace.common.security;

import org.springframework.security.crypto.argon2.Argon2PasswordEncoder;
import org.springframework.stereotype.Component;

/**
 * Argon2id with the OWASP baseline (m=19 MiB, t=2, p=1). {@link #verifyAgainstDummy} burns the
 * same CPU as a real check so unknown-email logins are not distinguishable by timing.
 */
@Component
public class PasswordHasher {

    static final int SALT_BYTES = 16;
    static final int HASH_BYTES = 32;
    static final int PARALLELISM = 1;
    static final int MEMORY_KIB = 19 * 1024;
    static final int ITERATIONS = 2;

    private final Argon2PasswordEncoder encoder =
            new Argon2PasswordEncoder(SALT_BYTES, HASH_BYTES, PARALLELISM, MEMORY_KIB, ITERATIONS);
    private final String dummyHash = encoder.encode("dummy-password-for-timing-equalisation");

    public String hash(String rawPassword) {
        return encoder.encode(rawPassword);
    }

    public boolean matches(String rawPassword, String hash) {
        if (rawPassword == null || hash == null) {
            verifyAgainstDummy(rawPassword);
            return false;
        }
        return encoder.matches(rawPassword, hash);
    }

    public void verifyAgainstDummy(String rawPassword) {
        encoder.matches(rawPassword == null ? "" : rawPassword, dummyHash);
    }
}
