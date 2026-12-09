package com.syncspace.common.security;

import java.util.UUID;

/** The authenticated caller: resolved from a valid access token and a live session. */
public record AuthenticatedUser(UUID userId, UUID sessionId) {}
