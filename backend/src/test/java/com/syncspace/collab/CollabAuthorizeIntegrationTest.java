package com.syncspace.collab;

import static org.assertj.core.api.Assertions.assertThat;

import com.nimbusds.jose.jwk.JWKSet;
import com.nimbusds.jose.jwk.RSAKey;
import com.nimbusds.jose.jwk.source.ImmutableJWKSet;
import com.syncspace.common.id.Ids;
import com.syncspace.common.security.JwtKeys;
import com.syncspace.document.DocumentApiTestBase;
import com.syncspace.document.access.DocumentAccessPolicy;
import com.syncspace.document.access.DocumentAccessPolicy.DocumentFacts;
import com.syncspace.document.domain.DocumentAccess;
import com.syncspace.document.domain.DocumentVisibility;
import com.syncspace.support.AuthTestClient.Res;
import com.syncspace.workspace.domain.WorkspaceRole;
import java.security.KeyPair;
import java.security.interfaces.RSAPrivateKey;
import java.security.interfaces.RSAPublicKey;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.data.redis.connection.RedisConnectionFactory;
import org.springframework.http.HttpEntity;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpMethod;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.security.oauth2.jose.jws.SignatureAlgorithm;
import org.springframework.security.oauth2.jwt.JwsHeader;
import org.springframework.security.oauth2.jwt.JwtClaimsSet;
import org.springframework.security.oauth2.jwt.JwtEncoder;
import org.springframework.security.oauth2.jwt.JwtEncoderParameters;
import org.springframework.security.oauth2.jwt.NimbusJwtEncoder;

/**
 * The collab server's private authorization channel, {@code POST /internal/collab/authorize}:
 * who may open a document room, and with what access. The collab server itself is tested in
 * apps/collab; this is the authority it asks.
 */
class CollabAuthorizeIntegrationTest extends DocumentApiTestBase {

    static final String PATH = "/internal/collab/authorize";

    @Value("${syncspace.collab.service-token}") String serviceToken;
    @Value("${syncspace.security.jwt.issuer}") String issuer;
    @Value("${syncspace.security.jwt.audience}") String audience;
    @Autowired JwtEncoder encoder;
    @Autowired JwtKeys keys;
    @Autowired RedisConnectionFactory redisFactory;

    Actor owner;   // workspace OWNER
    Actor admin;
    Actor editor;
    Actor editor2;
    Actor viewer;
    Actor outsider;
    UUID ws;

    @BeforeEach
    void setUp() {
        owner = actor("Olive Owner");
        admin = actor("Andy Admin");
        editor = actor("Eddie Editor");
        editor2 = actor("Erin Editor");
        viewer = actor("Vera Viewer");
        outsider = actor("Otto Outsider");
        ws = newWorkspace(owner, "Collab");
        addMember(ws, admin, "ADMIN");
        addMember(ws, editor, "EDITOR");
        addMember(ws, editor2, "EDITOR");
        addMember(ws, viewer, "VIEWER");
    }

    // ---- the channel itself ----------------------------------------------------------------------

    @Test
    void onlyTheServiceTokenOpensTheChannel() {
        UUID doc = create(editor, ws, null, "Page");
        Map<String, Object> body = req(editor.token(), ws, doc, null);

        assertThat(call(null, null, body).getStatusCode().value()).isEqualTo(401);
        assertThat(call("wrong-" + serviceToken, null, body).getStatusCode().value()).isEqualTo(401);
        assertThat(call(serviceToken.substring(1), null, body).getStatusCode().value()).isEqualTo(401);
        // A user's own bearer token is not a service credential.
        assertThat(call(null, editor.token(), body).getStatusCode().value()).isEqualTo(401);
        // The internal path is not part of the public API either.
        assertThat(editor.post(PATH, body).status()).isEqualTo(401);
        assertThat(http.getForObject("/v3/api-docs", String.class)).doesNotContain("/internal");

        ResponseEntity<Map> ok = call(serviceToken, null, body);
        assertThat(ok.getStatusCode().value()).isEqualTo(200);
        assertThat(ok.getHeaders().getCacheControl()).contains("no-store");
        assertThat(ok.getBody()).containsEntry("userId", editor.id().toString())
                .containsEntry("workspaceId", ws.toString())
                .containsEntry("documentId", doc.toString())
                .containsEntry("access", "MANAGE")
                .containsEntry("readOnly", false);
        assertThat(ok.getBody().get("sessionId")).isNotNull();
        assertThat(Instant.parse((String) ok.getBody().get("tokenExpiresAt"))).isAfter(Instant.now());
    }

