package com.syncspace.document.domain;

/**
 * Fractional-index keys for sibling order: base-62 digits read as a fraction (0.k1k2…), so a key
 * strictly between any two keys always exists and a move rewrites one row. Keys never end in
 * '0' (otherwise two spellings would mean the same fraction). Compared byte-wise, which matches
 * {@link String#compareTo} for these ASCII digits and the column's {@code COLLATE "C"}.
 */
public final class Positions {

    public static final String DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
    /** Same bound as documents.position; a service rebalances siblings before keys get this long. */
    public static final int MAX_LENGTH = 128;

    private static final int BASE = DIGITS.length();

    private Positions() {}

    public static boolean isValid(String key) {
        if (key == null || key.isEmpty() || key.length() > MAX_LENGTH || key.endsWith("0")) return false;
        for (int i = 0; i < key.length(); i++) {
            if (DIGITS.indexOf(key.charAt(i)) < 0) return false;
        }
        return true;
    }

    /** The key for the first child of an empty list. */
    public static String first() {
        return between(null, null);
    }

    /**
     * A key strictly between {@code before} and {@code after}; {@code null} means the start or the
     * end of the list.
     *
     * @throws IllegalArgumentException if a key is invalid or {@code before >= after}
     * @throws IllegalStateException if the result would exceed {@link #MAX_LENGTH} (rebalance first)
     */
    public static String between(String before, String after) {
        if (before != null && !isValid(before)) throw new IllegalArgumentException("invalid position: " + before);
        if (after != null && !isValid(after)) throw new IllegalArgumentException("invalid position: " + after);
        if (before != null && after != null && before.compareTo(after) >= 0) {
            throw new IllegalArgumentException("positions out of order: " + before + " >= " + after);
        }
        String key;
        if (before != null && after == null) key = increment(before);
        else if (before == null && after != null) key = decrement(after);
        else key = midpoint(before == null ? "" : before, after);
        if (key.length() > MAX_LENGTH) throw new IllegalStateException("position keys too long: rebalance siblings");
        return key;
    }

    /**
     * The shortest key after {@code key}: bump the first digit that can go up and drop the rest.
     * Appending is the common case, so keys grow by one digit only every ~60 appends.
     */
    private static String increment(String key) {
        for (int i = 0; i < key.length(); i++) {
            int d = DIGITS.indexOf(key.charAt(i));
            if (d < BASE - 1) return key.substring(0, i) + DIGITS.charAt(d + 1);
        }
        return midpoint(key, null);
    }

    /** The shortest key before {@code key}, symmetric to {@link #increment} (never ending in '0'). */
    private static String decrement(String key) {
        for (int i = 0; i < key.length(); i++) {
            int d = DIGITS.indexOf(key.charAt(i));
            if (d >= 2) return key.substring(0, i) + DIGITS.charAt(d - 1);
        }
        return midpoint("", key);
    }

    /** {@code a < b} as fractions; {@code a} may be "" (zero), {@code b} null (one). */
    private static String midpoint(String a, String b) {
        if (b != null) {
            int n = 0;
            while (n < b.length() && digitAt(a, n) == DIGITS.indexOf(b.charAt(n))) n++;
            if (n > 0) return b.substring(0, n) + midpoint(a.substring(Math.min(n, a.length())), b.substring(n));
        }
        int da = digitAt(a, 0);
        int db = b == null || b.isEmpty() ? BASE : DIGITS.indexOf(b.charAt(0));
        if (db - da > 1) return String.valueOf(DIGITS.charAt((da + db + 1) / 2));
        // Adjacent first digits: b's first digit alone works when b has more digits after it;
        // otherwise keep a's first digit and go one place deeper.
        if (b != null && b.length() > 1) return b.substring(0, 1);
        return DIGITS.charAt(da) + midpoint(a.isEmpty() ? "" : a.substring(1), null);
    }

    private static int digitAt(String s, int i) {
        return i < s.length() ? DIGITS.indexOf(s.charAt(i)) : 0;
    }
}
