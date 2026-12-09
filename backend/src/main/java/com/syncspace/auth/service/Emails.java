package com.syncspace.auth.service;

import java.util.Locale;

public final class Emails {

    private Emails() {}

    /** Canonical form used for storage, lookups and hashing. */
    public static String normalize(String email) {
        return email == null ? null : email.trim().toLowerCase(Locale.ROOT);
    }
}
