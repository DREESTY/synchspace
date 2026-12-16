package com.syncspace.common.revocation;

import com.syncspace.collab.CollabProperties;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.env.Environment;
import org.springframework.core.env.Profiles;

/**
 * The revocation signing key, validated at startup: the application does not start with a key the
 * profile does not allow (prod: externally provisioned, never the development key). Only the key
 * id is ever logged.
 */
@Configuration
class RevocationSigningConfig {

    private static final Logger log = LoggerFactory.getLogger(RevocationSigningConfig.class);

    @Bean
    RevocationSigner revocationSigner(CollabProperties props, Environment env) {
        boolean production = env.acceptsProfiles(Profiles.of("prod"));
        RevocationSigner signer = RevocationSigner.fromConfig(props.revocationSigningKey(), production);
        if (!production && signer.keyId().equals(RevocationSigner.development().keyId())) {
            log.warn("Revocation messages signed with the development key {}: never use it in production",
                    signer.keyId());
        }
        return signer;
    }
}
