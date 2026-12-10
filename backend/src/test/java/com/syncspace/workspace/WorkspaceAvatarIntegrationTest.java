package com.syncspace.workspace;

import static org.assertj.core.api.Assertions.assertThat;

import com.syncspace.file.storage.ObjectStorage;
import com.syncspace.support.AuthTestClient.Res;
import com.syncspace.workspace.service.WorkspaceAvatarService;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;

/** Presigned upload → validation → private, short-lived download; against a real MinIO. */
class WorkspaceAvatarIntegrationTest extends WorkspaceIntegrationTestBase {

    private static final HttpClient HTTP = HttpClient.newHttpClient();

    @Autowired
    ObjectStorage storage;

    @Autowired
    WorkspaceAvatarService avatars;

    static byte[] fixture(String name) {
        try (InputStream in = WorkspaceAvatarIntegrationTest.class.getResourceAsStream("/images/" + name)) {
            return in.readAllBytes();
        } catch (IOException e) {
            throw new IllegalStateException(e);
        }
    }

    private Res start(Actor a, UUID ws, String type, long size) {
        return a.post("/api/v1/workspaces/" + ws + "/avatar/uploads", Map.of("contentType", type, "size", size));
    }

    @SuppressWarnings("unchecked")
    private static HttpResponse<byte[]> put(Res upload, byte[] data, String contentTypeOverride) throws Exception {
        Map<String, String> headers = (Map<String, String>) upload.body().get("headers");
        HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(upload.str("url")))
                .PUT(HttpRequest.BodyPublishers.ofByteArray(data));
        headers.forEach((k, v) -> b.header(k, contentTypeOverride != null && k.equalsIgnoreCase("Content-Type")
                ? contentTypeOverride : v));
        return HTTP.send(b.build(), HttpResponse.BodyHandlers.ofByteArray());
    }

    private static HttpResponse<byte[]> get(String url) throws Exception {
        return HTTP.send(HttpRequest.newBuilder(URI.create(url)).GET().build(), HttpResponse.BodyHandlers.ofByteArray());
    }

    private Res confirm(Actor a, UUID ws, Res upload) {
        return a.post("/api/v1/workspaces/" + ws + "/avatar/uploads/" + upload.str("uploadId") + "/confirm", null);
    }

    private String keyOf(Res upload) {
        return jdbc.queryForObject("select object_key from storage_uploads where id = ?", String.class,
                UUID.fromString(upload.str("uploadId")));
    }

    @Test
    void uploadValidateAndServeThroughShortLivedPrivateUrls() throws Exception {
        Actor a = actor();
        UUID ws = newWorkspace(a, "Avatar");
        for (String[] f : new String[][] {{"avatar.png", "image/png"}, {"avatar.jpg", "image/jpeg"},
                {"avatar-lossy.webp", "image/webp"}}) {
            byte[] data = fixture(f[0]);
            Res up = start(a, ws, f[1], data.length);
            assertThat(up.status()).isEqualTo(200);
            assertThat(up.str("method")).isEqualTo("PUT");
            assertThat(((Number) up.body().get("maxBytes")).longValue()).isEqualTo(1_048_576);
            String key = keyOf(up);
            assertThat(key).startsWith("ws/" + ws + "/avatar/").doesNotContain(f[0]);
            assertThat(put(up, data, null).statusCode()).isEqualTo(200);

            Res done = confirm(a, ws, up);
            assertThat(done.status()).as(String.valueOf(done.body())).isEqualTo(200);
            String url = done.str("avatarUrl");
            assertThat(url).contains("X-Amz-Signature").contains("X-Amz-Expires=600");
            HttpResponse<byte[]> img = get(url);
            assertThat(img.statusCode()).isEqualTo(200);
            assertThat(img.headers().firstValue("Content-Type")).contains(f[1]);
            assertThat(img.body()).isEqualTo(data);
            // The bucket is private: the same object without a signature is refused.
            assertThat(get(url.substring(0, url.indexOf('?'))).statusCode()).isEqualTo(403);
        }
        assertThat(auditCount(ws, "workspace.avatar_changed")).isEqualTo(3);
        // Replacing an avatar deletes the previous object.
        assertThat(jdbc.queryForObject("select count(*) from storage_uploads where workspace_id = ? and confirmed_at is not null",
                Integer.class, ws)).isEqualTo(3);
        String current = jdbc.queryForObject("select avatar_key from workspaces where id = ?", String.class, ws);
        jdbc.queryForList("select object_key from storage_uploads where workspace_id = ?", String.class, ws).stream()
                .filter(k -> !k.equals(current))
                .forEach(k -> assertThat(storage.head(k)).as("old avatar %s deleted", k).isEmpty());

        Res removed = a.delete("/api/v1/workspaces/" + ws + "/avatar", null);
        assertThat(removed.body().get("avatarUrl")).isNull();
        assertThat(storage.head(current)).isEmpty();
        assertThat(auditCount(ws, "workspace.avatar_removed")).isEqualTo(1);
    }

    @Test
    void contentIsValidatedNotTheDeclaredType() throws Exception {
        Actor a = actor();
        UUID ws = newWorkspace(a, "Spoof");
        // HTML/SVG bytes declared as PNG: uploaded fine, rejected on confirm and deleted.
        byte[] html = "<svg xmlns='http://www.w3.org/2000/svg' onload='alert(1)'/>".getBytes(StandardCharsets.UTF_8);
        Res up = start(a, ws, "image/png", html.length);
        String key = keyOf(up);
        assertThat(put(up, html, null).statusCode()).isEqualTo(200);
        Res r = confirm(a, ws, up);
        assertThat(r.status()).isEqualTo(422);
        assertThat(code(r)).isEqualTo("INVALID_IMAGE");
        assertThat(storage.head(key)).isEmpty();
        assertThat(confirm(a, ws, up).status()).as("upload record removed").isEqualTo(404);

        // A real JPEG declared as PNG is rejected too: type must match content.
        byte[] jpeg = fixture("avatar.jpg");
        Res up2 = start(a, ws, "image/png", jpeg.length);
        assertThat(put(up2, jpeg, null).statusCode()).isEqualTo(200);
        assertThat(code(confirm(a, ws, up2))).isEqualTo("INVALID_IMAGE");

        // Truncated WebP and too-small images are rejected.
        byte[] trunc = fixture("truncated.webp");
        Res up3 = start(a, ws, "image/webp", trunc.length);
        put(up3, trunc, null);
        assertThat(code(confirm(a, ws, up3))).isEqualTo("INVALID_IMAGE");
        byte[] tiny = fixture("tiny.png");
        Res up4 = start(a, ws, "image/png", tiny.length);
        put(up4, tiny, null);
        assertThat(code(confirm(a, ws, up4))).isEqualTo("INVALID_IMAGE");
        assertThat(jdbc.queryForObject("select avatar_key from workspaces where id = ?", String.class, ws)).isNull();
    }

    @Test
    void typeAndSizeLimitsAreEnforcedBeforeAndDuringUpload() throws Exception {
        Actor a = actor();
        UUID ws = newWorkspace(a, "Limits");
        assertThat(start(a, ws, "image/gif", 100).status()).isEqualTo(400);
        assertThat(start(a, ws, "image/svg+xml", 100).status()).isEqualTo(400);
        Res big = start(a, ws, "image/png", 1_048_577);
        assertThat(big.status()).isEqualTo(413);
        assertThat(code(big)).isEqualTo("FILE_TOO_LARGE");
        assertThat(start(a, ws, "image/png", 0).status()).isEqualTo(400);

        byte[] png = fixture("avatar.png");
        Res up = start(a, ws, "image/png", png.length);
        // The signature covers Content-Type and Content-Length: a different type or more bytes are refused by storage.
        assertThat(put(up, png, "text/html").statusCode()).isEqualTo(403);
        byte[] bigger = new byte[png.length + 2_000_000];
        System.arraycopy(png, 0, bigger, 0, png.length);
        assertThat(put(up, bigger, null).statusCode()).isNotEqualTo(200);
        assertThat(storage.head(keyOf(up))).isEmpty();
        Res notUploaded = confirm(a, ws, up);
        assertThat(notUploaded.status()).isEqualTo(409);
        assertThat(code(notUploaded)).isEqualTo("UPLOAD_INCOMPLETE");
    }

    @Test
    void uploadsAreBoundToTheirWorkspaceAndUploader() throws Exception {
        Actor owner = actor();
        Actor admin = actor();
        UUID ws = newWorkspace(owner, "Bound");
        UUID other = newWorkspace(owner, "Other");
        addMember(ws, admin, "ADMIN");
        byte[] png = fixture("avatar.png");
        Res up = start(owner, ws, "image/png", png.length);
        put(up, png, null);
        assertThat(confirm(owner, other, up).status()).as("other workspace").isEqualTo(404);
        assertThat(confirm(admin, ws, up).status()).as("other uploader").isEqualTo(404);
        assertThat(confirm(owner, ws, up).status()).isEqualTo(200);
        assertThat(confirm(owner, ws, up).status()).as("single use").isEqualTo(404);
    }

    @Test
    void presignedUrlsExpire() throws Exception {
        Actor a = actor();
        UUID ws = newWorkspace(a, "Expiry");
        String key = "ws/" + ws + "/avatar/expiry-test.png";
        var p = storage.presignUpload(key, "image/png", 3, Duration.ofSeconds(1));
        Thread.sleep(2_500);
        HttpResponse<byte[]> r = HTTP.send(HttpRequest.newBuilder(p.url()).header("Content-Type", "image/png")
                .PUT(HttpRequest.BodyPublishers.ofByteArray(new byte[] {1, 2, 3})).build(),
                HttpResponse.BodyHandlers.ofByteArray());
        assertThat(r.statusCode()).isEqualTo(403);
        assertThat(storage.head(key)).isEmpty();
    }

    @Test
    void abandonedUploadsAreSwept() throws Exception {
        Actor a = actor();
        UUID ws = newWorkspace(a, "Sweep");
        byte[] png = fixture("avatar.png");
        Res up = start(a, ws, "image/png", png.length);
        put(up, png, null);
        String key = keyOf(up);
        assertThat(storage.head(key)).isPresent();
        jdbc.update("update storage_uploads set expires_at = now() - interval '1 second' where id = ?",
                UUID.fromString(up.str("uploadId")));
        assertThat(avatars.sweepExpiredUploads()).isGreaterThanOrEqualTo(1);
        assertThat(storage.head(key)).isEmpty();
        assertThat(confirm(a, ws, up).status()).isEqualTo(404);
    }
}