    @Test
    void malformedRequestsAreRejected() {
        UUID doc = create(editor, ws, null, "Page");
        assertThat(status(req(editor.token(), null, doc, null))).isEqualTo(400);
        assertThat(status(req(editor.token(), ws, null, null))).isEqualTo(400);
        assertThat(status(req("", ws, doc, null))).isEqualTo(400);
        assertThat(status(req(editor.token(), ws, doc, "ADMIN"))).isEqualTo(400);
    }

    // ---- the whole matrix --------------------------------------------------------------------------

    /**
     * Every workspace role × visibility × ownership × grant level (64 combinations): the room answers
     * exactly as {@link DocumentAccessPolicy} does, read-only below EDIT, and 404 without access.
     */
    @Test
    void everyRoleVisibilityOwnershipAndGrantCombinationAnswersAsThePolicySays() {
        Map<WorkspaceRole, Actor> byRole = Map.of(WorkspaceRole.OWNER, owner, WorkspaceRole.ADMIN, admin,
                WorkspaceRole.EDITOR, editor, WorkspaceRole.VIEWER, viewer);
        int checked = 0;
        for (WorkspaceRole role : WorkspaceRole.values()) {
            Actor me = byRole.get(role);
            for (DocumentVisibility v : DocumentVisibility.values()) {
                for (boolean mine : new boolean[] {true, false}) {
                    for (DocumentAccess g : new DocumentAccess[] {null, DocumentAccess.VIEW, DocumentAccess.COMMENT,
                            DocumentAccess.EDIT}) {
                        UUID ownerId = mine ? me.id() : editor2.id();
                        UUID doc = sqlDocument(ownerId, v);
                        if (g != null) sqlGrant(doc, me.id(), g, ownerId);
                        DocumentAccess expected = DocumentAccessPolicy.access(role, me.id(),
                                new DocumentFacts(ownerId, v, false), g);
                        String label = role + " " + v + (mine ? " own " : " other's ") + g;
                        ResponseEntity<Map> r = authorize(me, ws, doc);
                        if (expected == DocumentAccess.NONE) {
                            assertThat(r.getStatusCode().value()).as(label).isEqualTo(404);
                            assertThat(r.getBody()).as(label).containsEntry("code", "DOCUMENT_NOT_FOUND");
                        } else {
                            assertThat(r.getStatusCode().value()).as(label).isEqualTo(200);
                            assertThat(r.getBody()).as(label).containsEntry("access", expected.name())
                                    .containsEntry("readOnly", !expected.canEdit());
                        }
                        checked++;
                    }
                }
            }
        }
        assertThat(checked).isEqualTo(64);
    }

