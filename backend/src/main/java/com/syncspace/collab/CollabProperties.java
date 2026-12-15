package com.syncspace.collab;

import org.springframework.boot.context.properties.ConfigurationProperties;

/**
 * The collaboration server's private channel to the backend.
 *
 * @param serviceToken shared secret the collab server sends in {@code X-Collab-Service-Token} on
 *     every {@code /internal/**} request. Blank disables the channel (every call is refused). Never
 *     sent to browsers; the prod profile refuses the development value.
 * @param revocationSigningKey Ed25519 private key (base64 PKCS#8) that signs revocation messages
 *     ({@code SYNCSPACE_REVOCATION_SIGNING_KEY}); blank uses the development key, which the prod
 *     profile refuses. Never printed: {@link #toString()} leaves both secrets out.
 */
@ConfigurationProperties("syncspace.collab")
public record CollabProperties(String serviceToken, String revocationSigningKey) {

    @Override
    public String toString() {
        return "CollabProperties[serviceToken=<redacted>, revocationSigningKey=<redacted>]";
    }
}
