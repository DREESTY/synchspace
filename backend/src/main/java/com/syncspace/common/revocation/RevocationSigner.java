package com.syncspace.common.revocation;

import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.security.SecureRandom;
import java.security.Signature;
import java.security.spec.NamedParameterSpec;
import java.security.spec.PKCS8EncodedKeySpec;
import java.util.Arrays;
import java.util.Base64;
import java.util.HexFormat;

/**
 * Signs revocation-channel messages with Ed25519 (Phase 5 M2r; docs/PHASE_5_FANOUT_SPEC_DRAFT.md
 * §12). The collab server holds only the public key, so it can verify but never forge. A message:
 *
 * <pre>
 * SSRV1.&lt;keyId&gt;.&lt;payload&gt;.&lt;signature&gt;
 *   keyId     = base64url(first 8 bytes of SHA-256(public key, SPKI DER))
 *   payload   = base64url(UTF-8 JSON {"v":1,"instance":…,"seq":…,"sentAt":…,"event":{…}})
 *   signature = base64url(Ed25519("syncspace-revocation-v1" 0x00 "collab:revocations" 0x00 keyId "." payload))
 * </pre>
 *
 * <p>Key: {@code SYNCSPACE_REVOCATION_SIGNING_KEY}, a base64 PKCS#8 Ed25519 private key, provisioned
 * outside the application. Without it, outside production, the development key is used: derived
 * from a published label, so it is public by construction and nothing secret is committed.
 * Production refuses a missing, malformed, non-Ed25519 or development key. Nothing here ever
 * prints key material: {@link #toString()} and every error name the key id or the rule only.
 */
public final class RevocationSigner {

    public static final String PREFIX = "SSRV1";
    public static final String ENV = "SYNCSPACE_REVOCATION_SIGNING_KEY";
    /** Published: the development key is derived from it (the collab server derives the same). */
    public static final String DEV_KEY_LABEL = "syncspace/dev-only/revocation-signing-key/v1";

    /**
     * Ids of keys whose private half is public: the committed test vectors
     * (packages/shared/test-vectors/revocation-v1.json). Refused in production, like the development key.
     */
    static final java.util.Set<String> PUBLIC_TEST_KEY_IDS = java.util.Set.of("aNQ4zePg9O0");
    private static final byte[] PKCS8_ED25519_PREFIX = HexFormat.of().parseHex("302e020100300506032b657004220420");
    private static final byte[] SIGNING_TAG =
            ("syncspace-revocation-v1\0" + RevocationPublisher.CHANNEL + "\0").getBytes(StandardCharsets.UTF_8);
    private static final Base64.Encoder B64URL = Base64.getUrlEncoder().withoutPadding();

    private final PrivateKey privateKey;
    private final byte[] publicKeySpki;
    private final String keyId;

    private RevocationSigner(byte[] seed) {
        KeyPair pair = keyPairFromSeed(seed);
        this.privateKey = pair.getPrivate();
        this.publicKeySpki = pair.getPublic().getEncoded();
        this.keyId = keyIdOf(publicKeySpki);
    }

    /** The development key (public by construction); refused in production. */
    public static RevocationSigner development() {
        return Dev.SIGNER;
    }

    private static final class Dev {
        static final RevocationSigner SIGNER = new RevocationSigner(sha256(DEV_KEY_LABEL.getBytes(StandardCharsets.UTF_8)));
    }

    /**
     * The signer for this process: the configured key, or the development key outside production.
     *
     * @throws IllegalStateException naming the variable and the rule broken, never the value
     */
    public static RevocationSigner fromConfig(String base64Pkcs8, boolean production) {
        if (base64Pkcs8 == null || base64Pkcs8.isBlank()) {
            if (production) throw invalid("must be set in production (externally provisioned)");
            return development();
        }
        byte[] der;
        try {
            der = Base64.getDecoder().decode(base64Pkcs8.strip());
        } catch (IllegalArgumentException e) {
            throw invalid("must be a base64 PKCS#8 Ed25519 private key");
        }
        RevocationSigner signer;
        try {
            signer = fromPkcs8(der);
        } finally {
            Arrays.fill(der, (byte) 0);
        }
        if (production && signer.keyId.equals(development().keyId)) {
            throw invalid("must not be the development key in production");
        }
        if (production && PUBLIC_TEST_KEY_IDS.contains(signer.keyId)) {
            throw invalid("must not be a published test key in production");
        }
        return signer;
    }