    @Test
    void workspaceOwnersAndAdminsNeverOpenSomeoneElsesPrivatePage() {
        UUID doc = createPrivate(editor, ws, null, "Diary");
        assertThat(authorize(owner, ws, doc).getStatusCode().value()).isEqualTo(404);
        assertThat(authorize(admin, ws, doc).getStatusCode().value()).isEqualTo(404);
        // A refused attempt to open the room is audited (capped per user, like other refusals)...
        assertThat(auditCount(ws, "document.action_denied")).isEqualTo(2);
        assertThat(jdbc.queryForList("select metadata->>'action' from audit_logs where workspace_id = ?"
                + " and action = 'document.action_denied'", String.class, ws)).containsOnly("collab.open");
        // ...a re-check of an open connection is not (the user did nothing).
        assertThat(call(serviceToken, null, req(admin.token(), ws, doc, "RECHECK")).getStatusCode().value())
                .isEqualTo(404);
        assertThat(auditCount(ws, "document.action_denied")).isEqualTo(2);

        // An explicit grant from the owner is the only way in (decision C).
        grant(editor, ws, doc, admin, "VIEW");
        assertThat(authorize(admin, ws, doc).getBody()).containsEntry("access", "VIEW").containsEntry("readOnly", true);
    }

    // ---- the token and its session -----------------------------------------------------------------

    @Test
    void invalidExpiredOrForeignTokensAre401() {
        UUID doc = create(editor, ws, null, "Page");
        UUID sid = sessionOf(editor);
        Instant now = Instant.now();

        assertThat(code(req("not-a-jwt", ws, doc, null))).isEqualTo("INVALID_ACCESS_TOKEN");
        assertThat(code(req(tampered(editor.token()), ws, doc, null))).isEqualTo("INVALID_ACCESS_TOKEN");
        assertThat(code(req(token(editor, sid, issuer, audience, now.minus(20, ChronoUnit.MINUTES),
                now.minus(5, ChronoUnit.MINUTES), encoder), ws, doc, null))).isEqualTo("INVALID_ACCESS_TOKEN");
        assertThat(code(req(token(editor, sid, "https://evil.example", audience, now, now.plusSeconds(600), encoder),
                ws, doc, null))).isEqualTo("INVALID_ACCESS_TOKEN");
        assertThat(code(req(token(editor, sid, issuer, "other-app", now, now.plusSeconds(600), encoder),
                ws, doc, null))).isEqualTo("INVALID_ACCESS_TOKEN");
        assertThat(code(req(token(editor, sid, issuer, audience, now, now.plusSeconds(600), foreignEncoder()),
                ws, doc, null))).isEqualTo("INVALID_ACCESS_TOKEN");
        // The same claims signed with our key are fine: the refusals above are about the token.
        assertThat(status(req(token(editor, sid, issuer, audience, now, now.plusSeconds(600), encoder), ws, doc, null)))
                .isEqualTo(200);
    }

    @Test
    void aRevokedSessionOrStaleTokenVersionIsRefusedAtOnce() {
        UUID doc = create(editor, ws, null, "Page");
        assertThat(authorize(editor, ws, doc).getStatusCode().value()).isEqualTo(200);

        jdbc.update("update users set token_version = token_version + 1 where id = ?", editor.id());
        assertThat(code(req(editor.token(), ws, doc, null))).isEqualTo("INVALID_ACCESS_TOKEN");
        jdbc.update("update users set token_version = token_version - 1 where id = ?", editor.id());
        assertThat(authorize(editor, ws, doc).getStatusCode().value()).isEqualTo(200);

        jdbc.update("update users set status = 'DISABLED' where id = ?", editor.id());
        assertThat(code(req(editor.token(), ws, doc, null))).isEqualTo("INVALID_ACCESS_TOKEN");
        jdbc.update("update users set status = 'ACTIVE' where id = ?", editor.id());

        // Revoked through the real endpoint (from another session of the same user).
        Actor again = login(editor);
        assertThat(again.call(HttpMethod.DELETE, "/api/v1/me/sessions/" + sessionOf(editor), null).status())
                .isEqualTo(204);
        assertThat(code(req(editor.token(), ws, doc, null))).isEqualTo("INVALID_ACCESS_TOKEN");
        assertThat(authorize(again, ws, doc).getStatusCode().value()).isEqualTo(200);
    }

