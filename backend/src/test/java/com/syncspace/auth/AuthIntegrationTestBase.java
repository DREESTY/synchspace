package com.syncspace.auth;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.syncspace.common.id.Ids;
import com.syncspace.common.outbox.OutboxProcessor;
import com.syncspace.notification.email.EmailMessage;
import com.syncspace.support.AuthTestClient;
import com.syncspace.support.CapturingEmailSender;
import com.syncspace.support.IntegrationTestBase;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.BeforeEach;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.web.client.TestRestTemplate;
import org.springframework.jdbc.core.JdbcTemplate;

import static org.assertj.core.api.Assertions.assertThat;

abstract class AuthIntegrationTestBase extends IntegrationTestBase {

    static final String PASSWORD = "violet tractor glimmer";
    private static final AtomicInteger IP = new AtomicInteger(1);

    @Autowired TestRestTemplate http;
    @Autowired ObjectMapper mapper;
    @Autowired OutboxProcessor outbox;
    @Autowired CapturingEmailSender mail;
    @Autowired JdbcTemplate jdbc;

    @BeforeEach
    void resetState() {
        flushRedis();
        while (outbox.processBatch() > 0) {}
        mail.clear();
    }

    /** A client with its own (TEST-NET) source IP, so per-IP limits don't interfere across tests. */
    AuthTestClient client() {
        int n = IP.getAndIncrement();
        return new AuthTestClient(http, mapper, "198.51." + (n / 250) + "." + (n % 250 + 1));
    }

    static String uniqueEmail() {
        return "u" + Ids.newId().toString().substring(24) + "@example.com";
    }

    static String uniqueUsername() {
        return "u_" + Ids.newId().toString().replace("-", "").substring(20);
    }

    static Map<String, Object> registration(String email, String username, String password) {
        return Map.of("fullName", "Ada Lovelace", "username", username, "email", email, "password", password,
                "acceptTerms", true);
    }

    List<EmailMessage> deliver(String to) {
        while (outbox.processBatch() > 0) {}
        return mail.sentTo(to);
    }

    String lastTokenSentTo(String to) {
        List<EmailMessage> sent = deliver(to);
        assertThat(sent).as("emails to %s", to).isNotEmpty();
        return AuthTestClient.tokenFrom(sent.get(sent.size() - 1).text());
    }

    /** Registers and verifies an account; returns its email. */
    String verifiedAccount(AuthTestClient c) {
        String email = uniqueEmail();
        assertThat(c.post("/api/v1/auth/register", registration(email, uniqueUsername(), PASSWORD)).status())
                .isEqualTo(202);
        assertThat(c.post("/api/v1/auth/verify-email", Map.of("token", lastTokenSentTo(email))).status())
                .isEqualTo(200);
        mail.clear();
        return email;
    }

    AuthTestClient.Res login(AuthTestClient c, String email, String password, boolean rememberMe) {
        return c.post("/api/v1/auth/login", Map.of("email", email, "password", password, "rememberMe", rememberMe));
    }

    int auditCount(String action) {
        return jdbc.queryForObject("select count(*) from audit_logs where action = ?", Integer.class, action);
    }
}
