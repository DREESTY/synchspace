package com.syncspace.common.revocation;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.PublicKey;
import java.security.Signature;
import java.security.spec.X509EncodedKeySpec;
import java.util.Base64;
import java.util.Map;

/**
 * Opens a signed revocation message as a subscriber does (independently of RevocationSigner's
 * signing code): checks the prefix, key id and Ed25519 signature, and returns the payload.
 */
public final class SignedRevocations {

    private static final ObjectMapper MAPPER = new ObjectMapper();

    private SignedRevocations() {}

    /** The payload ({@code v, instance, seq, sentAt, event}) of a message signed by the development key. */
    public static Map<String, Object> open(String message) {
        return open(message, RevocationSigner.development().publicKeySpki());
    }

    @SuppressWarnings("unchecked")
    public static Map<String, Object> open(String message, byte[] spki) {
        String[] parts = message.split("\\.", -1);
        if (parts.length != 4 || !"SSRV1".equals(parts[0])) throw new IllegalArgumentException("not SSRV1");
        try {
            PublicKey key = KeyFactory.getInstance("Ed25519").generatePublic(new X509EncodedKeySpec(spki));
            String keyId = Base64.getUrlEncoder().withoutPadding().encodeToString(
                    java.util.Arrays.copyOf(java.security.MessageDigest.getInstance("SHA-256").digest(spki), 8));
            if (!keyId.equals(parts[1])) throw new IllegalArgumentException("unknown key id");
            Signature v = Signature.getInstance("Ed25519");
            v.initVerify(key);
            v.update(("syncspace-revocation-v1\0collab:revocations\0" + parts[1] + "." + parts[2])
                    .getBytes(StandardCharsets.UTF_8));
            if (!v.verify(Base64.getUrlDecoder().decode(parts[3]))) throw new IllegalArgumentException("bad signature");
            return MAPPER.readValue(Base64.getUrlDecoder().decode(parts[2]), Map.class);
        } catch (IllegalArgumentException e) {
            throw e;
        } catch (Exception e) {
            throw new IllegalArgumentException(e);
        }
    }

    /** The event inside a message signed by the development key. */
    @SuppressWarnings("unchecked")
    public static Map<String, Object> event(String message) {
        return (Map<String, Object>) open(message).get("event");
    }
}
