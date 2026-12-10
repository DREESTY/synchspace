package com.syncspace.file.storage;

import java.net.URI;
import java.time.Duration;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.ApplicationRunner;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import software.amazon.awssdk.auth.credentials.AwsBasicCredentials;
import software.amazon.awssdk.auth.credentials.AwsCredentialsProvider;
import software.amazon.awssdk.auth.credentials.DefaultCredentialsProvider;
import software.amazon.awssdk.auth.credentials.StaticCredentialsProvider;
import software.amazon.awssdk.regions.Region;
import software.amazon.awssdk.http.urlconnection.UrlConnectionHttpClient;
import software.amazon.awssdk.services.s3.S3Client;
import software.amazon.awssdk.services.s3.S3Configuration;
import software.amazon.awssdk.services.s3.model.BucketAlreadyOwnedByYouException;
import software.amazon.awssdk.services.s3.model.NoSuchBucketException;
import software.amazon.awssdk.services.s3.presigner.S3Presigner;

@Configuration
@EnableConfigurationProperties(StorageProperties.class)
public class StorageConfig {

    private static final Logger log = LoggerFactory.getLogger(StorageConfig.class);

    private static AwsCredentialsProvider credentials(StorageProperties p) {
        return p.accessKey() == null || p.accessKey().isBlank()
                ? DefaultCredentialsProvider.builder().build()
                : StaticCredentialsProvider.create(AwsBasicCredentials.create(p.accessKey(), p.secretKey()));
    }

    private static S3Configuration s3Config(StorageProperties p) {
        return S3Configuration.builder().pathStyleAccessEnabled(p.pathStyle()).build();
    }

    @Bean(destroyMethod = "close")
    S3Client s3Client(StorageProperties p) {
        var b = S3Client.builder().region(Region.of(p.region())).credentialsProvider(credentials(p))
                .serviceConfiguration(s3Config(p))
                .httpClientBuilder(UrlConnectionHttpClient.builder()
                        .connectionTimeout(Duration.ofSeconds(5)).socketTimeout(Duration.ofSeconds(30)));
        if (p.endpoint() != null && !p.endpoint().isBlank()) b.endpointOverride(URI.create(p.endpoint()));
        return b.build();
    }

    @Bean(destroyMethod = "close")
    S3Presigner s3Presigner(StorageProperties p) {
        var b = S3Presigner.builder().region(Region.of(p.region())).credentialsProvider(credentials(p))
                .serviceConfiguration(s3Config(p));
        String ep = p.publicEndpoint() != null && !p.publicEndpoint().isBlank() ? p.publicEndpoint() : p.endpoint();
        if (ep != null && !ep.isBlank()) b.endpointOverride(URI.create(ep));
        return b.build();
    }

    @Bean
    ObjectStorage objectStorage(S3Client client, S3Presigner presigner, StorageProperties p) {
        return new S3ObjectStorage(client, presigner, p.bucket());
    }

    /** Development convenience: create the (private) bucket if missing. Off in production. */
    @Bean
    ApplicationRunner ensureBucket(S3Client client, StorageProperties p) {
        return args -> {
            if (!p.createBucket()) return;
            try {
                client.headBucket(r -> r.bucket(p.bucket()));
            } catch (NoSuchBucketException e) {
                try {
                    client.createBucket(r -> r.bucket(p.bucket()));
                    log.info("Created storage bucket '{}'", p.bucket());
                } catch (BucketAlreadyOwnedByYouException ignored) {
                    // created concurrently
                }
            } catch (RuntimeException e) {
                log.warn("Object storage not reachable at startup ({}); uploads will fail until it is", e.getMessage());
            }
        };
    }
}
