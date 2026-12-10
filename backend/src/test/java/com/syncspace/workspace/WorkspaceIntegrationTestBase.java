package com.syncspace.workspace;

import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.syncspace.common.id.Ids;
import com.syncspace.common.outbox.OutboxProcessor;
import com.syncspace.common.security.PasswordHasher;
import com.syncspace.support.AuthTestClient;
import com.syncspace.support.AuthTestClient.Res;
import com.syncspace.support.CapturingEmailSender;
import com.syncspace.support.IntegrationTestBase;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.BeforeEach;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.web.client.TestRestTemplate;
import org.springframework.http.HttpMethod;
import org.springframework.jdbc.core.JdbcTemplate;

/** Signed-in test users and helpers for workspace API tests. */
public abstract class WorkspaceIntegrationTestBase extends IntegrationTestBase {

    public static final String PASSWORD = "violet tractor glimmer";
    private static final AtomicInteger IP = new AtomicInteger(1);
    private static volatile String passwordHash;

    @Autowired protected TestRestTemplate http;
    @Autowired protected ObjectMapper mapper;
    @Autowired protected JdbcTemplate jdbc;
    @Autowired protected PasswordHasher hasher;
    @Autowired protected OutboxProcessor outbox;
    @Autowired protected CapturingEmailSender mail;

    /** A verified, signed-in user with their own client IP. */
    public record Actor(UUID id, String email, String username, String token, AuthTestClient client) {
        public Res call(HttpMethod method, String path, Object body) {
            return client.send(method, path, body, token, false);
        }

        public Res get(String path) {
            return call(HttpMethod.GET, path, null);
        }

        public Res post(String path, Object body) {
            return call(HttpMethod.POST, path, body);
        }

        public Res patch(String path, Object body) {
            return call(HttpMethod.PATCH, path, body);
        }

        public Res delete(String path, Object body) {
            return call(HttpMethod.DELETE, path, body);
        }
    }

    @BeforeEach
    void resetWorkspaceTestState() {
        flushRedis();
        while (outbox.processBatch() > 0) {}
        mail.clear();
    }

    protected AuthTestClient client() {
        int n = IP.getAndIncrement();
        return new AuthTestClient(http, mapper, "203.0." + (n / 250) + "." + (n % 250 + 1));
    }

    /** Creates an ACTIVE, verified account directly and signs in through the real login endpoint. */
    protected Actor actor(String fullName) {
        return actor(fullName, null);
    }

    /** As {@link #actor(String)}, with a chosen email address (null: generated). */
    protected Actor actor(String fullName, String chosenEmail) {
        if (passwordHash == null) passwordHash = hasher.hash(PASSWORD);
        UUID id = Ids.newId();
        String suffix = id.toString().replace("-", "").substring(18);
        String email = chosenEmail != null ? chosenEmail : "w" + suffix + "@example.com";
        String username = "w_" + suffix;
        jdbc.update("""
                insert into users (id, email, username, password_hash, status, email_verified_at)
                values (?, ?, ?, ?, 'ACTIVE', now())""", id, email, username, passwordHash);
        jdbc.update("insert into user_profiles (user_id, full_name) values (?, ?)", id, fullName);
        AuthTestClient c = client();
        Res login = c.post("/api/v1/auth/login", Map.of("email", email, "password", PASSWORD, "rememberMe", false));
        assertThat(login.status()).as("login %s", email).isEqualTo(200);
        return new Actor(id, email, username, login.str("accessToken"), c);
    }

    protected Actor actor() {
        return actor("Test User");
    }

    protected Res createWorkspace(Actor a, String name) {
        return a.post("/api/v1/workspaces", Map.of("name", name));
    }

    protected UUID newWorkspace(Actor owner, String name) {
        Res r = createWorkspace(owner, name);
        assertThat(r.status()).as("create %s: %s", name, r.body()).isEqualTo(201);
        return UUID.fromString(r.str("id"));
    }

    /** Test shortcut until invitations exist: add a member row directly. */
    protected void addMember(UUID workspaceId, Actor a, String role) {
        jdbc.update("insert into workspace_memberships (workspace_id, user_id, role) values (?, ?, ?)",
                workspaceId, a.id(), role);
    }

    protected long version(Res r) {
        return ((Number) r.body().get("version")).longValue();
    }

    protected int auditCount(UUID workspaceId, String action) {
        return jdbc.queryForObject("select count(*) from audit_logs where workspace_id = ? and action = ?",
                Integer.class, workspaceId, action);
    }

    /** Delivers queued outbox emails and returns the token from the latest email to {@code email}. */
    protected String deliverAndGetToken(String email) {
        while (outbox.processBatch() > 0) {}
        var sent = mail.sentTo(email);
        assertThat(sent).as("email to %s", email).isNotEmpty();
        return AuthTestClient.tokenFrom(sent.get(sent.size() - 1).text());
    }

    protected String code(Res r) {
        return r.body() == null ? null : (String) r.body().get("code");
    }
}
