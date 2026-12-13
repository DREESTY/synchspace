package com.syncspace.document;

import static org.assertj.core.api.Assertions.assertThat;

import com.syncspace.common.revocation.RevocationPublisher;
import com.syncspace.support.AuthTestClient.Res;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.function.Supplier;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.data.redis.connection.RedisConnectionFactory;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Revocation reaches open sessions: every change that can shrink access publishes an event on the
 * real Redis channel, only after commit; and concurrent sharing changes stay consistent.
 */
class DocumentRevocationIntegrationTest extends DocumentApiTestBase {

    @Autowired RedisConnectionFactory redisFactory;
    @Autowired RevocationPublisher publisher;
    @Autowired PlatformTransactionManager txm;

    private final ExecutorService pool = Executors.newFixedThreadPool(8);
    RevocationCapture capture;
    Actor owner;
    Actor admin;
    Actor editor;
    Actor editor2;
    UUID ws;

    @BeforeEach
    void setUp() {
        owner = actor();
        admin = actor();
        editor = actor();
        editor2 = actor();
        ws = newWorkspace(owner, "Revocation");
        addMember(ws, admin, "ADMIN");
        addMember(ws, editor, "EDITOR");
        addMember(ws, editor2, "EDITOR");
        capture = new RevocationCapture(redisFactory);
    }

    @AfterEach
    void tearDown() throws Exception {
        capture.close();
        pool.shutdownNow();
    }

    private Map<String, Object> only(String scope) {
        List<Map<String, Object>> got = capture.awaitAtLeast(1);
        assertThat(got).as("events").hasSize(1);
        assertThat(got.get(0)).containsEntry("scope", scope).containsEntry("workspaceId", ws.toString());
        Map<String, Object> e = got.get(0);
        capture.clear();
        return e;
    }

    @Test
    void sharingChangesPublishAfterCommit() {
        UUID doc = createPrivate(editor, ws, null, "Doc");
        capture.clear();

        grant(editor, ws, doc, editor2, "EDIT");
        assertThat(only("GRANT")).containsEntry("documentId", doc.toString()).containsEntry("userId", editor2.id().toString());
        grant(editor, ws, doc, editor2, "VIEW"); // a lowered grant: open sessions must drop to read-only
        assertThat(only("GRANT")).containsEntry("userId", editor2.id().toString());
        revoke(editor, ws, doc, editor2);
        assertThat(only("GRANT")).containsEntry("documentId", doc.toString());

        setVisibility(editor, ws, doc, "WORKSPACE", dbVersion(doc));
        assertThat(only("DOCUMENT")).containsEntry("documentIds", List.of(doc.toString()));
        transfer(editor, ws, doc, editor2.id(), null);
        assertThat(only("DOCUMENT")).containsEntry("documentIds", List.of(doc.toString()));

        UUID child = create(editor2, ws, doc, "Child");
        capture.clear();
        editor2.post(doc(ws, doc) + "/trash", null);
        assertThat(only("DOCUMENT")).containsEntry("documentIds", List.of(doc.toString(), child.toString()));
        editor2.delete(doc(ws, doc), null);
        assertThat(only("DOCUMENT")).containsEntry("documentIds", List.of(doc.toString(), child.toString()));
    }

    @Test
    void membershipAndWorkspaceChangesPublish() {
        changeRole(owner, ws, editor, "VIEWER");
        assertThat(only("MEMBER")).containsEntry("userId", editor.id().toString());
        removeMember(owner, ws, editor);
        assertThat(only("MEMBER")).containsEntry("userId", editor.id().toString());
        editor2.post("/api/v1/workspaces/" + ws + "/leave", null);
        assertThat(only("MEMBER")).containsEntry("userId", editor2.id().toString());
        owner.post("/api/v1/workspaces/" + ws + "/archive", null);
        assertThat(only("WORKSPACE")).doesNotContainKey("userId");
    }

    @Test
    void refusedOrRolledBackChangesPublishNothing() {
        UUID doc = createPrivate(editor, ws, null, "Doc");
        capture.clear();
        // Refused before anything changed.
        assertThat(code(grant(editor2, ws, doc, admin, "VIEW"))).isEqualTo("DOCUMENT_NOT_FOUND");
        assertThat(code(setVisibility(editor, ws, doc, "WORKSPACE", dbVersion(doc) + 1))).isEqualTo("VERSION_CONFLICT");
        assertThat(code(transfer(admin, ws, doc, admin.id(), null))).isEqualTo("DOCUMENT_FORBIDDEN");
        // Published inside a transaction that then rolls back.
        new TransactionTemplate(txm).executeWithoutResult(s -> {
            publisher.documents(ws, List.of(doc));
            s.setRollbackOnly();
        });
        assertThat(capture.awaitAtLeast(1)).isEmpty();
        // The same call committed is delivered.
        new TransactionTemplate(txm).executeWithoutResult(s -> publisher.documents(ws, List.of(doc)));
        assertThat(capture.awaitAtLeast(1)).hasSize(1);
    }

