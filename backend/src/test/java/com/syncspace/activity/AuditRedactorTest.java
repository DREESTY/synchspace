package com.syncspace.activity;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

class AuditRedactorTest {

    @ParameterizedTest
    @ValueSource(strings = {"password", "newPassword", "currentPassword", "passwd", "passphrase", "token",
            "accessToken", "refresh_token", "tokenHash", "secret", "clientSecret", "cookie", "Authorization",
            "privateKey", "private_key", "apiKey", "api_key", "credentials", "otp", "signature"})
    void credentialKeysAreRedactedWhateverTheValue(String key) {
        Map<String, Object> out = AuditRedactor.redact(Map.of(key, "hunter2", "role", "ADMIN"));
        assertThat(out).containsEntry(key, AuditRedactor.REDACTED).containsEntry("role", "ADMIN");
    }

    @ParameterizedTest
    @ValueSource(strings = {"oldEmailHash", "newEmailHash", "emailHash", "email_hash"})
    void hashedEmailKeysAreKept(String key) {
        assertThat(AuditRedactor.redact(Map.of(key, "a1b2c3"))).containsEntry(key, "a1b2c3");
    }

    @Test
    void credentialLookingValuesAreRedactedUnderAnyKey() {
        String jwt = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXZhbHVlLWhlcmU";
        Map<String, Object> out = AuditRedactor.redact(Map.of(
                "note", jwt,
                "header", "Bearer abc.def.ghi",
                "key", "-----BEGIN PRIVATE KEY-----\nMIIB...\n-----END PRIVATE KEY-----",
                "who", "jane@example.com",
                "slug", "my-team"));
        assertThat(out).containsEntry("note", AuditRedactor.REDACTED).containsEntry("header", AuditRedactor.REDACTED)
                .containsEntry("key", AuditRedactor.REDACTED).containsEntry("who", "[EMAIL]")
                .containsEntry("slug", "my-team");
    }

    @Test
    void nestedStructuresAreScrubbedAndValuesKeepTheirTypes() {
        Map<String, Object> change = new LinkedHashMap<>();
        change.put("from", "Before");
        change.put("to", null);
        Map<String, Object> out = AuditRedactor.redact(Map.of(
                "changes", Map.of("name", change, "auth", Map.of("password", "x")),
                "list", List.of(Map.of("token", "t"), "ok", 3),
                "count", 7, "flag", true));
        Map<String, Object> changes = (Map<String, Object>) out.get("changes");
        assertThat((Map<String, Object>) changes.get("name")).containsEntry("from", "Before").containsEntry("to", null);
        assertThat((Map<String, Object>) changes.get("auth")).containsEntry("password", AuditRedactor.REDACTED);
        List<Object> list = (List<Object>) out.get("list");
        assertThat((Map<String, Object>) list.get(0)).containsEntry("token", AuditRedactor.REDACTED);
        assertThat(list.subList(1, 3)).containsExactly("ok", 3);
        assertThat(out).containsEntry("count", 7).containsEntry("flag", true);
    }

    @Test
    void sizesAreCapped() {
        assertThat((String) AuditRedactor.redact(Map.of("d", "x".repeat(2000))).get("d")).hasSize(501);
        List<Object> big = new ArrayList<>();
        for (int i = 0; i < 80; i++) big.add(i);
        assertThat((List<Object>) AuditRedactor.redact(Map.of("l", big)).get("l")).hasSize(51);
        Map<String, Object> deep = Map.of("v", "bottom");
        for (int i = 0; i < 10; i++) deep = Map.of("n", deep);
        assertThat(AuditRedactor.redact(deep).toString()).doesNotContain("bottom").contains("…");
        assertThat(AuditRedactor.redact(null)).isEmpty();
    }
}
