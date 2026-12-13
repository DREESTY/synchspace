package com.syncspace.common.security;

import com.syncspace.collab.CollabProperties;
import com.syncspace.file.storage.StorageProperties;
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
    private final StorageProperties storage;
    private final CollabProperties collab;

    ProductionSecretsGuard(SecurityProperties props, StorageProperties storage, CollabProperties collab) {
        this.props = props;
        this.storage = storage;
        this.collab = collab;
    }

    @EventListener(ApplicationReadyEvent.class)
    void verify() {
        List<String> problems = new ArrayList<>();
        if (props.ipHashSecret() == null || props.ipHashSecret().contains(DEV_MARKER)) problems.add("ip-hash-secret");
        if (props.payloadKey() == null || props.payloadKey().contains(DEV_MARKER)) problems.add("payload-key");
        if (props.jwt().generateDevKey()) problems.add("jwt.generate-dev-key must be false");
        if (props.jwt().privateKeyPem() == null || props.jwt().privateKeyPem().isBlank()) problems.add("jwt.private-key-pem");
        if (!props.cookies().secure()) problems.add("cookies.secure must be true");
        if (storage.secretKey() != null && storage.secretKey().contains(DEV_MARKER)) problems.add("storage.secret-key");
        if (collab.serviceToken() == null || collab.serviceToken().isBlank()
                || collab.serviceToken().contains(DEV_MARKER) || collab.serviceToken().length() < 32) {
            problems.add("collab.service-token (COLLAB_SERVICE_TOKEN, at least 32 characters)");
        }
        if (storage.createBucket()) problems.add("storage.create-bucket must be false (provision the bucket explicitly)");
        if (!problems.isEmpty()) {
            throw new IllegalStateException("Refusing to start with insecure production settings: " + problems);
        }
    }
}
