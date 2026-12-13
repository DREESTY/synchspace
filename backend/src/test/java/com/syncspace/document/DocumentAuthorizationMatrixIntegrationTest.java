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
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.function.Function;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

/**
 * Phase 4 M9: one matrix over every page-level endpoint (pages, sharing, templates, copies, files)
 * for a PRIVATE page, against every kind of caller. Whoever can't read the page gets the same 404
 * as for a page that doesn't exist, from every path, with nothing of the page in the answer and
 * nothing changed. Complements DocumentAuthorizationIntegrationTest (roles on workspace pages).
 */
class DocumentAuthorizationMatrixIntegrationTest extends DocumentApiTestBase {

    private static final HttpClient HTTP = HttpClient.newHttpClient();
    private static final byte[] PNG = fixture("/images/avatar.png");
    private static final String TITLE = "Quarterly secrets";
    private static final String FILE = "salaries-chart.png";

    Actor wsOwner;
    Actor admin;
    Actor pageOwner;
    Actor otherEditor;
    Actor grantedViewer;
    Actor outsider;
    UUID ws;
    UUID page;
    UUID file;

    static byte[] fixture(String path) {
        try (InputStream in = DocumentAuthorizationMatrixIntegrationTest.class.getResourceAsStream(path)) {
            return in.readAllBytes();
        } catch (IOException e) {
            throw new IllegalStateException(e);
        }
    }

    private static String atts(UUID ws, UUID doc) {
        return doc(ws, doc) + "/attachments";
    }