    @Test
    void endingASessionOrChangingThePasswordTellsTheCollabServer() throws Exception {
        try (var capture = new com.syncspace.document.RevocationCapture(redisFactory)) {
            Actor second = login(editor);
            UUID firstSid = sessionOf(editor);
            assertThat(second.call(HttpMethod.DELETE, "/api/v1/me/sessions/" + firstSid, null).status()).isEqualTo(204);
            assertThat(capture.awaitAtLeast(1)).contains(Map.of("scope", "SESSION",
                    "userId", editor.id().toString(), "sessionId", firstSid.toString()));

            capture.clear();
            Res changed = second.post("/api/v1/me/password",
                    Map.of("currentPassword", PASSWORD, "newPassword", "amber lantern quietly"));
            assertThat(changed.status()).isEqualTo(200);
            assertThat(capture.awaitAtLeast(1)).contains(Map.of("scope", "USER", "userId", editor.id().toString()));
            assertThat(code(req(second.token(), ws, create(editor2, ws, null, "P"), null)))
                    .isEqualTo("INVALID_ACCESS_TOKEN");

            capture.clear();
            Actor third = actor("Logout Lou");
            addMember(ws, third, "EDITOR");
            UUID thirdSid = sessionOf(third);
            assertThat(third.client().postWithCsrf("/api/v1/auth/logout").status()).isEqualTo(204);
            assertThat(capture.awaitAtLeast(1)).contains(Map.of("scope", "SESSION",
                    "userId", third.id().toString(), "sessionId", thirdSid.toString()));
        }
    }

    // ---- the document and its workspace ------------------------------------------------------------

    @Test
    void trashedUnknownAndOtherWorkspacesDocumentsAre404() {
        UUID doc = create(editor, ws, null, "Bin me");
        assertThat(editor.post(doc(ws, doc) + "/trash", null).status()).isEqualTo(204);
        assertThat(authorize(editor, ws, doc).getStatusCode().value()).isEqualTo(404);
        assertThat(authorize(owner, ws, doc).getStatusCode().value()).isEqualTo(404);
        assertThat(authorize(editor, ws, Ids.newId()).getStatusCode().value()).isEqualTo(404);

        // Cross-workspace room name: editor is a member of both, the page is in the other one.
        UUID other = newWorkspace(editor, "Elsewhere");
        UUID there = create(editor, other, null, "There");
        assertThat(authorize(editor, other, there).getStatusCode().value()).isEqualTo(200);
        assertThat(authorize(editor, ws, there).getStatusCode().value()).isEqualTo(404);
        UUID here = create(editor, ws, null, "Here");
        assertThat(authorize(editor, other, here).getStatusCode().value()).isEqualTo(404);
        // Non-members of the page's workspace.
        assertThat(authorize(outsider, ws, here).getStatusCode().value()).isEqualTo(404);
        assertThat(authorize(viewer, other, there).getStatusCode().value()).isEqualTo(404);
    }

    @Test
    void archivedAndDeletedWorkspacesCloseTheirRooms() {
        UUID doc = create(editor, ws, null, "Page");
        assertThat(owner.post("/api/v1/workspaces/" + ws + "/archive", null).status()).isEqualTo(200);
        assertThat(authorize(editor, ws, doc).getStatusCode().value()).isEqualTo(404);
        assertThat(authorize(owner, ws, doc).getStatusCode().value()).isEqualTo(404);
        assertThat(owner.post("/api/v1/workspaces/" + ws + "/restore", null).status()).isEqualTo(200);
        assertThat(authorize(editor, ws, doc).getStatusCode().value()).isEqualTo(200);

        assertThat(owner.call(HttpMethod.DELETE, "/api/v1/workspaces/" + ws,
                Map.of("password", PASSWORD, "confirmName", "Collab")).status()).isEqualTo(200);
        assertThat(authorize(editor, ws, doc).getStatusCode().value()).isEqualTo(404);
    }

    // ---- membership changes, and coming back ----------------------------------------------------------

