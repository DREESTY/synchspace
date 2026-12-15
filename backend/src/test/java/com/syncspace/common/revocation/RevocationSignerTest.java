package com.syncspace.common.revocation;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.syncspace.collab.CollabProperties;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyPairGenerator;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Base64;
import java.util.HexFormat;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;
import org.springframework.context.annotation.Configuration;

/**
 * Signing of revocation messages (Phase 5 M2r): the known-answer vectors shared with the collab
 * server (B1), and startup validation of the signing key (B5/R12).
 */
@ExtendWith(OutputCaptureExtension.class)
class RevocationSignerTest {

    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final byte[] PKCS8_PREFIX = HexFormat.of().parseHex("302e020100300506032b657004220420");

    private static byte[] seedOf(String label) throws Exception {
        return MessageDigest.getInstance("SHA-256").digest(label.getBytes(StandardCharsets.UTF_8));
    }

    private static byte[] pkcs8(byte[] seed) {
        byte[] der = Arrays.copyOf(PKCS8_PREFIX, 48);
        System.arraycopy(seed, 0, der, 16, 32);
        return der;
    }

    // ---- B1: shared known-answer vectors -------------------------------------------------------

    @Test
    void reproducesTheSharedKnownAnswerVectorsExactly() throws Exception {
        JsonNode file = MAPPER.readTree(Files.readString(
                Path.of("../packages/shared/test-vectors/revocation-v1.json"), StandardCharsets.UTF_8));
        JsonNode keys = file.get("keys");
        assertThat(keys.size()).isEqualTo(2);
        RevocationSigner[] signers = new RevocationSigner[keys.size()];
        for (int i = 0; i < keys.size(); i++) {
            JsonNode k = keys.get(i);
            signers[i] = RevocationSigner.fromPkcs8(pkcs8(seedOf(k.get("label").asText())));
            assertThat(signers[i].keyId()).isEqualTo(k.get("keyId").asText());
            assertThat(Base64.getEncoder().encodeToString(signers[i].publicKeySpki()))
                    .isEqualTo(k.get("publicKeySpki").asText());
        }
        assertThat(signers[0].keyId()).isEqualTo(RevocationSigner.development().keyId());
        assertThat(file.get("vectors").size()).isGreaterThanOrEqualTo(5);
        for (JsonNode v : file.get("vectors")) {
            // The publisher's own envelope serialization yields exactly the vector's payload…
            Object event = MAPPER.convertValue(v.get("event"), Map.class);
            byte[] payload = MAPPER.writeValueAsBytes(new RevocationPublisher.Envelope(
                    1, v.get("instance").asText(), v.get("seq").asLong(), v.get("sentAt").asLong(), event));
            assertThat(new String(payload, StandardCharsets.UTF_8)).isEqualTo(v.get("payloadJson").asText());
            // …and signing it yields exactly the vector's message (Ed25519 is deterministic).
            RevocationSigner signer = signers[v.get("key").asInt()];
            assertThat(signer.sign(payload)).isEqualTo(v.get("message").asText());
            assertThat(SignedRevocations.open(v.get("message").asText(), signer.publicKeySpki()))
                    .containsEntry("seq", v.get("seq").numberValue());
        }
    }

    @Test
    void aTamperedMessageDoesNotVerify() {
        RevocationSigner dev = RevocationSigner.development();
        String m = dev.sign("{\"v\":1}".getBytes(StandardCharsets.UTF_8));
        String[] p = m.split("\\.");
        String tampered = p[0] + "." + p[1] + "." + Base64.getUrlEncoder().withoutPadding()
                .encodeToString("{\"v\":2}".getBytes(StandardCharsets.UTF_8)) + "." + p[3];
        assertThatThrownBy(() -> SignedRevocations.open(tampered)).hasMessageContaining("bad signature");
    }

    // ---- B5 / R12: startup validation, no key material in messages or logs --------------------

    @Configuration
    @EnableConfigurationProperties(CollabProperties.class)
    static class Props {}

    private ApplicationContextRunner runner(String... profiles) {
        return new ApplicationContextRunner()
                .withUserConfiguration(Props.class, RevocationSigningConfig.class)
                .withInitializer(ctx -> ctx.getEnvironment().setActiveProfiles(profiles));
    }

    @Test
    void productionRefusesToStartWithoutAKey() {
        runner("prod").run(ctx -> assertThat(ctx).hasFailed()
                .getFailure().rootCause().hasMessageContaining(RevocationSigner.ENV)
                .hasMessageContaining("must be set in production"));
    }