    @SuppressWarnings("unchecked")
    private UUID upload(Actor a, UUID ws, UUID doc) throws Exception {
        Res t = a.post(atts(ws, doc) + "/uploads", body("filename", FILE, "contentType", "image/png", "size", PNG.length));
        assertThat(t.status()).as("%s", t.body()).isEqualTo(200);
        HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(t.str("url")))
                .PUT(HttpRequest.BodyPublishers.ofByteArray(PNG));
        ((Map<String, String>) t.body().get("headers")).forEach(b::header);
        assertThat(HTTP.send(b.build(), HttpResponse.BodyHandlers.discarding()).statusCode()).isEqualTo(200);
        Res c = a.post(atts(ws, doc) + "/uploads/" + t.str("uploadId") + "/confirm", null);
        assertThat(c.status()).as("%s", c.body()).isEqualTo(201);
        return UUID.fromString(c.str("id"));
    }

    @BeforeEach
    void setUp() throws Exception {
        wsOwner = actor("Wanda Owner");
        admin = actor("Andy Admin");
        pageOwner = actor("Petra Pageowner");
        otherEditor = actor("Eli Editor");
        grantedViewer = actor("Vic Viewer");
        outsider = actor("Otto Outsider");
        ws = newWorkspace(wsOwner, "Matrix");
        addMember(ws, admin, "ADMIN");
        addMember(ws, pageOwner, "EDITOR");
        addMember(ws, otherEditor, "EDITOR");
        addMember(ws, grantedViewer, "VIEWER");
        page = createPrivate(pageOwner, ws, null, TITLE);
        file = upload(pageOwner, ws, page);
        assertThat(grant(pageOwner, ws, page, grantedViewer, "VIEW").status()).isEqualTo(200);
    }

    /** Every page-level request, by name; none of them may succeed for someone who can't read the page. */
    private Map<String, Function<Actor, Res>> endpoints(UUID target) {
        long v = docVersion(pageOwner, ws, target);
        Map<String, Function<Actor, Res>> m = new LinkedHashMap<>();
        // reading
        m.put("GET page", a -> a.get(doc(ws, target)));
        m.put("GET children", a -> a.get(docs(ws) + "?parentId=" + target));
        m.put("GET access", a -> a.get(doc(ws, target) + "/access"));
        m.put("GET files", a -> a.get(atts(ws, target)));
        m.put("GET file", a -> a.get(atts(ws, target) + "/" + file));
        m.put("GET file link", a -> a.get(atts(ws, target) + "/" + file + "/url"));
        m.put("POST visit", a -> a.post(doc(ws, target) + "/visits", null));
        // content leaving the page
        m.put("duplicate", a -> a.post(docs(ws), body("duplicateOf", target)));
        m.put("use as template", a -> a.post(docs(ws), body("templateId", target)));
        m.put("save as template", a -> a.post(doc(ws, target) + "/save-as-template", body("title", "Mine now")));
        m.put("create child", a -> a.post(docs(ws), body("parentId", target, "title", "child")));
        // changing it
        m.put("PATCH", a -> a.patch(doc(ws, target), body("title", "renamed", "version", v)));
        m.put("move", a -> a.post(doc(ws, target) + "/move", body("version", v)));
        m.put("visibility", a -> a.patch(doc(ws, target) + "/visibility", body("visibility", "WORKSPACE", "version", v)));
        m.put("grant self", a -> a.call(org.springframework.http.HttpMethod.PUT,
                doc(ws, target) + "/access/" + a.id(), body("access", "EDIT")));
        m.put("revoke grant", a -> a.delete(doc(ws, target) + "/access/" + grantedViewer.id(), null));
        m.put("upload", a -> a.post(atts(ws, target) + "/uploads",
                body("filename", "x.png", "contentType", "image/png", "size", PNG.length)));
        m.put("delete file", a -> a.delete(atts(ws, target) + "/" + file, null));
        return m;
    }

    private record State(int documents, int attachments, int grants, int uploads, String title, String visibility) {}

    private State state() {
        return new State(
                jdbc.queryForObject("select count(*) from documents where workspace_id = ?", Integer.class, ws),
                jdbc.queryForObject("select count(*) from attachments where workspace_id = ?", Integer.class, ws),
                grantRows(page),
                jdbc.queryForObject("select count(*) from storage_uploads where workspace_id = ?", Integer.class, ws),
                jdbc.queryForObject("select title from documents where id = ?", String.class, page),
                jdbc.queryForObject("select visibility from documents where id = ?", String.class, page));
    }

    @Test
    void whoeverCannotReadAPrivatePageGetsTheSame404FromEveryPathAndChangesNothing() {
        // The page owner also keeps a private template made from it.
        Res tpl = pageOwner.post(doc(ws, page) + "/save-as-template", body("title", TITLE + " template"));
        assertThat(tpl.status()).as("%s", tpl.body()).isEqualTo(201);
        String template = tpl.str("id");
        assertThat(tpl.str("visibility")).isEqualTo("PRIVATE");
        State before = state();
        Map<String, Object> missing = without(wsOwner.get(doc(ws, Ids.newId())).body());
        for (Actor a : List.of(wsOwner, admin, otherEditor)) {
            endpoints(page).forEach((name, call) -> {
                Res r = call.apply(a);
                assertThat(r.status()).as("%s by %s: %s", name, a.email(), r.body()).isEqualTo(404);
                String text = String.valueOf(r.body());
                assertThat(text).as(name).doesNotContain(TITLE).doesNotContain(FILE);
                if (name.equals("GET page")) assertThat(without(r.body())).isEqualTo(missing);
            });
        }
        // Nor does it, or the private template made from it, appear in a list they can open: the page
        // tree (top level), recent pages, templates. Admins see it only in the private-pages list.
        for (Actor a : List.of(wsOwner, admin, otherEditor)) {
            for (String list : List.of(docs(ws), docs(ws) + "/recent", "/api/v1/workspaces/" + ws + "/templates")) {
                Res r = a.get(list);
                assertThat(r.status()).as("%s by %s", list, a.email()).isEqualTo(200);
                assertThat(String.valueOf(r.body())).as("%s by %s", list, a.email())
                        .doesNotContain(page.toString()).doesNotContain(template)
                        .doesNotContain(TITLE).doesNotContain(FILE);
            }
        }
        // Not a member at all: the workspace itself is a 404.
        endpoints(page).forEach((name, call) -> {
            Res r = call.apply(outsider);
            assertThat(r.status()).as("%s by an outsider", name).isEqualTo(404);
            assertThat(String.valueOf(r.body())).doesNotContain(TITLE).doesNotContain(FILE);
        });
        assertThat(state()).isEqualTo(before);
    }

    @Test
    void aViewGrantReadsTheFilesButChangesNothingAndCopiesNothingOut() {
        State before = state();
        Map<String, Function<Actor, Res>> all = endpoints(page);
        for (String read : List.of("GET page", "GET children", "GET access", "GET files", "GET file", "GET file link")) {
            assertThat(all.get(read).apply(grantedViewer).status()).as(read).isEqualTo(200);
        }
        assertThat(all.get("POST visit").apply(grantedViewer).status()).isEqualTo(204);
        // A workspace VIEWER creates nothing, so copies and templates are refused (403, the page is readable).
        // Not a template: refused like any id that isn't one, for everybody (the owner included).
        assertThat(all.get("use as template").apply(grantedViewer).status()).isEqualTo(404);
        assertThat(all.get("use as template").apply(pageOwner).status()).isEqualTo(404);
        for (String write : List.of("duplicate", "save as template", "create child", "PATCH", "move",
                "visibility", "grant self", "revoke grant", "upload", "delete file")) {
            Res r = all.get(write).apply(grantedViewer);
            assertThat(r.status()).as("%s: %s", write, r.body()).isEqualTo(403);
        }
        assertThat(state()).isEqualTo(before);
    }

    @Test
    void itsOwnerCanDoAllOfIt() {
        Map<String, Function<Actor, Res>> all = endpoints(page);
        for (String ok : List.of("GET page", "GET access", "GET files", "GET file", "GET file link")) {
            assertThat(all.get(ok).apply(pageOwner).status()).as(ok).isEqualTo(200);
        }
        assertThat(all.get("duplicate").apply(pageOwner).status()).isEqualTo(201);
        assertThat(all.get("save as template").apply(pageOwner).status()).isEqualTo(201);
        // The copies are the owner's own private pages; the viewer's grant was not copied.
        List<UUID> copies = jdbc.queryForList(
                "select id from documents where workspace_id = ? and id <> ? and created_by = ?", UUID.class, ws, page,
                pageOwner.id());
        assertThat(copies).hasSize(2);
        for (UUID c : copies) {
            assertThat(grantRows(c)).isZero();
            assertThat(grantedViewer.get(doc(ws, c)).status()).isEqualTo(404);
            assertThat(admin.get(doc(ws, c)).status()).isEqualTo(404);
        }
    }

    private static Map<String, Object> without(Map<String, Object> problem) {
        Map<String, Object> m = new LinkedHashMap<>(problem);
        m.remove("traceId");
        m.remove("instance");
        return m;
    }
}
