package com.syncspace.file.storage;

import java.time.Duration;
import org.springframework.boot.context.properties.ConfigurationProperties;

/**
 * {@code syncspace.storage}. {@code endpoint} is how the backend reaches the store;
 * {@code publicEndpoint} is what goes into presigned URLs for browsers (differs when the backend
 * runs inside a container network). Leave both empty for AWS S3's default endpoints.
 */
@ConfigurationProperties("syncspace.storage")
public record StorageProperties(
        String endpoint,
        String publicEndpoint,
        String region,
        String bucket,
        String accessKey,
        String secretKey,
        boolean pathStyle,
        boolean createBucket,
        Duration uploadUrlTtl,
        Duration downloadUrlTtl) {}
