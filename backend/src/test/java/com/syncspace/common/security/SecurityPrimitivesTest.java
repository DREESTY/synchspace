package com.syncspace.common.security;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.syncspace.support.TestSecurityProperties;
import org.junit.jupiter.api.Test;
import org.springframework.mock.web.MockHttpServletRequest;

class SecurityPrimitivesTest {

    final SecurityProperties props = TestSecurityProperties.create();

    @Test
    void argon2idUsesOwaspParameters() {
        PasswordHasher hasher = new PasswordHasher();
        String hash = hasher.hash("correct horse battery staple");
        assertThat(hash).startsWith("$argon2id$v=19$m=19456,t=2,p=1$");
        assertThat(hasher.matches("correct horse battery staple", hash)).isTrue();
        assertThat(hasher.matches("wrong password here", hash)).isFalse();
        assertThat(hasher.matches("anything", null)).isFalse();
        assertThat(hasher.hash("same")).isNotEqualTo(hasher.hash("same")); // salted
    }

    @Test
    void passwordPolicy() {
        PasswordPolicy p = new PasswordPolicy();
        assertThat(p.violations("short", "a@b.co", "alice")).contains("PASSWORD_TOO_SHORT");
        assertThat(p.violations("x".repeat(129), "a@b.co", "alice")).contains("PASSWORD_TOO_LONG");
        assertThat(p.violations("Password1234", "a@b.co", "alice")).contains("PASSWORD_TOO_COMMON");
        assertThat(p.violations("aaaaaaaaaaaaaa", "a@b.co", "alice")).contains("PASSWORD_TOO_COMMON");
        assertThat(p.violations("abcdefghijklmn", "a@b.co", "alice")).contains("PASSWORD_TOO_COMMON");
        assertThat(p.violations("my-alice-is-great!", "x@b.co", "alice")).contains("PASSWORD_CONTAINS_PERSONAL_INFO");
        assertThat(p.violations("jonathan.smith-rocks", "jonathan.smith@b.co", "js"))
                .contains("PASSWORD_CONTAINS_PERSONAL_INFO");
        assertThat(p.violations("violet tractor glimmer", "a@b.co", "alice")).isEmpty();
        // length counts code points, not UTF-16 units
        assertThat(p.violations("🔒🔒🔒🔒🔒🔒🔒🔒🔒🔒🔒", "a@b.co", "alice")).contains("PASSWORD_TOO_SHORT");
    }

    @Test
    void secureTokensAreRandomAndHashedTo32Bytes() {
        String a = SecureTokens.newToken(), b = SecureTokens.newToken();
        assertThat(a).hasSize(43).matches("[A-Za-z0-9_-]+").isNotEqualTo(b);
        assertThat(SecureTokens.sha256(a)).hasSize(32).isEqualTo(SecureTokens.sha256(a));
        assertThat(SecureTokens.constantTimeEquals("abc", "abc")).isTrue();
        assertThat(SecureTokens.constantTimeEquals("abc", "abd")).isFalse();
        assertThat(SecureTokens.constantTimeEquals("abc", null)).isFalse();
    }

    @Test
    void clientIpIgnoresForwardedForFromUntrustedPeers() {
        ClientInfo info = new ClientInfo(props);
        MockHttpServletRequest direct = new MockHttpServletRequest();
        direct.setRemoteAddr("203.0.113.9");
        direct.addHeader("X-Forwarded-For", "1.2.3.4");
        assertThat(info.clientIp(direct)).isEqualTo("203.0.113.9"); // spoof attempt ignored

        MockHttpServletRequest proxied = new MockHttpServletRequest();
        proxied.setRemoteAddr("127.0.0.1");
        proxied.addHeader("X-Forwarded-For", "6.6.6.6, 198.51.100.7, 127.0.0.1");
        assertThat(info.clientIp(proxied)).isEqualTo("198.51.100.7"); // right-most untrusted hop

        assertThat(info.ipHash(direct)).hasSize(64).doesNotContain("203.0.113.9");
        assertThat(info.emailHash("Alice@Example.com")).isEqualTo(info.emailHash(" alice@example.com"));
    }

    @Test
    void secretBoxRoundTripsAndDetectsTampering() {
        SecretBox box = new SecretBox(props);
        String sealed = box.seal("token-123");
        assertThat(sealed).doesNotContain("token-123");
        assertThat(box.open(sealed)).isEqualTo("token-123");
        assertThat(box.seal("token-123")).isNotEqualTo(sealed); // random IV
        char[] c = sealed.toCharArray();
        c[c.length - 2] = c[c.length - 2] == 'A' ? 'B' : 'A';
        assertThatThrownBy(() -> box.open(new String(c))).isInstanceOf(IllegalStateException.class);
    }
}
