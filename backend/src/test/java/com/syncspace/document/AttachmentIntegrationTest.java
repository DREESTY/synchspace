package com.syncspace.document;

import static org.assertj.core.api.Assertions.assertThat;

import com.syncspace.document.attachment.AttachmentMaintenance;
import com.syncspace.file.storage.ObjectStorage;
import com.syncspace.support.AuthTestClient.Res;
import com.syncspace.workspace.service.WorkspaceAvatarService;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.URLDecoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;

/**
 * Document attachments end to end through the HTTP API, against real Postgres and MinIO: the upload
 * pipeline, validation by bytes, access (page access, private pages, revocation, trash), deletion
 * and the storage clean-up.
 */
class AttachmentIntegrationTest extends DocumentApiTestBase {

    private static final HttpClient HTTP = HttpClient.newHttpClient();

    @Autowired
    ObjectStorage storage;

    @Autowired
    AttachmentMaintenance maintenance;

    @Autowired
    WorkspaceAvatarService uploads;

    @Autowired
    Clock clock;

    static byte[] fixture(String path) {
        try (InputStream in = AttachmentIntegrationTest.class.getResourceAsStream(path)) {
            return in.readAllBytes();
        } catch (IOException e) {
            throw new IllegalStateException(e);
        }
    }

    static final byte[] PNG = fixture("/images/avatar.png");
    static final byte[] JPEG = fixture("/images/avatar.jpg");
    static final byte[] WEBP = fixture("/images/avatar-lossy.webp");
    static final byte[] PDF = fixture("/files/sample.pdf");

    // ---- helpers -------------------------------------------------------------------------------

    private static String atts(UUID ws, UUID doc) {
        return doc(ws, doc) + "/attachments";
    }

    private Res start(Actor a, UUID ws, UUID doc, String filename, String type, long size) {
        return a.post(atts(ws, doc) + "/uploads", body("filename", filename, "contentType", type, "size", size));
    }