    @Test
    void grantsAndMembershipChangesTakeEffectOnTheNextCheck() {
        UUID doc = createPrivate(editor, ws, null, "Notes");
        grant(editor, ws, doc, editor2, "EDIT");
        assertThat(authorize(editor2, ws, doc).getBody()).containsEntry("access", "EDIT").containsEntry("readOnly", false);

        changeRole(owner, ws, editor2, "VIEWER");   // the viewer ceiling caps the grant
        assertThat(authorize(editor2, ws, doc).getBody()).containsEntry("access", "COMMENT").containsEntry("readOnly", true);

        revoke(editor, ws, doc, editor2);
        assertThat(authorize(editor2, ws, doc).getStatusCode().value()).isEqualTo(404);

        grant(editor, ws, doc, editor2, "VIEW");
        assertThat(removeMember(owner, ws, editor2).status()).isEqualTo(204);
        assertThat(authorize(editor2, ws, doc).getStatusCode().value()).isEqualTo(404);
    }

    /**
     * Approved retention rule: a former member invited back with the same account owns their pages
     * again, but grants they held on other people's pages are gone for good (they went with the
     * membership) and are not restored.
     */
    @Test
    void aMemberInvitedBackOwnsTheirPagesAgainButGetsNoOldGrantsBack() {
        UUID mine = createPrivate(editor2, ws, null, "Mine");
        UUID theirs = createPrivate(editor, ws, null, "Theirs");
        UUID shared = create(editor, ws, null, "Shared");
        grant(editor, ws, theirs, editor2, "EDIT");
        sqlGrant(shared, editor2.id(), DocumentAccess.VIEW, editor.id());
        assertThat(authorize(editor2, ws, theirs).getStatusCode().value()).isEqualTo(200);

        assertThat(removeMember(owner, ws, editor2).status()).isEqualTo(204);
        assertThat(grantRows(theirs)).isZero();
        assertThat(authorize(editor2, ws, mine).getStatusCode().value()).isEqualTo(404);
        // Meanwhile nobody else reads the kept private page.
        assertThat(authorize(owner, ws, mine).getStatusCode().value()).isEqualTo(404);

        // Invited back through the real invitation flow, as a VIEWER this time.
        Res invited = owner.post("/api/v1/workspaces/" + ws + "/invitations",
                Map.of("email", editor2.email(), "role", "VIEWER"));
        assertThat(invited.status()).isEqualTo(201);
        String inviteToken = deliverAndGetToken(editor2.email());
        assertThat(editor2.post("/api/v1/invitations/accept", Map.of("token", inviteToken)).status()).isEqualTo(200);

        // Their own page is theirs again, under today's role (viewer ceiling: COMMENT, read-only).
        assertThat(authorize(editor2, ws, mine).getBody()).containsEntry("access", "COMMENT")
                .containsEntry("readOnly", true);
        assertThat(yourAccess(editor2, ws, mine)).isEqualTo("COMMENT");
        // The old grants did not come back.
        assertThat(authorize(editor2, ws, theirs).getStatusCode().value()).isEqualTo(404);
        assertThat(grantRows(theirs)).isZero();
        assertThat(authorize(editor2, ws, shared).getBody()).containsEntry("access", "VIEW");   // workspace page
        assertThat(jdbc.queryForObject("select count(*) from document_permissions where user_id = ?", Integer.class,
                editor2.id())).isZero();
    }

    // ---- helpers -------------------------------------------------------------------------------------

    private Map<String, Object> req(String accessToken, UUID workspaceId, UUID documentId, String purpose) {
        Map<String, Object> m = new HashMap<>();
        m.put("accessToken", accessToken);
        m.put("workspaceId", workspaceId == null ? null : workspaceId.toString());
        m.put("documentId", documentId == null ? null : documentId.toString());
        if (purpose != null) m.put("purpose", purpose);
        return m;
    }

