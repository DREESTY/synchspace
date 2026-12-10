package com.syncspace.workspace.access;

import java.text.Normalizer;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Workspace slug rules (mirrors {@code workspaces_slug_chk}): 3–48 chars of [a-z0-9-], no leading,
 * trailing or doubled hyphen, not a reserved word. Globally unique among non-purged workspaces;
 * collisions get a numeric suffix ({@code acme}, {@code acme-2}, …).
 */
public final class Slugs {

    public static final int MIN = 3;
    public static final int MAX = 48;
    private static final Pattern VALID = Pattern.compile("^(?!.*--)[a-z0-9](?:[a-z0-9-]{1,46})[a-z0-9]$");
    private static final Pattern NON_ALNUM = Pattern.compile("[^a-z0-9]+");
    private static final Pattern MARKS = Pattern.compile("\\p{M}+");

    /** Path segments the web app uses, plus names that invite phishing or confusion. */
    public static final Set<String> RESERVED = Set.of("api", "app", "w", "admin", "administrator", "settings",
            "invite", "invites", "invitation", "invitations", "new", "create", "login", "logout", "register",
            "signup", "signin", "auth", "status", "help", "support", "security", "billing", "workspaces",
            "workspace", "me", "account", "system", "root", "syncspace", "www", "static", "public", "null",
            "undefined");

    private Slugs() {}

    public static boolean isValid(String slug) {
        return slug != null && VALID.matcher(slug).matches() && !slug.contains("--") && !RESERVED.contains(slug);
    }

    /** Best-effort base slug from a display name; always valid (falls back to "my-workspace"). */
    public static String fromName(String name) {
        String ascii = MARKS.matcher(Normalizer.normalize(name == null ? "" : name, Normalizer.Form.NFKD))
                .replaceAll("");
        String s = NON_ALNUM.matcher(ascii.toLowerCase(Locale.ROOT)).replaceAll("-");
        s = trimHyphens(s);
        if (s.length() > MAX - 4) s = trimHyphens(s.substring(0, MAX - 4)); // leave room for "-999"
        if (s.length() < MIN || RESERVED.contains(s)) s = s.isEmpty() ? "my-workspace" : s + "-workspace";
        if (s.length() > MAX - 4) s = trimHyphens(s.substring(0, MAX - 4));
        return s;
    }

    /** {@code base}, then {@code base-2}, {@code base-3}… (suffix ≥ 2). */
    public static String withSuffix(String base, int n) {
        if (n <= 1) return base;
        String suffix = "-" + n;
        String head = base.length() + suffix.length() > MAX ? trimHyphens(base.substring(0, MAX - suffix.length())) : base;
        return head + suffix;
    }

    private static String trimHyphens(String s) {
        int a = 0, b = s.length();
        while (a < b && s.charAt(a) == '-') a++;
        while (b > a && s.charAt(b - 1) == '-') b--;
        return s.substring(a, b);
    }
}