    // ---- concurrency ----------------------------------------------------------------------------

    private List<Res> together(List<Supplier<Res>> calls) throws Exception {
        CyclicBarrier start = new CyclicBarrier(calls.size());
        List<Future<Res>> futures = new ArrayList<>();
        for (Supplier<Res> call : calls) {
            futures.add(pool.submit(() -> {
                start.await(10, TimeUnit.SECONDS);
                return call.get();
            }));
        }
        List<Res> out = new ArrayList<>();
        for (Future<Res> f : futures) out.add(f.get(60, TimeUnit.SECONDS));
        return out;
    }

    private Actor twin(Actor a) {
        return new Actor(a.id(), a.email(), a.username(), a.token(), client());
    }

    @Test
    void concurrentGrantsToOneMemberLeaveOneConsistentRow() throws Exception {
        for (int round = 0; round < 5; round++) {
            UUID doc = createPrivate(editor, ws, null, "R" + round);
            Actor a = twin(editor);
            Actor b = twin(editor);
            Actor c = twin(editor);
            List<Res> r = together(List.of(() -> grant(a, ws, doc, editor2, "VIEW"),
                    () -> grant(b, ws, doc, editor2, "EDIT"), () -> grant(c, ws, doc, editor2, "COMMENT")));
            assertThat(r).allSatisfy(x -> assertThat(x.status()).as("%s", x.body()).isEqualTo(200));
            assertThat(grantRows(doc)).isEqualTo(1);
            String stored = jdbc.queryForObject("select access from document_permissions where document_id = ?",
                    String.class, doc);
            assertThat(editor2.get(doc(ws, doc)).str("access")).isEqualTo(stored);
        }
        assertThat(auditCount(ws, "document.access_granted")).isEqualTo(5);
    }

    @Test
    void aGrantRacingTheMembersRemovalNeverOutlivesTheMembership() throws Exception {
        for (int round = 0; round < 5; round++) {
            Actor leaver = actor();
            addMember(ws, leaver, "EDITOR");
            UUID doc = createPrivate(editor, ws, null, "R" + round);
            List<Res> r = together(List.of(() -> grant(editor, ws, doc, leaver, "EDIT"),
                    () -> removeMember(owner, ws, leaver)));
            assertThat(r.get(1).status()).isEqualTo(204);
            assertThat(r.get(0).status()).as("%s", r.get(0).body()).isIn(200, 400);
            assertThat(jdbc.queryForObject("select count(*) from document_permissions where user_id = ?", Integer.class,
                    leaver.id())).as("round %d", round).isZero();
        }
    }

    @Test
    void goingPrivateWhileAnAdminSharesLeavesNoAdminGrant() throws Exception {
        for (int round = 0; round < 5; round++) {
            UUID doc = create(editor, ws, null, "R" + round);
            long v = dbVersion(doc);
            List<Res> r = together(List.of(() -> setVisibility(editor, ws, doc, "PRIVATE", v),
                    () -> grant(admin, ws, doc, editor2, "EDIT")));
            assertThat(r.get(0).status()).isEqualTo(200);
            // Whichever ran first, a private page never keeps a grant its owner didn't give.
            assertThat(jdbc.queryForObject("select count(*) from document_permissions g join documents d on d.id ="
                    + " g.document_id where d.id = ? and g.granted_by <> d.owner_id", Integer.class, doc)).isZero();
            assertThat(code(editor2.get(doc(ws, doc)))).isEqualTo("DOCUMENT_NOT_FOUND");
        }
    }

    @Test
    void grantAndRevokeRacingEndConsistently() throws Exception {
        for (int round = 0; round < 5; round++) {
            UUID doc = createPrivate(editor, ws, null, "R" + round);
            grant(editor, ws, doc, editor2, "VIEW");
            Actor a = twin(editor);
            together(List.of(() -> grant(a, ws, doc, editor2, "EDIT"), () -> revoke(editor, ws, doc, editor2)));
            int rows = grantRows(doc);
            assertThat(rows).isBetween(0, 1);
            assertThat(editor2.get(doc(ws, doc)).status()).isEqualTo(rows == 1 ? 200 : 404);
        }
    }

    @Test
    void twoAdminsTransferingAtOnceOneWins() throws Exception {
        UUID doc = createPrivate(editor, ws, null, "Contested");
        long v = dbVersion(doc);
        List<Res> r = together(List.of(
                () -> owner.post(doc(ws, doc) + "/transfer-owner", body("newOwnerId", editor2.id(), "version", v)),
                () -> admin.post(doc(ws, doc) + "/transfer-owner", body("newOwnerId", owner.id(), "version", v))));
        assertThat(r.stream().map(Res::status).sorted().toList()).containsExactly(200, 409);
        assertThat(r.stream().filter(x -> x.status() == 409).map(this::code)).containsExactly("VERSION_CONFLICT");
        assertThat(auditCount(ws, "document.owner_transferred")).isEqualTo(1);
    }
}