    /** A PKCS#8 Ed25519 private key (DER). */
    static RevocationSigner fromPkcs8(byte[] der) {
        PrivateKey key;
        try {
            key = KeyFactory.getInstance("Ed25519").generatePrivate(new PKCS8EncodedKeySpec(der));
        } catch (GeneralSecurityException | RuntimeException e) {
            throw invalid("must be a base64 PKCS#8 Ed25519 private key");
        }
        if (!"EdDSA".equals(key.getAlgorithm()) && !"Ed25519".equals(key.getAlgorithm())) {
            throw invalid("must be an Ed25519 private key");
        }
        byte[] encoded = key.getEncoded();
        // The plain 48-byte form (RFC 8410): the seed is its last 32 bytes.
        if (encoded == null || encoded.length != 48
                || !Arrays.equals(Arrays.copyOf(encoded, 16), PKCS8_ED25519_PREFIX)) {
            throw invalid("must be an Ed25519 private key (RFC 8410 PKCS#8)");
        }
        byte[] seed = Arrays.copyOfRange(encoded, 16, 48);
        try {
            return new RevocationSigner(seed);
        } finally {
            Arrays.fill(seed, (byte) 0);
            Arrays.fill(encoded, (byte) 0);
        }
    }

    public String keyId() {
        return keyId;
    }

    /** The public key (SPKI DER), for the collab server's COLLAB_REVOCATION_VERIFY_KEYS. */
    public byte[] publicKeySpki() {
        return publicKeySpki.clone();
    }

    /** Signs one payload (UTF-8 JSON) into a complete message. */
    public String sign(byte[] payloadJson) {
        String payload = B64URL.encodeToString(payloadJson);
        String signedPart = keyId + "." + payload;
        byte[] part = signedPart.getBytes(StandardCharsets.US_ASCII);
        byte[] input = new byte[SIGNING_TAG.length + part.length];
        System.arraycopy(SIGNING_TAG, 0, input, 0, SIGNING_TAG.length);
        System.arraycopy(part, 0, input, SIGNING_TAG.length, part.length);
        try {
            Signature s = Signature.getInstance("Ed25519");
            s.initSign(privateKey);
            s.update(input);
            return PREFIX + "." + signedPart + "." + B64URL.encodeToString(s.sign());
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException("Ed25519 signing failed", e);
        }
    }

    @Override
    public String toString() {
        return "RevocationSigner(" + keyId + ")";
    }

    static String keyIdOf(byte[] spki) {
        return B64URL.encodeToString(Arrays.copyOf(sha256(spki), 8));
    }

    /**
     * The key pair for a 32-byte seed. The JDK has no public "derive the public key" call for
     * Ed25519; its generator takes the private key as the next 32 random bytes (RFC 8032 §5.1.5),
     * so a source that yields exactly the seed reproduces the pair. Checked against the encoding.
     */
    private static KeyPair keyPairFromSeed(byte[] seed) {
        if (seed.length != 32) throw invalid("must be an Ed25519 private key");
        byte[] copy = seed.clone();
        SecureRandom fixed = new SecureRandom() {
            private boolean used;

            @Override
            public void nextBytes(byte[] bytes) {
                if (used || bytes.length != 32) throw new IllegalStateException("unexpected key generation");
                used = true;
                System.arraycopy(copy, 0, bytes, 0, 32);
                Arrays.fill(copy, (byte) 0);
            }
        };
        try {
            KeyPairGenerator g = KeyPairGenerator.getInstance("Ed25519");
            g.initialize(NamedParameterSpec.ED25519, fixed);
            KeyPair pair = g.generateKeyPair();
            byte[] encoded = pair.getPrivate().getEncoded();
            boolean same = Arrays.equals(Arrays.copyOfRange(encoded, encoded.length - 32, encoded.length), seed);
            Arrays.fill(encoded, (byte) 0);
            if (!same) throw new IllegalStateException("Ed25519 key derivation mismatch");
            return pair;
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException("Ed25519 unavailable", e);
        }
    }

    private static byte[] sha256(byte[] in) {
        try {
            return MessageDigest.getInstance("SHA-256").digest(in);
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException(e);
        }
    }

    private static IllegalStateException invalid(String rule) {
        return new IllegalStateException("Invalid configuration: " + ENV + " " + rule);
    }
}