    @Test
    void productionRefusesTheDevelopmentKey(CapturedOutput out) throws Exception {
        String dev = Base64.getEncoder().encodeToString(pkcs8(seedOf(RevocationSigner.DEV_KEY_LABEL)));
        runner("prod").withPropertyValues("syncspace.collab.revocation-signing-key=" + dev)
                .run(ctx -> {
                    assertThat(ctx).hasFailed();
                    assertThat(ctx.getStartupFailure()).rootCause()
                            .hasMessageContaining("must not be the development key in production")
                            .message().doesNotContain(dev);
                });
        assertThat(out.getAll()).doesNotContain(dev);
        assertThatThrownBy(() -> RevocationSigner.fromConfig(dev, true))
                .hasMessageContaining("development key");
    }

    @Test
    void productionRefusesThePublishedTestVectorKey(CapturedOutput out) throws Exception {
        String test = Base64.getEncoder().encodeToString(
                pkcs8(seedOf("syncspace/test-vector/revocation-signing-key-2")));
        runner("prod").withPropertyValues("syncspace.collab.revocation-signing-key=" + test)
                .run(ctx -> {
                    assertThat(ctx).hasFailed();
                    assertThat(ctx.getStartupFailure()).rootCause()
                            .hasMessageContaining("must not be a published test key in production")
                            .message().doesNotContain(test);
                });
        assertThat(out.getAll()).doesNotContain(test);
        // Outside production it is accepted (the shared vectors use it).
        assertThat(RevocationSigner.fromConfig(test, false).keyId()).isEqualTo("aNQ4zePg9O0");
    }

    @Test
    void productionRefusesMalformedAndNonEd25519Keys(CapturedOutput out) throws Exception {
        var ec = KeyPairGenerator.getInstance("EC");
        ec.initialize(256);
        String ecKey = Base64.getEncoder().encodeToString(ec.generateKeyPair().getPrivate().getEncoded());
        var x = KeyPairGenerator.getInstance("X25519").generateKeyPair();
        String xKey = Base64.getEncoder().encodeToString(x.getPrivate().getEncoded());
        for (String bad : new String[] {"not base64 !!", "AAAA", ecKey, xKey, Base64.getEncoder().encodeToString(new byte[48])}) {
            runner("prod").withPropertyValues("syncspace.collab.revocation-signing-key=" + bad).run(ctx -> {
                assertThat(ctx).hasFailed();
                assertThat(ctx.getStartupFailure()).rootCause()
                        .hasMessageContaining(RevocationSigner.ENV)
                        .message().doesNotContain(bad);
            });
            assertThatThrownBy(() -> RevocationSigner.fromConfig(bad, false)) // a bad key is refused everywhere
                    .hasMessageStartingWith("Invalid configuration: " + RevocationSigner.ENV);
            assertThat(out.getAll()).doesNotContain(bad);
        }
    }

    @Test
    void productionStartsWithAnExternallyProvisionedKeyAndLogsOnlyItsId(CapturedOutput out) throws Exception {
        var pair = KeyPairGenerator.getInstance("Ed25519").generateKeyPair(); // generated here, never stored
        String key = Base64.getEncoder().encodeToString(pair.getPrivate().getEncoded());
        runner("prod").withPropertyValues("syncspace.collab.revocation-signing-key=" + key).run(ctx -> {
            assertThat(ctx).hasNotFailed();
            RevocationSigner signer = ctx.getBean(RevocationSigner.class);
            assertThat(signer.publicKeySpki()).isEqualTo(pair.getPublic().getEncoded());
            assertThat(signer.toString()).isEqualTo("RevocationSigner(" + signer.keyId() + ")");
            assertThat(ctx.getBean(CollabProperties.class).toString()).doesNotContain(key);
            String m = signer.sign("{}".getBytes(StandardCharsets.UTF_8));
            assertThat(SignedRevocations.open(m, pair.getPublic().getEncoded())).isEmpty();
        });
        assertThat(out.getAll()).doesNotContain(key);
        String seedHex = HexFormat.of().formatHex(Arrays.copyOfRange(pair.getPrivate().getEncoded(), 16, 48));
        assertThat(out.getAll().toLowerCase()).doesNotContain(seedHex);
    }

    @Test
    void developmentUsesTheDerivedDevelopmentKeyAndSaysSo(CapturedOutput out) {
        runner().run(ctx -> {
            assertThat(ctx).hasNotFailed();
            assertThat(ctx.getBean(RevocationSigner.class).keyId()).isEqualTo(RevocationSigner.development().keyId());
        });
        assertThat(out.getAll()).contains("development key " + RevocationSigner.development().keyId());
    }
}
