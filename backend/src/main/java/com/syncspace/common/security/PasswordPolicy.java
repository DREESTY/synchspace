package com.syncspace.common.security;

import com.syncspace.common.error.ApiException;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import org.springframework.core.io.ClassPathResource;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;

/**
 * NIST SP 800-63B style policy: length 12–128 (code points), no composition rules, reject
 * common/guessable passwords and ones built from the user's own email or username.
 * Mirrored client-side by packages/shared (passwordSchema) for instant feedback.
 */
@Component
public class PasswordPolicy {

    public static final int MIN_LENGTH = 12;
    public static final int MAX_LENGTH = 128;

    private final Set<String> common;

    public PasswordPolicy() {
        this.common = loadCommon();
    }

    /** Returns violation codes; empty means acceptable. */
    public List<String> violations(String password, String email, String username) {
        List<String> v = new ArrayList<>();
        if (password == null) {
            v.add("PASSWORD_REQUIRED");
            return v;
        }
        int len = password.codePointCount(0, password.length());
        if (len < MIN_LENGTH) v.add("PASSWORD_TOO_SHORT");
        if (len > MAX_LENGTH) v.add("PASSWORD_TOO_LONG");
        String lower = password.toLowerCase(Locale.ROOT);
        if (common.contains(lower) || isTrivial(lower)) v.add("PASSWORD_TOO_COMMON");
        String local = email == null ? null : email.toLowerCase(Locale.ROOT).split("@", 2)[0];
        if ((local != null && local.length() >= 4 && lower.contains(local))
                || (username != null && username.length() >= 4 && lower.contains(username.toLowerCase(Locale.ROOT)))) {
            v.add("PASSWORD_CONTAINS_PERSONAL_INFO");
        }
        return v;
    }

    public void enforce(String password, String email, String username) {
        List<String> v = violations(password, email, username);
        if (!v.isEmpty()) {
            throw new ApiException(HttpStatus.UNPROCESSABLE_ENTITY, "WEAK_PASSWORD",
                    "The password does not meet the requirements.",
                    Map.of("errors", v.stream().map(c -> Map.of("field", "password", "message", c)).toList()));
        }
    }

    /** All one character, or a run of consecutive characters (abcdef…, 123456…, 987654…). */
    static boolean isTrivial(String s) {
        if (s.isEmpty()) return true;
        boolean same = true, asc = true, desc = true;
        for (int i = 1; i < s.length(); i++) {
            char a = s.charAt(i - 1), b = s.charAt(i);
            same &= a == b;
            asc &= b == a + 1;
            desc &= b == a - 1;
        }
        return same || asc || desc;
    }

    private static Set<String> loadCommon() {
        Set<String> set = new HashSet<>();
        try (BufferedReader r = new BufferedReader(new InputStreamReader(
                new ClassPathResource("security/common-passwords.txt").getInputStream(), StandardCharsets.UTF_8))) {
            String line;
            while ((line = r.readLine()) != null) {
                line = line.strip();
                if (!line.isEmpty() && !line.startsWith("#")) set.add(line.toLowerCase(Locale.ROOT));
            }
        } catch (IOException e) {
            throw new IllegalStateException("Cannot load common password list", e);
        }
        return Set.copyOf(set);
    }
}
