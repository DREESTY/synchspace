package com.syncspace;

import static org.assertj.core.api.Assertions.assertThat;

import com.syncspace.support.IntegrationTestBase;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.web.client.TestRestTemplate;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;

class FoundationIntegrationTest extends IntegrationTestBase {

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
    void unknownProtectedRouteReturnsProblemJsonWithoutRevealingExistence() {
        // Since Phase 2 every non-public route requires authentication, so an anonymous caller
        // gets 401 for unknown paths too (no route-existence leak).
        ResponseEntity<Map> res = http.getForEntity("/api/v1/does-not-exist", Map.class);
        assertThat(res.getStatusCode()).isEqualTo(HttpStatus.UNAUTHORIZED);
        assertThat(res.getHeaders().getContentType()).isEqualTo(MediaType.APPLICATION_PROBLEM_JSON);
        assertThat(res.getBody()).containsEntry("code", "UNAUTHENTICATED").containsKey("traceId");
    }
}
