package com.syncspace.common.security;

import java.util.ArrayList;
import java.util.List;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.annotation.Profile;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Component;

/** Fails fast if the prod profile still uses development secrets or generated keys. */
@Component
@Profile("prod")
class ProductionSecretsGuard {

    static final String DEV_MARKER = "dev-only";

    private final SecurityProperties props;

    ProductionSecretsGuard(SecurityProperties props) {
        this.props = props;
    }

    @EventListener(ApplicationReadyEvent.class)
    void verify() {
        List<String> problems = new ArrayList<>();
        if (props.ipHashSecret() == null || props.ipHashSecret().contains(DEV_MARKER)) problems.add("ip-hash-secret");
        if (props.payloadKey() == null || props.payloadKey().contains(DEV_MARKER)) problems.add("payload-key");
        if (props.jwt().generateDevKey()) problems.add("jwt.generate-dev-key must be false");
        if (props.jwt().privateKeyPem() == null || props.jwt().privateKeyPem().isBlank()) problems.add("jwt.private-key-pem");
        if (!props.cookies().secure()) problems.add("cookies.secure must be true");
        if (!problems.isEmpty()) {
            throw new IllegalStateException("Refusing to start with insecure production settings: " + problems);
        }
    }
}
