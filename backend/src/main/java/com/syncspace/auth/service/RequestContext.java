package com.syncspace.auth.service;

/** Hashed caller identity for rate limiting/audit; never holds raw IPs. */
public record RequestContext(String ipHash, String userAgent) {}
