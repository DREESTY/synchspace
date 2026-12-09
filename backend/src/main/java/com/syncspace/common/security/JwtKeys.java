package com.syncspace.common.security;

import com.nimbusds.jose.JOSEException;
import com.nimbusds.jose.JWSAlgorithm;
import com.nimbusds.jose.jwk.JWK;
import com.nimbusds.jose.jwk.JWKSet;
import com.nimbusds.jose.jwk.KeyUse;
import com.nimbusds.jose.jwk.RSAKey;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.interfaces.RSAPrivateCrtKey;
import java.security.interfaces.RSAPublicKey;
import java.security.spec.PKCS8EncodedKeySpec;
import java.security.spec.RSAPublicKeySpec;
import java.security.spec.X509EncodedKeySpec;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * RS256 signing key plus any previous public keys still accepted during rotation.
 * The key id is the RFC 7638 JWK thumbprint, so it changes whenever the key changes.
 */
public final class JwtKeys {

    private static final Logger log = LoggerFactory.getLogger(JwtKeys.class);
    private static final int DEV_KEY_BITS = 3072;

    private final RSAKey signingKey;
    private final JWKSet publicJwks;

    private JwtKeys(RSAKey signingKey, List<RSAKey> previous) {
        this.signingKey = signingKey;
        List<JWK> pub = new ArrayList<>();
        pub.add(signingKey.toPublicJWK());
        previous.forEach(k -> pub.add(k.toPublicJWK()));
        this.publicJwks = new JWKSet(pub);
    }

    public RSAKey signingKey() { return signingKey; }

    /** Public keys only — safe to publish at /.well-known/jwks.json. */
    public JWKSet publicJwks() { return publicJwks; }

    public static JwtKeys load(SecurityProperties.Jwt cfg) {
        try {
            String pem = cfg.privateKeyPem();
            if ((pem == null || pem.isBlank()) && cfg.keyFile() != null && !cfg.keyFile().isBlank()) {
                pem = readOrGenerate(Path.of(cfg.keyFile()), cfg.generateDevKey());
            }
            if (pem == null || pem.isBlank()) {
                if (!cfg.generateDevKey()) {
                    throw new IllegalStateException("syncspace.security.jwt.private-key-pem is required");
                }
                log.warn("Using an ephemeral in-memory JWT key (tokens will not survive a restart)");
                pem = toPem(generate().getPrivate().getEncoded());
            }
            RSAKey signing = toRsaKey(parsePrivate(pem));
            List<RSAKey> previous = new ArrayList<>();
            if (cfg.previousPublicKeysPem() != null) {
                for (String p : cfg.previousPublicKeysPem()) {
                    if (p != null && !p.isBlank()) previous.add(toRsaKey(parsePublic(p)));
                }
            }
            return new JwtKeys(signing, previous);
        } catch (GeneralSecurityException | IOException | JOSEException e) {
            throw new IllegalStateException("Unable to load JWT signing key", e);
        }
    }

    /** Builds keys directly (tests). */
    public static JwtKeys of(KeyPair current, List<RSAPublicKey> previous) {
        try {
            RSAKey signing = toRsaKey((RSAPrivateCrtKey) current.getPrivate());
            List<RSAKey> prev = new ArrayList<>();
            for (RSAPublicKey p : previous) prev.add(toRsaKey(p));
            return new JwtKeys(signing, prev);
        } catch (JOSEException | GeneralSecurityException e) {
            throw new IllegalStateException(e);
        }
    }

    public static KeyPair generate() throws GeneralSecurityException {
        KeyPairGenerator gen = KeyPairGenerator.getInstance("RSA");
        gen.initialize(DEV_KEY_BITS);
        return gen.generateKeyPair();
    }

    private static String readOrGenerate(Path file, boolean allowGenerate) throws IOException, GeneralSecurityException {
        if (Files.exists(file)) {
            return Files.readString(file, StandardCharsets.US_ASCII);
        }
        if (!allowGenerate) {
            throw new IllegalStateException("JWT key file " + file + " does not exist");
        }
        Files.createDirectories(file.toAbsolutePath().getParent());
        String pem = toPem(generate().getPrivate().getEncoded());
        Files.writeString(file, pem, StandardCharsets.US_ASCII);
        try {
            file.toFile().setReadable(false, false);
            file.toFile().setReadable(true, true);
        } catch (SecurityException ignored) {
            // best effort on platforms without POSIX permissions
        }
        log.warn("Generated development JWT signing key at {} — never use this in production", file.toAbsolutePath());
        return pem;
    }

    private static RSAKey toRsaKey(RSAPrivateCrtKey priv) throws GeneralSecurityException, JOSEException {
        RSAPublicKey pub = (RSAPublicKey) KeyFactory.getInstance("RSA")
                .generatePublic(new RSAPublicKeySpec(priv.getModulus(), priv.getPublicExponent()));
        RSAKey withoutKid = new RSAKey.Builder(pub).privateKey(priv).build();
        return new RSAKey.Builder(pub)
                .privateKey(priv)
                .keyUse(KeyUse.SIGNATURE)
                .algorithm(JWSAlgorithm.RS256)
                .keyID(withoutKid.computeThumbprint().toString())
                .build();
    }

    private static RSAKey toRsaKey(RSAPublicKey pub) throws JOSEException {
        RSAKey withoutKid = new RSAKey.Builder(pub).build();
        return new RSAKey.Builder(pub)
                .keyUse(KeyUse.SIGNATURE)
                .algorithm(JWSAlgorithm.RS256)
                .keyID(withoutKid.computeThumbprint().toString())
                .build();
    }

    private static RSAPrivateCrtKey parsePrivate(String pem) throws GeneralSecurityException {
        byte[] der = decodePem(pem, "PRIVATE KEY");
        return (RSAPrivateCrtKey) KeyFactory.getInstance("RSA").generatePrivate(new PKCS8EncodedKeySpec(der));
    }

    private static RSAPublicKey parsePublic(String pem) throws GeneralSecurityException {
        byte[] der = decodePem(pem, "PUBLIC KEY");
        return (RSAPublicKey) KeyFactory.getInstance("RSA").generatePublic(new X509EncodedKeySpec(der));
    }

    private static byte[] decodePem(String pem, String type) {
        String body = pem.replace("-----BEGIN " + type + "-----", "")
                .replace("-----END " + type + "-----", "")
                .replaceAll("\\s", "");
        return Base64.getDecoder().decode(body);
    }

    static String toPem(byte[] pkcs8) {
        String b64 = Base64.getMimeEncoder(64, "\n".getBytes(StandardCharsets.US_ASCII)).encodeToString(pkcs8);
        return "-----BEGIN PRIVATE KEY-----\n" + b64 + "\n-----END PRIVATE KEY-----\n";
    }
}
