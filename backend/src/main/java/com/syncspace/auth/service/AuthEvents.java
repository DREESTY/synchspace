package com.syncspace.auth.service;

/** Outbox event types and audit actions for authentication. */
public final class AuthEvents {

    private AuthEvents() {}

    public static final String EMAIL_VERIFY = "AUTH_VERIFY_EMAIL";
    public static final String EMAIL_VERIFY_NEW_ADDRESS = "AUTH_VERIFY_NEW_EMAIL";
    public static final String EMAIL_PASSWORD_RESET = "AUTH_PASSWORD_RESET";
    public static final String EMAIL_PASSWORD_CHANGED = "AUTH_PASSWORD_CHANGED";
    public static final String EMAIL_EMAIL_CHANGED = "AUTH_EMAIL_CHANGED";

    public static final String REGISTERED = "auth.register";
    public static final String REGISTER_DUPLICATE_EMAIL = "auth.register.duplicate_email";
    public static final String EMAIL_VERIFIED = "auth.email.verified";
    public static final String VERIFICATION_RESENT = "auth.email.verification_resent";
    public static final String LOGIN_SUCCEEDED = "auth.login.succeeded";
    public static final String LOGIN_FAILED = "auth.login.failed";
    public static final String LOGIN_UNVERIFIED = "auth.login.unverified";
    public static final String REFRESH_REUSE_DETECTED = "auth.refresh.reuse_detected";
    /** A lost or concurrent refresh was retried inside the retry window and got the same successor. */
    public static final String REFRESH_RETRIED = "auth.refresh.retried";
    public static final String LOGOUT = "auth.logout";
    public static final String PASSWORD_RESET_REQUESTED = "auth.password_reset.requested";
    public static final String PASSWORD_RESET_COMPLETED = "auth.password_reset.completed";
    public static final String PASSWORD_CHANGED = "auth.password.changed";
    public static final String EMAIL_CHANGE_REQUESTED = "auth.email_change.requested";
    public static final String EMAIL_CHANGED = "auth.email.changed";
    public static final String SESSION_REVOKED = "auth.session.revoked";
}
