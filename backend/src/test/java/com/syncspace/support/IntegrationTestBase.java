package com.syncspace.support;

import java.nio.file.Path;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.testcontainers.containers.GenericContainer;
import org.testcontainers.containers.PostgreSQLContainer;
import org.testcontainers.containers.wait.strategy.Wait;
import org.testcontainers.utility.MountableFile;

/**
 * Shared Testcontainers setup (one Postgres + one Redis for the whole test JVM).
 *
 * <p>Postgres runs the real {@code infra/postgres/init/01-roles.sh}, so tests exercise the same
 * role split as Compose: Flyway migrates as {@code syncspace_migrator}, the app connects as the
 * DML-only {@code syncspace_app}.
 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@ActiveProfiles("test")
public abstract class IntegrationTestBase {

    public static final String MIGRATOR_PW = "migrator_test_pw";
    public static final String APP_PW = "app_test_pw";
    public static final String COLLAB_PW = "collab_test_pw";

    protected static final PostgreSQLContainer<?> POSTGRES;
    protected static final GenericContainer<?> REDIS;
    /** S3-compatible storage; same image as docker-compose (Chainguard's MinIO build). */
    protected static final GenericContainer<?> MINIO;
    public static final String MINIO_USER = "minio_test";
    public static final String MINIO_PW = "minio_test_password";

    static {
        Path initScript = Path.of("..", "infra", "postgres", "init", "01-roles.sh").toAbsolutePath().normalize();
        POSTGRES = new PostgreSQLContainer<>("postgres:16-alpine")
                .withDatabaseName("bootstrap")
                .withUsername("postgres")
                .withPassword("postgres_test_pw")
                .withEnv("SYNCSPACE_MIGRATOR_PASSWORD", MIGRATOR_PW)
                .withEnv("SYNCSPACE_APP_PASSWORD", APP_PW)
                .withEnv("SYNCSPACE_COLLAB_PASSWORD", COLLAB_PW)
                .withCopyFileToContainer(MountableFile.forHostPath(initScript, 0755),
                        "/docker-entrypoint-initdb.d/01-roles.sh");
        REDIS = new GenericContainer<>("redis:7-alpine").withExposedPorts(6379);
        MINIO = new GenericContainer<>("cgr.dev/chainguard/minio:latest")
                .withCommand("server", "/data")
                .withEnv("MINIO_ROOT_USER", MINIO_USER)
                .withEnv("MINIO_ROOT_PASSWORD", MINIO_PW)
                .withExposedPorts(9000)
                .waitingFor(Wait.forHttp("/minio/health/live").forPort(9000));
        POSTGRES.start();
        REDIS.start();
        MINIO.start();
    }

    public static String syncspaceJdbcUrl() {
        return "jdbc:postgresql://" + POSTGRES.getHost() + ":" + POSTGRES.getMappedPort(5432) + "/syncspace";
    }

    public static String minioUrl() {
        return "http://" + MINIO.getHost() + ":" + MINIO.getMappedPort(9000);
    }

    @DynamicPropertySource
    static void containerProps(DynamicPropertyRegistry registry) {
        registry.add("spring.datasource.url", IntegrationTestBase::syncspaceJdbcUrl);
        registry.add("spring.datasource.username", () -> "syncspace_app");
        registry.add("spring.datasource.password", () -> APP_PW);
        registry.add("spring.flyway.url", IntegrationTestBase::syncspaceJdbcUrl);
        registry.add("spring.flyway.user", () -> "syncspace_migrator");
        registry.add("spring.flyway.password", () -> MIGRATOR_PW);
        registry.add("spring.data.redis.host", REDIS::getHost);
        registry.add("spring.data.redis.port", () -> REDIS.getMappedPort(6379));
        registry.add("syncspace.storage.endpoint", IntegrationTestBase::minioUrl);
        registry.add("syncspace.storage.access-key", () -> MINIO_USER);
        registry.add("syncspace.storage.secret-key", () -> MINIO_PW);
        registry.add("syncspace.storage.bucket", () -> "syncspace-test");
        registry.add("syncspace.storage.create-bucket", () -> "true");
    }

    @Autowired
    protected StringRedisTemplate redis;

    /** Rate-limit counters live in Redis; every test starts from a clean slate. */
    protected void flushRedis() {
        redis.getConnectionFactory().getConnection().serverCommands().flushDb();
    }
}
