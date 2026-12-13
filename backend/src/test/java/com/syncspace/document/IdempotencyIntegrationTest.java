package com.syncspace.document;

import static org.assertj.core.api.Assertions.assertThat;

import com.syncspace.common.id.Ids;
import com.syncspace.support.AuthTestClient.Res;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

/**
 * What repeating a request does, endpoint by endpoint: every row of API_DOCUMENTATION.md
 * "Retries and idempotency" (Phase 4 M9). There is no Idempotency-Key header; each endpoint is
 * safe to retry, or reports the repeat, in its own way. Rows tested elsewhere: create with an id
 * (DocumentApiIntegrationTest.createWithAClientIdIsIdempotentForItsCreatorOnly), a repeated
 * duplicate (TemplateIntegrationTest.repeatingADuplicateWithTheSameIdIsSafeAndCopiesFilesOnce),
 * repeated and concurrent confirms (AttachmentIntegrationTest.aRepeatedOrConcurrentConfirmRecordsOneAttachment),
 * collaboration resends (collab consistency.test.ts) and the refresh retry window (Phase 2 auth tests).
 */
class IdempotencyIntegrationTest extends DocumentApiTestBase {

    private static final HttpClient HTTP = HttpClient.newHttpClient();
    private static final byte[] PNG = fixture("/images/avatar.png");

    Actor owner;
    Actor member;
    UUID ws;

    static byte[] fixture(String path) {
        try (InputStream in = IdempotencyIntegrationTest.class.getResourceAsStream(path)) {
            return in.readAllBytes();
        } catch (IOException e) {
            throw new IllegalStateException(e);
        }
    }

    private static String atts(UUID ws, UUID doc) {
        return doc(ws, doc) + "/attachments";
    }

