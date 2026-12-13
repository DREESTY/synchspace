package com.syncspace.collab;

import org.springframework.boot.context.properties.ConfigurationProperties;

/**
 * The collaboration server's private channel to the backend.
 *
 * @param serviceToken shared secret the collab server sends in {@code X-Collab-Service-Token} on
 *     every {@code /internal/**} request. Blank disables the channel (every call is refused). Never
 *     sent to browsers; the prod profile refuses the development value.
 */
@ConfigurationProperties("syncspace.collab")
public record CollabProperties(String serviceToken) {}
