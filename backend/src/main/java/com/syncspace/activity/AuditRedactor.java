package com.syncspace.activity;

import java.util.ArrayList;
import java.util.Collection;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;

/**
 * Scrubs audit metadata before it is written and again before it is returned by the API. Call
 * sites already avoid secrets; this is the backstop so a mistake can't put a credential into an
 * append-only table that can never be cleaned.
 *
 * <ul>
 *   <li>Keys that name a credential (password, token, secret, cookie, authorization, private key,
 *       api key, credential, otp) have their value replaced by {@value #REDACTED}. Keys ending in
 *       {@code Hash}/{@code _hash} that hash an email are allowed (that is how emails are recorded).</li>
 *   <li>String values that look like a JWT, a PEM key, a bearer header or a raw email address are
 *       replaced, whatever their key.</li>
 *   <li>Strings are capped at 500 characters, nesting at 5 levels, collections at 50 items.</li>
 * </ul>
 */
public final class AuditRedactor {

    public static final String REDACTED = "[REDACTED]";

    private static final Pattern SENSITIVE_KEY = Pattern.compile(
            "(?i).*(password|passwd|passphrase|secret|token|cookie|authorization|private_?key|api_?key|credential|otp|signature).*");
    private static final Pattern ALLOWED_KEY = Pattern.compile("(?i)^(old|new)?email_?hash$");
    private static final Pattern JWT = Pattern.compile("^[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}$");
    private static final Pattern PEM = Pattern.compile("-----BEGIN [A-Z ]+-----");
    private static final Pattern BEARER = Pattern.compile("(?i)^bearer\\s+\\S+");
    private static final Pattern EMAIL = Pattern.compile("^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$");
    private static final int MAX_STRING = 500;
    private static final int MAX_DEPTH = 5;
    private static final int MAX_ITEMS = 50;

    private AuditRedactor() {}

    public static Map<String, Object> redact(Map<String, ?> metadata) {
        if (metadata == null) return Map.of();
        return redactMap(metadata, 0);
    }

    static boolean isSensitiveKey(String key) {
        return key != null && SENSITIVE_KEY.matcher(key).matches() && !ALLOWED_KEY.matcher(key).matches();
    }

    private static Map<String, Object> redactMap(Map<?, ?> m, int depth) {
        Map<String, Object> out = new LinkedHashMap<>();
        int n = 0;
        for (Map.Entry<?, ?> e : m.entrySet()) {
            if (n++ >= MAX_ITEMS) {
                out.put("…", "truncated");
                break;
            }
            String key = String.valueOf(e.getKey());
            out.put(key, isSensitiveKey(key) ? REDACTED : value(e.getValue(), depth + 1));
        }
        return out;
    }

    private static Object value(Object v, int depth) {
        if (v == null || v instanceof Number || v instanceof Boolean) return v;
        if (depth > MAX_DEPTH) return "…";
        if (v instanceof Map<?, ?> m) return redactMap(m, depth);
        if (v instanceof Collection<?> c) {
            List<Object> out = new ArrayList<>();
            for (Object o : c) {
                if (out.size() >= MAX_ITEMS) {
                    out.add("…");
                    break;
                }
                out.add(value(o, depth + 1));
            }
            return out;
        }
        String s = v.toString();
        String t = s.strip();
        if (JWT.matcher(t).matches() || PEM.matcher(t).find() || BEARER.matcher(t).find()) return REDACTED;
        if (EMAIL.matcher(t).matches()) return "[EMAIL]";
        return s.length() > MAX_STRING ? s.substring(0, MAX_STRING) + "…" : s;
    }
}
