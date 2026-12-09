package com.syncspace;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.client.TestRestTemplate;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.testcontainers.containers.GenericContainer;
import org.testcontainers.containers.PostgreSQLContainer;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;

@Testcontainers
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
class FoundationIntegrationTest {

    @Container
    static final PostgreSQLContainer<?> POSTGRES = new PostgreSQLContainer<>("postgres:16-alpine");

    @Container
    @SuppressWarnings("resource")
    static final GenericContainer<?> REDIS = new GenericContainer<>("redis:7-alpine").withExposedPorts(6379);

    @DynamicPropertySource
    static void props(DynamicPropertyRegistry registry) {
        registry.add("spring.datasource.url", POSTGRES::getJdbcUrl);
        registry.add("spring.datasource.username", POSTGRES::getUsername);
        registry.add("spring.datasource.password", POSTGRES::getPassword);
        registry.add("spring.flyway.url", POSTGRES::getJdbcUrl);
        registry.add("spring.flyway.user", POSTGRES::getUsername);
        registry.add("spring.flyway.password", POSTGRES::getPassword);
        registry.add("spring.data.redis.host", REDIS::getHost);
        registry.add("spring.data.redis.port", () -> REDIS.getMappedPort(6379));
    }

    @Autowired
    TestRestTemplate http;

    @Autowired
    JdbcTemplate jdbc;

    @Test
    void flywayBaselineIsApplied() {
        List<String> extensions = jdbc.queryForList(
                "select extname from pg_extension where extname in ('citext','pg_trgm') order by extname",
                String.class);
        assertThat(extensions).containsExactly("citext", "pg_trgm");
        Integer shedlock = jdbc.queryForObject(
                "select count(*) from information_schema.tables where table_name = 'shedlock'", Integer.class);
        assertThat(shedlock).isEqualTo(1);
    }

    @Test
    @SuppressWarnings("rawtypes")
    void healthEndpointsReportUp() {
        ResponseEntity<Map> v1 = http.getForEntity("/api/v1/health", Map.class);
        assertThat(v1.getStatusCode()).isEqualTo(HttpStatus.OK);
        assertThat(v1.getBody()).containsEntry("status", "UP").containsEntry("service", "backend");
        assertThat(v1.getHeaders().getFirst("X-Request-Id")).isNotBlank();

        ResponseEntity<Map> actuator = http.getForEntity("/actuator/health", Map.class);
        assertThat(actuator.getStatusCode()).isEqualTo(HttpStatus.OK);
        @SuppressWarnings("unchecked")
        Map<String, Object> components = (Map<String, Object>) actuator.getBody().get("components");
        assertThat(components).containsKeys("db", "redis");
    }

    @Test
    @SuppressWarnings("rawtypes")
    void unknownRouteReturnsProblemJsonWithTraceId() {
        ResponseEntity<Map> res = http.getForEntity("/api/v1/does-not-exist", Map.class);
        assertThat(res.getStatusCode()).isEqualTo(HttpStatus.NOT_FOUND);
        assertThat(res.getHeaders().getContentType()).isEqualTo(MediaType.APPLICATION_PROBLEM_JSON);
        assertThat(res.getBody()).containsEntry("code", "NOT_FOUND").containsKey("traceId");
    }
}