    @SuppressWarnings("unchecked")
    private Res uploadTicket(Actor a, UUID doc) throws Exception {
        Res t = a.post(atts(ws, doc) + "/uploads", body("filename", "a.png", "contentType", "image/png", "size", PNG.length));
        assertThat(t.status()).as("%s", t.body()).isEqualTo(200);
        HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(t.str("url")))
                .PUT(HttpRequest.BodyPublishers.ofByteArray(PNG));
        ((Map<String, String>) t.body().get("headers")).forEach(b::header);
        assertThat(HTTP.send(b.build(), HttpResponse.BodyHandlers.discarding()).statusCode()).isEqualTo(200);
        return t;
    }

    private UUID upload(Actor a, UUID doc) throws Exception {
        Res t = uploadTicket(a, doc);
        Res c = a.post(atts(ws, doc) + "/uploads/" + t.str("uploadId") + "/confirm", null);
        assertThat(c.status()).as("%s", c.body()).isEqualTo(201);
        return UUID.fromString(c.str("id"));
    }

    private int count(String sql, Object... args) {
        return jdbc.queryForObject(sql, Integer.class, args);
    }

    @BeforeEach
    void setUp() {
        owner = actor("Ida Owner");
        member = actor("Max Member");
        ws = newWorkspace(owner, "Retries");
        addMember(ws, member, "EDITOR");
    }

    @Test
    void createWithAnIdAfterTheFirstResponseWasLost() {
        UUID id = Ids.newId();
        Res first = owner.post(docs(ws), body("id", id, "title", "Plan"));
        assertThat(first.status()).isEqualTo(201);
        // Renamed in between: the repeat answers with the page as it is now and creates nothing.
        assertThat(owner.patch(doc(ws, id), body("title", "Plan v2", "version", docVersion(owner, ws, id))).status())
                .isEqualTo(200);
        Res again = owner.post(docs(ws), body("id", id, "title", "Plan"));
        assertThat(again.status()).isEqualTo(200);
        assertThat(again.str("title")).isEqualTo("Plan v2");
        assertThat(count("select count(*) from documents where workspace_id = ?", ws)).isEqualTo(1);
        assertThat(auditCount(ws, "document.created")).isEqualTo(1);

        // Someone else, or the same id after trashing: refused, never a second page.
        assertThat(code(member.post(docs(ws), body("id", id, "title", "Mine")))).isEqualTo("DOCUMENT_ID_CONFLICT");
        assertThat(owner.post(doc(ws, id) + "/trash", null).status()).isEqualTo(204);
        assertThat(code(owner.post(docs(ws), body("id", id, "title", "Plan")))).isEqualTo("DOCUMENT_IN_TRASH");
        // Without an id, a repeat is another page (documented).
        assertThat(owner.post(docs(ws), body("title", "No id")).status()).isEqualTo(201);
        assertThat(owner.post(docs(ws), body("title", "No id")).status()).isEqualTo(201);
        assertThat(count("select count(*) from documents where workspace_id = ? and title = 'No id'", ws)).isEqualTo(2);
    }

    @Test
    void twoConcurrentDuplicatesWithOneIdMakeOnePageAndTheLosersFileCopiesAreDeleted() throws Exception {
        UUID source = create(owner, ws, null, "Source");
        upload(owner, source);
        upload(owner, source);
        long filesBefore = count("select count(*) from attachments where workspace_id = ?", ws);
        UUID id = Ids.newId();
        int n = 4;
        ExecutorService pool = Executors.newFixedThreadPool(n);
        CountDownLatch go = new CountDownLatch(1);
        List<Future<Res>> results = new ArrayList<>();
        try {
            for (int i = 0; i < n; i++) {
                Callable<Res> call = () -> {
                    go.await();
                    return owner.post(docs(ws), body("id", id, "duplicateOf", source));
                };
                results.add(pool.submit(call));
            }
            go.countDown();
            int created = 0;
            for (Future<Res> f : results) {
                Res r = f.get();
                assertThat(r.status()).as("%s", r.body()).isIn(200, 201);
                if (r.status() == 201) created++;
                assertThat(r.str("id")).isEqualTo(id.toString());
            }
            assertThat(created).isEqualTo(1);
        } finally {
            pool.shutdownNow();
        }
        assertThat(count("select count(*) from documents where id = ?", id)).isEqualTo(1);
        // Exactly one set of copied files survives; every object of a loser is queued for deletion.
        assertThat(count("select count(*) from attachments where document_id = ?", id)).isEqualTo(2);
        assertThat(count("select count(*) from attachments where workspace_id = ?", ws)).isEqualTo(filesBefore + 2);
        assertThat(count("""
                select count(*) from attachments a
                where a.workspace_id = ? and exists (select 1 from storage_deletions d where d.object_key = a.object_key)
                """, ws)).as("no live attachment is queued for deletion").isZero();
        assertThat(auditCount(ws, "document.created")).isEqualTo(2); // the source and one copy
    }

    @Test
    void saveAsTemplateWithAnIdIsSafeToRepeat() {
        UUID page = create(owner, ws, null, "Weekly");
        UUID id = Ids.newId();
        Res first = owner.post(doc(ws, page) + "/save-as-template", body("id", id, "title", "Weekly template"));
        assertThat(first.status()).isEqualTo(201);
        Res again = owner.post(doc(ws, page) + "/save-as-template", body("id", id, "title", "Weekly template"));
        assertThat(again.status()).isEqualTo(200);
        assertThat(again.str("id")).isEqualTo(id.toString());
        assertThat(count("select count(*) from documents where workspace_id = ? and is_template", ws)).isEqualTo(1);
        assertThat(code(member.post(doc(ws, page) + "/save-as-template", body("id", id)))).isEqualTo("DOCUMENT_ID_CONFLICT");
    }

    @Test
    void versionedChangesReportARepeatAsAVersionConflict() {
        UUID page = create(owner, ws, null, "Notes");
        UUID parent = create(owner, ws, null, "Parent");
        long v = docVersion(owner, ws, page);
        assertThat(owner.patch(doc(ws, page), body("title", "Notes 2", "version", v)).status()).isEqualTo(200);
        assertThat(code(owner.patch(doc(ws, page), body("title", "Notes 2", "version", v)))).isEqualTo("VERSION_CONFLICT");

        v = docVersion(owner, ws, page);
        assertThat(move(owner, ws, page, parent, null, null).status()).isEqualTo(200);
        Res repeatMove = owner.post(doc(ws, page) + "/move", body("parentId", parent, "version", v));
        assertThat(code(repeatMove)).isEqualTo("VERSION_CONFLICT");

        v = docVersion(owner, ws, page);
        assertThat(setVisibility(owner, ws, page, "PRIVATE", v).status()).isEqualTo(200);
        assertThat(code(setVisibility(owner, ws, page, "PRIVATE", v))).isEqualTo("VERSION_CONFLICT");
        // The visibility it already has, with the current version: nothing changes, nothing is audited.
        long current = docVersion(owner, ws, page);
        int audited = auditCount(ws, "document.visibility_changed");
        assertThat(setVisibility(owner, ws, page, "PRIVATE", current).status()).isEqualTo(200);
        assertThat(docVersion(owner, ws, page)).isEqualTo(current);
        assertThat(auditCount(ws, "document.visibility_changed")).isEqualTo(audited);

        // Handing over a workspace page: the repeat is a version conflict.
        UUID open = create(owner, ws, null, "Open");
        v = docVersion(owner, ws, open);
        Res t1 = owner.post(doc(ws, open) + "/transfer-owner", body("newOwnerId", member.id(), "version", v));
        assertThat(t1.status()).as("%s", t1.body()).isEqualTo(200);
        assertThat(code(owner.post(doc(ws, open) + "/transfer-owner", body("newOwnerId", member.id(), "version", v))))
                .isEqualTo("VERSION_CONFLICT");
        // A private page too: the workspace owner may still hand pages over, so the repeat is a conflict.
        v = docVersion(owner, ws, page);
        assertThat(owner.post(doc(ws, page) + "/transfer-owner", body("newOwnerId", member.id(), "version", v)).status())
                .isEqualTo(200);
        assertThat(code(owner.post(doc(ws, page) + "/transfer-owner", body("newOwnerId", member.id(), "version", v))))
                .isEqualTo("VERSION_CONFLICT");
        assertThat(auditCount(ws, "document.owner_transferred")).isEqualTo(2);
    }

    @Test
    void trashRestoreAndPurgeReportARepeat() {
        UUID page = create(owner, ws, null, "Old");
        assertThat(owner.post(doc(ws, page) + "/trash", null).status()).isEqualTo(204);
        assertThat(code(owner.post(doc(ws, page) + "/trash", null))).isEqualTo("DOCUMENT_IN_TRASH");
        assertThat(owner.post(doc(ws, page) + "/restore", null).status()).isEqualTo(204);
        assertThat(code(owner.post(doc(ws, page) + "/restore", null))).isEqualTo("DOCUMENT_NOT_IN_TRASH");
        assertThat(owner.post(doc(ws, page) + "/trash", null).status()).isEqualTo(204);
        assertThat(owner.delete(doc(ws, page), null).status()).isEqualTo(204);
        Res again = owner.delete(doc(ws, page), null);
        assertThat(again.status()).isEqualTo(404);
        assertThat(code(again)).isEqualTo("DOCUMENT_NOT_FOUND");
        assertThat(auditCount(ws, "document.trashed")).isEqualTo(2);
        assertThat(auditCount(ws, "document.restored")).isEqualTo(1);
        assertThat(auditCount(ws, "document.purged")).isEqualTo(1);
    }

    @Test
    void visitsAndGrantsAreSafeToRepeat() {
        UUID page = createPrivate(owner, ws, null, "Shared later");
        for (int i = 0; i < 3; i++) assertThat(owner.post(doc(ws, page) + "/visits", null).status()).isEqualTo(204);
        assertThat(count("select count(*) from document_visits where document_id = ?", page)).isEqualTo(1);

        assertThat(grant(owner, ws, page, member, "EDIT").status()).isEqualTo(200);
        int audited = auditCount(ws, "document.access_granted") + auditCount(ws, "document.access_changed");
        assertThat(grant(owner, ws, page, member, "EDIT").status()).isEqualTo(200);
        assertThat(grantRows(page)).isEqualTo(1);
        assertThat(auditCount(ws, "document.access_granted") + auditCount(ws, "document.access_changed"))
                .as("the same level again is not audited").isEqualTo(audited);

        assertThat(revoke(owner, ws, page, member).status()).isEqualTo(200);
        assertThat(revoke(owner, ws, page, member).status()).isEqualTo(200);
        assertThat(grantRows(page)).isZero();
        assertThat(auditCount(ws, "document.access_revoked")).isEqualTo(1);
    }

    @Test
    void uploadsStartANewSlotEachTimeAndADeletedFileIsGone() throws Exception {
        UUID page = create(owner, ws, null, "Files");
        Res a = owner.post(atts(ws, page) + "/uploads", body("filename", "a.png", "contentType", "image/png", "size", 10));
        Res b = owner.post(atts(ws, page) + "/uploads", body("filename", "a.png", "contentType", "image/png", "size", 10));
        assertThat(a.status()).isEqualTo(200);
        assertThat(b.status()).isEqualTo(200);
        assertThat(a.str("uploadId")).isNotEqualTo(b.str("uploadId"));

        UUID att = upload(owner, page);
        assertThat(owner.delete(atts(ws, page) + "/" + att, null).status()).isEqualTo(204);
        Res again = owner.delete(atts(ws, page) + "/" + att, null);
        assertThat(again.status()).isEqualTo(404);
        assertThat(code(again)).isEqualTo("ATTACHMENT_NOT_FOUND");
        assertThat(auditCount(ws, "attachment.deleted")).isEqualTo(1);
    }

    @Test
    void workspaceCreateIsNotIdempotentUnlessGivenASlug() {
        Res one = owner.post("/api/v1/workspaces", Map.of("name", "Twin"));
        Res two = owner.post("/api/v1/workspaces", Map.of("name", "Twin"));
        assertThat(one.status()).isEqualTo(201);
        assertThat(two.status()).isEqualTo(201);
        assertThat(one.str("id")).isNotEqualTo(two.str("id"));
        String slug = "retry-" + Ids.newId().toString().substring(24);
        assertThat(owner.post("/api/v1/workspaces", Map.of("name", "Fixed", "slug", slug)).status()).isEqualTo(201);
        Res repeat = owner.post("/api/v1/workspaces", Map.of("name", "Fixed", "slug", slug));
        assertThat(repeat.status()).isEqualTo(409);
        assertThat(code(repeat)).isEqualTo("SLUG_TAKEN");
    }
}