    @SuppressWarnings("rawtypes")
    private ResponseEntity<Map> call(String service, String bearer, Map<String, Object> body) {
        HttpHeaders h = new HttpHeaders();
        h.setContentType(MediaType.APPLICATION_JSON);
        if (service != null) h.set(ServiceTokenFilter.HEADER, service);
        if (bearer != null) h.setBearerAuth(bearer);
        return http.exchange(PATH, HttpMethod.POST, new HttpEntity<>(body, h), Map.class);
    }

    @SuppressWarnings("rawtypes")
    private ResponseEntity<Map> authorize(Actor a, UUID workspaceId, UUID documentId) {
        return call(serviceToken, null, req(a.token(), workspaceId, documentId, null));
    }

    private int status(Map<String, Object> body) {
        return call(serviceToken, null, body).getStatusCode().value();
    }

    private String code(Map<String, Object> body) {
        Map<?, ?> b = call(serviceToken, null, body).getBody();
        return b == null ? null : (String) b.get("code");
    }

    private UUID sessionOf(Actor a) {
        return jdbc.queryForObject("select id from user_sessions where user_id = ? and revoked_at is null"
                + " order by created_at limit 1", UUID.class, a.id());
    }

    /** A second sign-in of the same account (a new session and token). */
    private Actor login(Actor a) {
        var c = client();
        Res r = c.post("/api/v1/auth/login", Map.of("email", a.email(), "password", PASSWORD, "rememberMe", false));
        assertThat(r.status()).isEqualTo(200);
        return new Actor(a.id(), a.email(), a.username(), r.str("accessToken"), c);
    }

    private String token(Actor a, UUID sid, String iss, String aud, Instant iat, Instant exp, JwtEncoder with) {
        int ver = jdbc.queryForObject("select token_version from users where id = ?", Integer.class, a.id());
        JwtClaimsSet claims = JwtClaimsSet.builder().issuer(iss).audience(List.of(aud)).subject(a.id().toString())
                .issuedAt(iat).notBefore(iat).expiresAt(exp).id(UUID.randomUUID().toString())
                .claim("sid", sid.toString()).claim("ver", ver).build();
        JwsHeader header = JwsHeader.with(SignatureAlgorithm.RS256).keyId(keys.signingKey().getKeyID()).build();
        return with.encode(JwtEncoderParameters.from(header, claims)).getTokenValue();
    }

    /** The first signature character changed: a different signature over the same claims. */
    private static String tampered(String jwt) {
        int sig = jwt.lastIndexOf('.') + 1;
        char c = jwt.charAt(sig);
        return jwt.substring(0, sig) + (c == 'A' ? 'B' : 'A') + jwt.substring(sig + 1);
    }

    /** Same key id as ours, different key: must fail the signature check. */
    private JwtEncoder foreignEncoder() {
        try {
            KeyPair kp = JwtKeys.generate();
            RSAKey key = new RSAKey.Builder((RSAPublicKey) kp.getPublic()).privateKey((RSAPrivateKey) kp.getPrivate())
                    .keyID(keys.signingKey().getKeyID()).build();
            return new NimbusJwtEncoder(new ImmutableJWKSet<>(new JWKSet(key)));
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    private UUID sqlDocument(UUID ownerId, DocumentVisibility v) {
        UUID id = Ids.newId();
        String position = jdbc.queryForObject("select coalesce(max(position), '') || 'V' from documents"
                + " where workspace_id = ? and parent_id is null", String.class, ws);
        jdbc.update("insert into documents (id, workspace_id, title, owner_id, created_by, visibility, position)"
                + " values (?, ?, 'Doc', ?, ?, ?, ?)", id, ws, ownerId, ownerId, v.name(), position);
        return id;
    }

    private void sqlGrant(UUID doc, UUID userId, DocumentAccess level, UUID by) {
        jdbc.update("insert into document_permissions (document_id, workspace_id, user_id, access, granted_by)"
                + " values (?, ?, ?, ?, ?)", doc, ws, userId, level.name(), by);
    }
}