    @SuppressWarnings("unchecked")
    private static HttpResponse<byte[]> put(Res ticket, byte[] data) throws Exception {
        Map<String, String> headers = (Map<String, String>) ticket.body().get("headers");
        HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(ticket.str("url")))
                .PUT(HttpRequest.BodyPublishers.ofByteArray(data));
        headers.forEach(b::header);
        return HTTP.send(b.build(), HttpResponse.BodyHandlers.ofByteArray());
    }

    private static HttpResponse<byte[]> get(String url) throws Exception {
        return HTTP.send(HttpRequest.newBuilder(URI.create(url)).GET().build(), HttpResponse.BodyHandlers.ofByteArray());
    }

    private Res confirm(Actor a, UUID ws, UUID doc, Res ticket) {
        return a.post(atts(ws, doc) + "/uploads/" + ticket.str("uploadId") + "/confirm", null);
    }

    private String keyOfUpload(Res ticket) {
        return jdbc.queryForObject("select object_key from storage_uploads where id = ?", String.class,
                UUID.fromString(ticket.str("uploadId")));
    }

    private String keyOf(UUID attachmentId) {
        return jdbc.queryForObject("select object_key from attachments where id = ?", String.class, attachmentId);
    }

    private int pendingUploads(Res ticket) {
        return jdbc.queryForObject("select count(*) from storage_uploads where id = ?", Integer.class,
                UUID.fromString(ticket.str("uploadId")));
    }

    /** Uploads and confirms; returns the attachment id. */
    private UUID upload(Actor a, UUID ws, UUID doc, String filename, String type, byte[] data) throws Exception {
        Res t = start(a, ws, doc, filename, type, data.length);
        assertThat(t.status()).as("%s", t.body()).isEqualTo(200);
        assertThat(put(t, data).statusCode()).isEqualTo(200);
        Res c = confirm(a, ws, doc, t);
        assertThat(c.status()).as("%s", c.body()).isEqualTo(201);
        return UUID.fromString(c.str("id"));
    }

    private Res link(Actor a, UUID ws, UUID doc, UUID att, String query) {
        return a.get(atts(ws, doc) + "/" + att + "/url" + query);
    }

    private boolean stored(String key) {
        return storage.head(key).isPresent();
    }

    // ---- upload and serving ----------------------------------------------------------------------

    @Test
    void imagesAndPdfsAreUploadedValidatedAndServedThroughShortLivedPrivateLinks() throws Exception {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Files");
        UUID page = create(owner, ws, null, "Report");

        Object[][] files = {{"diagram.png", "image/png", PNG, "IMAGE"}, {"photo.jpg", "image/jpeg", JPEG, "IMAGE"},
                {"photo.webp", "image/webp", WEBP, "IMAGE"}, {"Q3 report.pdf", "application/pdf", PDF, "PDF"}};
        for (Object[] f : files) {
            byte[] data = (byte[]) f[2];
            Res t = start(owner, ws, page, (String) f[0], (String) f[1], data.length);
            assertThat(t.status()).as("%s", t.body()).isEqualTo(200);
            assertThat(t.str("method")).isEqualTo("PUT");
            assertThat(((Number) t.body().get("maxBytes")).longValue()).isEqualTo(10_485_760);
            String key = keyOfUpload(t);
            assertThat(key).matches("ws/" + ws + "/att/[0-9a-f-]{36}").doesNotContain((String) f[0]);
            assertThat(put(t, data).statusCode()).isEqualTo(200);

            Res c = confirm(owner, ws, page, t);
            assertThat(c.status()).as("%s", c.body()).isEqualTo(201);
            assertThat(c.str("filename")).isEqualTo(f[0]);
            assertThat(c.str("mimeType")).isEqualTo(f[1]);
            assertThat(c.str("kind")).isEqualTo(f[3]);
            assertThat(((Number) c.body().get("sizeBytes")).longValue()).isEqualTo(data.length);
            assertThat(c.body().get("width")).isEqualTo("IMAGE".equals(f[3]) ? 64 : null);
            assertThat(c.str("uploaderId")).isEqualTo(owner.id().toString());
            assertThat(pendingUploads(t)).isZero();
            UUID id = UUID.fromString(c.str("id"));
            // Served from a key only the server writes; the upload key is gone (and queued as a backstop).
            assertThat(keyOf(id)).isNotEqualTo(key).matches("ws/" + ws + "/att/[0-9a-f-]{36}");
            assertThat(stored(key)).isFalse();
            assertThat(jdbc.queryForObject("select count(*) from storage_deletions where object_key = ?",
                    Integer.class, keyOf(id))).isZero();

            Res l = link(owner, ws, page, id, "");
            assertThat(l.status()).isEqualTo(200);
            assertThat(l.headers().getCacheControl()).contains("no-store");
            String url = l.str("url");
            assertThat(url).contains("X-Amz-Signature").contains("X-Amz-Expires=60");
            HttpResponse<byte[]> file = get(url);
            assertThat(file.statusCode()).isEqualTo(200);
            assertThat(file.body()).isEqualTo(data);
            assertThat(file.headers().firstValue("Content-Type")).contains((String) f[1]);
            String disposition = URLDecoder.decode(file.headers().firstValue("Content-Disposition").orElseThrow(),
                    StandardCharsets.UTF_8);
            // Images open inline; PDFs download unless asked to open.
            assertThat(disposition).startsWith("IMAGE".equals(f[3]) ? "inline" : "attachment");
            assertThat(disposition).contains((String) f[0]);
            // The bucket is private: the object without a signature is refused.
            assertThat(get(url.substring(0, url.indexOf('?'))).statusCode()).isEqualTo(403);
        }
        List<Map<String, Object>> list = items(owner.get(atts(ws, page)));
        assertThat(list).extracting(m -> m.get("filename"))
                .containsExactly("diagram.png", "photo.jpg", "photo.webp", "Q3 report.pdf");

        UUID pdf = UUID.fromString((String) list.get(3).get("id"));
        String inline = get(link(owner, ws, page, pdf, "?download=false").str("url"))
                .headers().firstValue("Content-Disposition").orElseThrow();
        assertThat(inline).startsWith("inline");
        String forced = get(link(owner, ws, page, UUID.fromString((String) list.get(0).get("id")), "?download=true")
                .str("url")).headers().firstValue("Content-Disposition").orElseThrow();
        assertThat(forced).startsWith("attachment");

        Res usage = owner.get("/api/v1/workspaces/" + ws + "/storage");
        assertThat(((Number) usage.body().get("usedBytes")).longValue())
                .isEqualTo(PNG.length + JPEG.length + WEBP.length + PDF.length);
        assertThat(((Number) usage.body().get("quotaBytes")).longValue()).isEqualTo(1_073_741_824L);
        assertThat(auditCount(ws, "attachment.uploaded")).isEqualTo(4);
        // The audit log (readable by admins) never carries file names.
        assertThat(jdbc.queryForObject("select count(*) from audit_logs where workspace_id = ? and action = "
                + "'attachment.uploaded' and metadata::text like '%report%'", Integer.class, ws)).isZero();
    }

    // ---- validation --------------------------------------------------------------------------------

    @Test
    void refusesUnsupportedTypesBeforeAnyUpload() {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Types");
        UUID page = create(owner, ws, null, "P");
        for (String type : List.of("image/svg+xml", "text/html", "image/gif", "application/zip",
                "application/octet-stream", "application/x-msdownload", "image/png; charset=x")) {
            Res r = start(owner, ws, page, "f", type, 100);
            assertThat(r.status()).as(type).isEqualTo(415);
            assertThat(code(r)).isEqualTo("UNSUPPORTED_FILE_TYPE");
        }
        assertThat(jdbc.queryForObject("select count(*) from storage_uploads where document_id = ?", Integer.class,
                page)).isZero();
    }

    @Test
    void refusesFilesWhoseBytesAreNotWhatTheyClaimAndDeletesThem() throws Exception {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Spoof");
        UUID page = create(owner, ws, null, "P");
        byte[] html = "<!doctype html><script>fetch('/api')</script>".getBytes(StandardCharsets.UTF_8);
        byte[] svg = "<svg xmlns='http://www.w3.org/2000/svg' onload='alert(1)'/>".getBytes(StandardCharsets.UTF_8);
        Object[][] cases = {
                {"cat.png", "image/png", html}, // HTML renamed .png
                {"cat.png", "image/png", svg}, // SVG claiming to be a PNG
                {"doc.pdf", "application/pdf", PNG}, // a real PNG declared as PDF
                {"pic.jpg", "image/jpeg", PNG}, // the wrong image type
                {"pic.png", "image/png", Arrays.copyOf(PNG, PNG.length / 2)}, // truncated image
                {"doc.pdf", "application/pdf", Arrays.copyOf(PDF, PDF.length - 20)}}; // no %%EOF
        for (Object[] c : cases) {
            byte[] data = (byte[]) c[2];
            Res t = start(owner, ws, page, (String) c[0], (String) c[1], data.length);
            String key = keyOfUpload(t);
            assertThat(put(t, data).statusCode()).isEqualTo(200);
            Res r = confirm(owner, ws, page, t);
            assertThat(r.status()).as("%s as %s: %s", c[0], c[1], r.body()).isEqualTo(422);
            assertThat(code(r)).isEqualTo("INVALID_FILE");
            assertThat(stored(key)).as("rejected object deleted").isFalse();
            assertThat(pendingUploads(t)).isZero();
        }
        assertThat(items(owner.get(atts(ws, page)))).isEmpty();
    }

    @Test
    void enforcesTheSizeLimitAndTheSignedLength() throws Exception {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Size");
        UUID page = create(owner, ws, null, "P");
        Res big = start(owner, ws, page, "huge.pdf", "application/pdf", 10_485_761);
        assertThat(big.status()).isEqualTo(413);
        assertThat(code(big)).isEqualTo("FILE_TOO_LARGE");
        assertThat(start(owner, ws, page, "zero.pdf", "application/pdf", 0).status()).isEqualTo(400);
        // The length is signed: storage refuses a body larger than declared.
        Res t = start(owner, ws, page, "small.png", "image/png", 10);
        assertThat(put(t, PNG).statusCode()).isGreaterThanOrEqualTo(400);
        assertThat(stored(keyOfUpload(t))).isFalse();
    }

    @Test
    void storesSanitisedNamesAndNeverUsesThemInKeys() throws Exception {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Names");
        UUID page = create(owner, ws, null, "P");
        Map<String, String> expected = Map.of(
                "../../../etc/passwd", "passwd.pdf",
                "..\\..\\boot.ini.pdf", "boot.ini.pdf",
                "invoice‮fdp.exe", "invoicefdp.exe.pdf",
                "<script>alert(1)</script>.pdf", "script.pdf"); // "/" ends a path segment
        for (var e : expected.entrySet()) {
            UUID id = upload(owner, ws, page, e.getKey(), "application/pdf", PDF);
            Res a = owner.get(atts(ws, page) + "/" + id);
            assertThat(a.str("filename")).isEqualTo(e.getValue());
            assertThat(keyOf(id)).matches("ws/" + ws + "/att/[0-9a-f-]{36}");
        }
    }

    // ---- access --------------------------------------------------------------------------------------

    @Test
    void viewAndCommentCanReadButOnlyEditAndOwnerCanUploadOrDelete() throws Exception {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Access");
        Actor viewer = actor(); // workspace VIEWER: VIEW on workspace pages
        Actor commenter = actor();
        Actor editor = actor();
        addMember(ws, viewer, "VIEWER");
        addMember(ws, commenter, "EDITOR");
        addMember(ws, editor, "EDITOR");
        UUID page = createPrivate(owner, ws, null, "Shared private page");
        assertThat(grant(owner, ws, page, viewer, "VIEW").status()).isEqualTo(200);
        assertThat(grant(owner, ws, page, commenter, "COMMENT").status()).isEqualTo(200);
        assertThat(grant(owner, ws, page, editor, "EDIT").status()).isEqualTo(200);
        UUID att = upload(owner, ws, page, "a.png", "image/png", PNG);

        for (Actor reader : List.of(viewer, commenter)) {
            assertThat(items(reader.get(atts(ws, page)))).hasSize(1);
            assertThat(link(reader, ws, page, att, "").status()).isEqualTo(200);
            Res up = start(reader, ws, page, "b.png", "image/png", PNG.length);
            assertThat(up.status()).isEqualTo(403);
            assertThat(code(up)).isEqualTo("DOCUMENT_FORBIDDEN");
            assertThat(reader.delete(atts(ws, page) + "/" + att, null).status()).isEqualTo(403);
        }
        UUID byEditor = upload(editor, ws, page, "e.pdf", "application/pdf", PDF);
        assertThat(editor.delete(atts(ws, page) + "/" + att, null).status()).isEqualTo(204);
        assertThat(owner.delete(atts(ws, page) + "/" + byEditor, null).status()).isEqualTo(204);
        assertThat(items(owner.get(atts(ws, page)))).isEmpty();
        assertThat(auditCount(ws, "document.action_denied")).isGreaterThanOrEqualTo(4);
    }

    @Test
    void privatePagesAndOtherWorkspacesStayIsolatedAdminsIncluded() throws Exception {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Isolation");
        Actor admin = actor();
        Actor member = actor();
        addMember(ws, admin, "ADMIN");
        addMember(ws, member, "EDITOR");
        UUID secret = createPrivate(member, ws, null, "Salary review");
        UUID att = upload(member, ws, secret, "salaries.pdf", "application/pdf", PDF);

        // The workspace owner and an admin get nothing from their role on someone's private page.
        for (Actor outsider : List.of(owner, admin)) {
            assertThat(outsider.get(atts(ws, secret)).status()).isEqualTo(404);
            assertThat(outsider.get(atts(ws, secret) + "/" + att).status()).isEqualTo(404);
            assertThat(link(outsider, ws, secret, att, "").status()).isEqualTo(404);
            assertThat(outsider.delete(atts(ws, secret) + "/" + att, null).status()).isEqualTo(404);
            assertThat(start(outsider, ws, secret, "x.pdf", "application/pdf", PDF.length).status()).isEqualTo(404);
        }

        // Addressed through a page the caller can read, an attachment of another page is not found.
        UUID open = create(owner, ws, null, "Open page");
        assertThat(owner.get(atts(ws, open) + "/" + att).status()).isEqualTo(404);
        assertThat(link(owner, ws, open, att, "").status()).isEqualTo(404);
        assertThat(owner.delete(atts(ws, open) + "/" + att, null).status()).isEqualTo(404);

        // Another workspace: neither its pages nor this attachment.
        Actor stranger = actor();
        UUID other = newWorkspace(stranger, "Elsewhere");
        UUID theirs = create(stranger, other, null, "Theirs");
        assertThat(link(stranger, other, theirs, att, "").status()).isEqualTo(404);
        assertThat(stranger.get(atts(ws, secret)).status()).isIn(403, 404);
        assertThat(link(stranger, ws, secret, att, "").status()).isIn(403, 404);
        assertThat(stored(keyOf(att))).isTrue();
    }

    @Test
    void revokingAccessStopsNewLinksAndRefusesAnUploadInProgress() throws Exception {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Revoke");
        Actor guest = actor();
        addMember(ws, guest, "EDITOR");
        UUID page = createPrivate(owner, ws, null, "Plans");
        assertThat(grant(owner, ws, page, guest, "EDIT").status()).isEqualTo(200);
        UUID att = upload(owner, ws, page, "plan.pdf", "application/pdf", PDF);
        assertThat(link(guest, ws, page, att, "").status()).isEqualTo(200);

        // An upload started while allowed, finished after the grant was revoked.
        Res t = start(guest, ws, page, "late.png", "image/png", PNG.length);
        String key = keyOfUpload(t);
        assertThat(put(t, PNG).statusCode()).isEqualTo(200);
        assertThat(revoke(owner, ws, page, guest).status()).isEqualTo(200);

        assertThat(link(guest, ws, page, att, "").status()).isEqualTo(404);
        assertThat(guest.get(atts(ws, page)).status()).isEqualTo(404);
        Res late = confirm(guest, ws, page, t);
        assertThat(late.status()).isEqualTo(404);
        assertThat(stored(key)).as("the refused upload's object is deleted").isFalse();
        assertThat(items(owner.get(atts(ws, page)))).hasSize(1);

        // Removed from the workspace: nothing either.
        assertThat(grant(owner, ws, page, guest, "VIEW").status()).isEqualTo(200);
        assertThat(link(guest, ws, page, att, "").status()).isEqualTo(200);
        assertThat(removeMember(owner, ws, guest).status()).isEqualTo(204);
        assertThat(link(guest, ws, page, att, "").status()).isIn(403, 404);
    }

    // ---- lifecycle ------------------------------------------------------------------------------------

    @Test
    void deletingAnAttachmentDeletesItsObject() throws Exception {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Delete");
        UUID page = create(owner, ws, null, "P");
        UUID att = upload(owner, ws, page, "a.png", "image/png", PNG);
        String key = keyOf(att);
        assertThat(owner.delete(atts(ws, page) + "/" + att, null).status()).isEqualTo(204);
        assertThat(owner.get(atts(ws, page) + "/" + att).status()).isEqualTo(404);
        assertThat(link(owner, ws, page, att, "").status()).isEqualTo(404);
        assertThat(stored(key)).isFalse();
        assertThat(jdbc.queryForObject("select count(*) from storage_deletions where object_key = ?", Integer.class,
                key)).isZero();
        assertThat(auditCount(ws, "attachment.deleted")).isEqualTo(1);
        assertThat(owner.delete(atts(ws, page) + "/" + att, null).status()).isEqualTo(404);
    }

    @Test
    void trashHidesAttachmentsRestoreBringsThemBackAndDeletingForGoodRemovesTheFiles() throws Exception {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Trash");
        UUID parent = create(owner, ws, null, "Parent");
        UUID child = create(owner, ws, parent, "Child");
        UUID a1 = upload(owner, ws, parent, "p.png", "image/png", PNG);
        UUID a2 = upload(owner, ws, child, "c.pdf", "application/pdf", PDF);
        String k1 = keyOf(a1);
        String k2 = keyOf(a2);

        assertThat(owner.post(doc(ws, parent) + "/trash", null).status()).isEqualTo(204);
        for (UUID[] pa : new UUID[][] {{parent, a1}, {child, a2}}) {
            assertThat(owner.get(atts(ws, pa[0])).status()).isEqualTo(404);
            assertThat(link(owner, ws, pa[0], pa[1], "").status()).isEqualTo(404);
            assertThat(start(owner, ws, pa[0], "x.png", "image/png", PNG.length).status()).isEqualTo(404);
        }
        assertThat(stored(k1)).isTrue(); // kept while restorable

        assertThat(owner.post(doc(ws, parent) + "/restore", null).status()).isEqualTo(204);
        assertThat(link(owner, ws, child, a2, "").status()).isEqualTo(200);

        assertThat(owner.post(doc(ws, parent) + "/trash", null).status()).isEqualTo(204);
        assertThat(owner.delete(doc(ws, parent), null).status()).isEqualTo(204);
        assertThat(jdbc.queryForObject("select count(*) from attachments where id in (?, ?)", Integer.class, a1, a2))
                .isZero();
        assertThat(jdbc.queryForList("select object_key from storage_deletions", String.class)).contains(k1, k2);
        maintenance.sweep();
        assertThat(stored(k1)).isFalse();
        assertThat(stored(k2)).isFalse();
    }

    @Test
    void theWorkspacePurgeQueuesEveryAttachmentObject() throws Exception {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Purge");
        UUID page = create(owner, ws, null, "P");
        UUID att = upload(owner, ws, page, "a.png", "image/png", PNG);
        String key = keyOf(att);
        // The same statement the workspace purge runs (WorkspaceMaintenance.purgeOne).
        jdbc.update("delete from documents where workspace_id = ?", ws);
        assertThat(jdbc.queryForList("select object_key from storage_deletions", String.class)).contains(key);
        maintenance.sweep();
        assertThat(stored(key)).isFalse();
    }

    // ---- failures and recovery ---------------------------------------------------------------------

    @Test
    void confirmingBeforeTheUploadFinishedCanBeRetried() throws Exception {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Retry");
        UUID page = create(owner, ws, null, "P");
        Res t = start(owner, ws, page, "a.png", "image/png", PNG.length);
        Res early = confirm(owner, ws, page, t);
        assertThat(early.status()).isEqualTo(409);
        assertThat(code(early)).isEqualTo("UPLOAD_INCOMPLETE");
        assertThat(pendingUploads(t)).isEqualTo(1);
        assertThat(put(t, PNG).statusCode()).isEqualTo(200);
        assertThat(confirm(owner, ws, page, t).status()).isEqualTo(201);
    }

    @Test
    void abandonedUploadsAreSweptWithTheirObjects() throws Exception {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Abandoned");
        UUID page = create(owner, ws, null, "P");
        Res t = start(owner, ws, page, "a.png", "image/png", PNG.length);
        String key = keyOfUpload(t);
        assertThat(put(t, PNG).statusCode()).isEqualTo(200);
        jdbc.update("update storage_uploads set expires_at = now() - interval '1 minute' where id = ?",
                UUID.fromString(t.str("uploadId")));
        uploads.sweepExpiredUploads();
        assertThat(stored(key)).isFalse();
        assertThat(pendingUploads(t)).isZero();
        assertThat(confirm(owner, ws, page, t).status()).isEqualTo(404);
    }

    @Test
    void anObjectThatCannotBeDeletedYetIsRetriedLater() {
        String key = "ws/" + UUID.randomUUID() + "/att/" + UUID.randomUUID();
        jdbc.update("insert into storage_deletions (object_key) values (?)", key);
        ObjectStorage failing = new ObjectStorage() {
            public PresignedUpload presignUpload(String k, String t, long l, Duration ttl) {
                throw new UnsupportedOperationException();
            }

            public URI presignDownload(String k, String t, String d, Duration ttl) {
                throw new UnsupportedOperationException();
            }

            public Optional<ObjectInfo> head(String k) {
                return Optional.empty();
            }

            public byte[] read(String k, long max) {
                throw new UnsupportedOperationException();
            }

            public void put(String k, byte[] d, String t) {
                throw new UnsupportedOperationException();
            }

            public void copy(String s, String t) {
                throw new UnsupportedOperationException();
            }

            public void delete(String k) {
                throw new IllegalStateException("storage down");
            }
        };
        new AttachmentMaintenance(jdbc, failing, clock).sweep();
        Map<String, Object> row = jdbc.queryForMap(
                "select attempts, next_try_at > now() as later from storage_deletions where object_key = ?", key);
        assertThat(row.get("attempts")).isEqualTo(1);
        assertThat(row.get("later")).isEqualTo(true);
        jdbc.update("update storage_deletions set next_try_at = now() where object_key = ?", key);
        maintenance.sweep(); // real storage: deleting a missing object succeeds
        assertThat(jdbc.queryForObject("select count(*) from storage_deletions where object_key = ?", Integer.class,
                key)).isZero();
    }

    // ---- replaying the upload URL ---------------------------------------------------------------------

    /** Bytes of exactly {@code length} that are not a valid file of any accepted type. */
    private static byte[] junk(int length) {
        byte[] b = new byte[length];
        byte[] html = "<!doctype html><script>alert(document.domain)</script>".getBytes(StandardCharsets.US_ASCII);
        Arrays.fill(b, (byte) ' ');
        System.arraycopy(html, 0, b, 0, Math.min(html.length, length));
        return b;
    }

    @Test
    void theUploadUrlCannotReplaceAFileAfterItWasValidated() throws Exception {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Replay");
        UUID page = create(owner, ws, null, "P");
        Res t = start(owner, ws, page, "a.png", "image/png", PNG.length);
        String uploadKey = keyOfUpload(t);
        assertThat(put(t, PNG).statusCode()).isEqualTo(200);
        Res c = confirm(owner, ws, page, t);
        assertThat(c.status()).isEqualTo(201);
        UUID att = UUID.fromString(c.str("id"));
        // The served object is one only the server can write, not the one the upload URL points at.
        assertThat(keyOf(att)).isNotEqualTo(uploadKey).matches("ws/" + ws + "/att/[0-9a-f-]{36}");

        // The presigned PUT still works for minutes: the uploader sends other bytes of the same length.
        put(t, junk(PNG.length));
        HttpResponse<byte[]> served = get(link(owner, ws, page, att, "").str("url"));
        assertThat(served.statusCode()).isEqualTo(200);
        assertThat(served.body()).as("the validated bytes, not the replayed ones").isEqualTo(PNG);
        assertThat(jdbc.queryForObject("select sha256 from attachments where id = ?", String.class, att))
                .isEqualTo(java.util.HexFormat.of().formatHex(
                        java.security.MessageDigest.getInstance("SHA-256").digest(PNG)));

        // Whatever lands at the upload key is deleted once the URL has expired.
        assertThat(jdbc.queryForObject("select count(*) from storage_deletions where object_key = ?", Integer.class,
                uploadKey)).isEqualTo(1);
        jdbc.update("update storage_deletions set next_try_at = now() where object_key = ?", uploadKey);
        maintenance.sweep();
        assertThat(stored(uploadKey)).isFalse();
        assertThat(stored(keyOf(att))).isTrue();
    }

    @Test
    void aRefusedUploadCannotLeaveAnUntrackedObjectBehind() throws Exception {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Orphans");
        UUID page = create(owner, ws, null, "P");
        Res t = start(owner, ws, page, "a.png", "image/png", PNG.length);
        String key = keyOfUpload(t);
        assertThat(put(t, junk(PNG.length)).statusCode()).isEqualTo(200);
        assertThat(confirm(owner, ws, page, t).status()).isEqualTo(422);
        // Re-sent after the refusal: no pending row is left to sweep it, so the key stays queued.
        assertThat(put(t, junk(PNG.length)).statusCode()).isEqualTo(200);
        assertThat(jdbc.queryForObject("select count(*) from storage_deletions where object_key = ? and next_try_at > now()",
                Integer.class, key)).isEqualTo(1);
        jdbc.update("update storage_deletions set next_try_at = now() where object_key = ?", key);
        maintenance.sweep();
        assertThat(stored(key)).isFalse();
    }

    // ---- concurrency ----------------------------------------------------------------------------------

    @Test
    void aRepeatedOrConcurrentConfirmRecordsOneAttachment() throws Exception {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Twice");
        UUID page = create(owner, ws, null, "P");
        Res t = start(owner, ws, page, "a.png", "image/png", PNG.length);
        assertThat(put(t, PNG).statusCode()).isEqualTo(200);
        List<Res> results = parallel(4, () -> confirm(owner, ws, page, t));
        assertThat(results).extracting(Res::status).containsOnly(200, 201).contains(201);
        assertThat(results.stream().filter(r -> r.status() == 201)).hasSize(1);
        assertThat(results).extracting(r -> r.str("id")).containsOnly(results.get(0).str("id"));
        assertThat(items(owner.get(atts(ws, page)))).hasSize(1);
        assertThat(confirm(owner, ws, page, t).status()).isEqualTo(200);
        // Confirms that lost the race deleted the copies they wrote; only the recorded one is kept,
        // and it is not in the deletion queue. Everything queued for this workspace is gone already.
        String kept = keyOf(UUID.fromString(results.get(0).str("id")));
        assertThat(stored(kept)).isTrue();
        List<String> queued = jdbc.queryForList("select object_key from storage_deletions where object_key like ?",
                String.class, "ws/" + ws + "/att/%");
        assertThat(queued).isNotEmpty().doesNotContain(kept);
        for (String k : queued) assertThat(stored(k)).as(k).isFalse();
    }

    @Test
    void concurrentUploadsCannotTogetherExceedTheQuota() throws Exception {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Quota");
        UUID page = create(owner, ws, null, "P");
        UUID filler = upload(owner, ws, page, "a.png", "image/png", PNG);
        // Pretend the workspace is almost full: 15 MB left.
        jdbc.update("update attachments set size_bytes = ? where id = ?", 1_073_741_824L - 15_728_640L - 0L, filler);
        List<Res> starts = parallel(4, () -> start(owner, ws, page, "b.pdf", "application/pdf", 9_000_000));
        assertThat(starts).extracting(Res::status).containsOnly(200, 413);
        assertThat(starts.stream().filter(r -> r.status() == 200)).hasSize(1);
        assertThat(starts.stream().filter(r -> r.status() == 413)).allMatch(r -> "QUOTA_EXCEEDED".equals(code(r)));
    }

    private static <T> List<T> parallel(int n, Callable<T> task) throws Exception {
        ExecutorService pool = Executors.newFixedThreadPool(n);
        try {
            CountDownLatch go = new CountDownLatch(1);
            List<Future<T>> futures = new ArrayList<>();
            for (int i = 0; i < n; i++) {
                futures.add(pool.submit(() -> {
                    go.await();
                    return task.call();
                }));
            }
            go.countDown();
            List<T> out = new ArrayList<>();
            for (Future<T> f : futures) out.add(f.get());
            return out;
        } finally {
            pool.shutdownNow();
        }
    }
}
