package com.syncspace.document;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.syncspace.common.error.ApiException;
import com.syncspace.common.id.Ids;
import com.syncspace.document.attachment.AttachmentService;
import com.syncspace.document.attachment.AttachmentService.CopiedFile;
import com.syncspace.document.domain.BuiltInTemplate;
import com.syncspace.file.storage.ObjectStorage;
import com.syncspace.support.AuthTestClient.Res;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpEntity;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpMethod;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Templates and duplication (Phase 4 M8) through the HTTP API, against real Postgres and MinIO:
 * built-in and workspace templates, "Save as template", duplicates, the files they copy (each copy
 * its own row and object; failures leave nothing behind; limits checked first), access and private
 * isolation, and the collab server's initial-content channel that re-checks access on first open.
 */
class TemplateIntegrationTest extends DocumentApiTestBase {

    private static final HttpClient HTTP = HttpClient.newHttpClient();
    private static final byte[] PNG = AttachmentIntegrationTest.PNG;
    private static final byte[] PDF = AttachmentIntegrationTest.PDF;

    @Autowired ObjectStorage storage;
    @Autowired AttachmentService attachments;
    @Autowired PlatformTransactionManager txManager;
    @Value("${syncspace.collab.service-token}") String serviceToken;

    Actor owner;
    Actor admin;
    Actor editor;
    Actor editor2;
    Actor viewer;
    UUID ws;

    @BeforeEach
    void setUp() {
        owner = actor("Tess Owner");
        admin = actor("Adam Admin");
        editor = actor("Edna Editor");
        editor2 = actor("Ezra Editor");
        viewer = actor("Vic Viewer");
        ws = newWorkspace(owner, "Templates");
        addMember(ws, admin, "ADMIN");
        addMember(ws, editor, "EDITOR");
        addMember(ws, editor2, "EDITOR");
        addMember(ws, viewer, "VIEWER");
    }

    // ---- helpers -------------------------------------------------------------------------------

    private static String templates(UUID ws) {
        return "/api/v1/workspaces/" + ws + "/templates";
    }

    private Res createFrom(Actor a, Object... kv) {
        return a.post(docs(ws), body(kv));
    }

    private Res saveAsTemplate(Actor a, UUID page, Object... kv) {
        return a.post(doc(ws, page) + "/save-as-template", body(kv));
    }

    @SuppressWarnings("unchecked")
    private static List<Map<String, Object>> list(Res r, String key) {
        return (List<Map<String, Object>>) r.body().get(key);
    }

    private List<String> workspaceTemplateTitles(Actor a) {
        Res r = a.get(templates(ws));
        assertThat(r.status()).isEqualTo(200);
        return list(r, "workspace").stream().map(m -> (String) m.get("title")).toList();
    }

    private Map<String, Object> source(UUID doc) {
        return jdbc.queryForMap("select content_source_type, content_source_id, content_source_key, is_template,"
                + " parent_id, visibility from documents where id = ?", doc);
    }

    @SuppressWarnings("unchecked")
    private UUID upload(Actor a, UUID page, String filename, String type, byte[] data) throws Exception {
        String atts = doc(ws, page) + "/attachments";
        Res t = a.post(atts + "/uploads", body("filename", filename, "contentType", type, "size", data.length));
        assertThat(t.status()).as("%s", t.body()).isEqualTo(200);
        Map<String, String> headers = (Map<String, String>) t.body().get("headers");
        HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(t.str("url")))
                .PUT(HttpRequest.BodyPublishers.ofByteArray(data));
        headers.forEach(b::header);
        assertThat(HTTP.send(b.build(), HttpResponse.BodyHandlers.ofByteArray()).statusCode()).isEqualTo(200);
        Res c = a.post(atts + "/uploads/" + t.str("uploadId") + "/confirm", null);
        assertThat(c.status()).as("%s", c.body()).isEqualTo(201);
        return UUID.fromString(c.str("id"));
    }

    private List<Map<String, Object>> attachmentRows(UUID page) {
        return jdbc.queryForList("select id, object_key, source_attachment_id, size_bytes from attachments"
                + " where document_id = ? order by created_at, id", page);
    }

    /** Keys waiting in the deletion queue (M7 also queues each upload's temporary key). */
    private Set<String> queued(UUID ws) {
        return new LinkedHashSet<>(jdbc.queryForList("select object_key from storage_deletions where object_key like ?",
                String.class, "ws/" + ws + "/att/%"));
    }

    private Set<String> objectKeysIn(UUID ws) {
        return new LinkedHashSet<>(jdbc.queryForList("select object_key from attachments where workspace_id = ?",
                String.class, ws));
    }

    @SuppressWarnings("rawtypes")
    private ResponseEntity<Map> initialContent(Actor a, UUID page) {
        HttpHeaders h = new HttpHeaders();
        h.setContentType(MediaType.APPLICATION_JSON);
        h.set("X-Collab-Service-Token", serviceToken);
        Map<String, Object> body = new HashMap<>();
        body.put("workspaceId", ws.toString());
        body.put("documentId", page.toString());
        body.put("accessToken", a.token());
        return http.exchange("/internal/collab/initial-content", HttpMethod.POST, new HttpEntity<>(body, h), Map.class);
    }

    @SuppressWarnings("unchecked")
    private List<Map<String, Object>> steps(Actor a, UUID page) {
        ResponseEntity<Map> r = initialContent(a, page);
        assertThat(r.getStatusCode().value()).isEqualTo(200);
        assertThat(r.getHeaders().getCacheControl()).contains("no-store");
        return (List<Map<String, Object>>) r.getBody().get("steps");
    }

    // ---- built-in templates ---------------------------------------------------------------------

    @Test
    void builtInTemplateKeysMatchTheSharedTemplates() throws Exception {
        String shared = Files.readString(Path.of("../packages/shared/src/editor/templates.ts"), StandardCharsets.UTF_8);
        Matcher m = Pattern.compile("key: '([a-z0-9-]+)'").matcher(shared);
        List<String> keys = new ArrayList<>();
        while (m.find()) keys.add(m.group(1));
        assertThat(keys).containsExactly(java.util.Arrays.stream(BuiltInTemplate.values()).map(t -> t.key)
                .toArray(String[]::new));
        for (BuiltInTemplate t : BuiltInTemplate.values()) assertThat(shared).contains("title: '" + t.title + "'");
    }

    @Test
    void everyMemberSeesTheBuiltInTemplatesAndCanStartAPageFromOne() {
        Res list = viewer.get(templates(ws));
        assertThat(list.status()).isEqualTo(200);
        assertThat(list.headers().getCacheControl()).contains("no-store");
        assertThat(list(list, "builtIn")).extracting(m -> m.get("key"))
                .containsExactly("meeting-notes", "project-brief", "decision-record", "weekly-plan");
        assertThat(list(list, "workspace")).isEmpty();

        Res page = createFrom(editor, "templateKey", "decision-record");
        assertThat(page.status()).as("%s", page.body()).isEqualTo(201);
        assertThat(page.str("title")).isEqualTo("Decision record");
        assertThat(page.body().get("template")).isEqualTo(false);
        UUID id = UUID.fromString(page.str("id"));
        assertThat(source(id)).containsEntry("content_source_type", "BUILT_IN_TEMPLATE")
                .containsEntry("content_source_key", "decision-record").containsEntry("content_source_id", null);
        // A chosen title wins; a sub-page from a template too.
        Res child = createFrom(editor, "templateKey", "weekly-plan", "parentId", id, "title", "Week 12");
        assertThat(child.status()).isEqualTo(201);
        assertThat(child.str("title")).isEqualTo("Week 12");
        assertThat(children(editor, ws, id)).containsExactly("Week 12");
        assertThat(jdbc.queryForObject("select count(*) from audit_logs where workspace_id = ? and action ="
                + " 'document.created' and metadata->>'source' = 'BUILT_IN_TEMPLATE'"
                + " and metadata->>'templateKey' = 'decision-record'", Integer.class, ws)).isEqualTo(1);

        // Viewers can't create top-level pages, whatever the source.
        assertThat(createFrom(viewer, "templateKey", "meeting-notes").status()).isEqualTo(403);
        Res unknown = createFrom(editor, "templateKey", "../../etc/passwd");
        assertThat(unknown.status()).isEqualTo(404);
        assertThat(code(unknown)).isEqualTo("TEMPLATE_NOT_FOUND");
        Res two = createFrom(editor, "templateKey", "meeting-notes", "duplicateOf", id);
        assertThat(two.status()).isEqualTo(400);
        assertThat(code(two)).isEqualTo("INVALID_SOURCE");
    }

    // ---- workspace templates ---------------------------------------------------------------------

    @Test
    void saveAsTemplateMakesASeparateTemplateThatCanBeUsedRenamedAndDeleted() {
        UUID parent = create(editor, ws, null, "Team");
        UUID page = create(editor, ws, parent, "Retro");
        long before = docVersion(editor, ws, page);

        Res t = saveAsTemplate(editor, page);
        assertThat(t.status()).as("%s", t.body()).isEqualTo(201);
        UUID template = UUID.fromString(t.str("id"));
        assertThat(t.str("title")).isEqualTo("Retro");
        assertThat(t.body().get("template")).isEqualTo(true);
        assertThat(source(template)).containsEntry("is_template", true).containsEntry("parent_id", null)
                .containsEntry("content_source_type", "DUPLICATE").containsEntry("content_source_id", page)
                .containsEntry("visibility", "WORKSPACE");
        // The page itself is unchanged (decision 1).
        assertThat(docVersion(editor, ws, page)).isEqualTo(before);
        assertThat(source(page)).containsEntry("is_template", false).containsEntry("content_source_type", null);
        // Templates stay out of the page tree.
        assertThat(children(editor, ws, null)).containsExactly("Team");

        for (Actor a : List.of(owner, admin, editor2, viewer))
            assertThat(workspaceTemplateTitles(a)).as(a.username()).containsExactly("Retro");

        // Use it.
        Res used = createFrom(editor2, "templateId", template);
        assertThat(used.status()).as("%s", used.body()).isEqualTo(201);
        assertThat(used.str("title")).isEqualTo("Retro");
        UUID usedId = UUID.fromString(used.str("id"));
        assertThat(source(usedId)).containsEntry("content_source_type", "TEMPLATE")
                .containsEntry("content_source_id", template).containsEntry("is_template", false);
        assertThat(source(usedId).get("visibility")).isEqualTo("WORKSPACE");
        // A template is used with templateId, a page with duplicateOf: never the other way round.
        assertThat(createFrom(editor2, "templateId", page).status()).isEqualTo(404);
        assertThat(createFrom(editor2, "duplicateOf", template).status()).isEqualTo(404);
        // Templates can't be nested or moved into the tree.
        assertThat(createFrom(editor, "parentId", template, "title", "x").status()).isEqualTo(400);
        assertThat(move(editor, ws, template, parent, null, null).status()).isEqualTo(400);

        // Rename (the ordinary PATCH), then delete (the ordinary trash).
        Res renamed = editor.patch(doc(ws, template), body("title", "Retrospective", "version", version(t)));
        assertThat(renamed.status()).isEqualTo(200);
        assertThat(workspaceTemplateTitles(viewer)).containsExactly("Retrospective");
        assertThat(viewer.patch(doc(ws, template), body("title", "x", "version", version(renamed))).status())
                .isEqualTo(403);
        assertThat(editor.post(doc(ws, template) + "/trash", null).status()).isEqualTo(204);
        assertThat(workspaceTemplateTitles(editor)).isEmpty();
        assertThat(createFrom(editor2, "templateId", template).status()).isEqualTo(404);
        // Pages already made from it are untouched.
        assertThat(editor2.get(doc(ws, usedId)).status()).isEqualTo(200);
        // Only EDITOR and up make templates.
        assertThat(saveAsTemplate(viewer, page).status()).isEqualTo(403);
    }

    @Test
    void privateTemplatesAreVisibleOnlyToThoseWhoCanReadThem() {
        UUID secret = createPrivate(editor, ws, null, "Salary review");
        Res t = saveAsTemplate(editor, secret, "title", "Salary template");
        assertThat(t.status()).isEqualTo(201);
        UUID template = UUID.fromString(t.str("id"));
        assertThat(source(template)).containsEntry("visibility", "PRIVATE");

        assertThat(workspaceTemplateTitles(editor)).containsExactly("Salary template");
        // Not the owner, not an admin, not another editor: not listed, not usable, not readable.
        for (Actor a : List.of(owner, admin, editor2, viewer)) {
            assertThat(workspaceTemplateTitles(a)).as(a.username()).isEmpty();
            assertThat(createFrom(a, "templateId", template).status()).as(a.username()).isIn(403, 404);
            assertThat(createFrom(a, "duplicateOf", secret).status()).as(a.username()).isIn(403, 404);
            assertThat(saveAsTemplate(a, secret).status()).as(a.username()).isIn(403, 404);
            assertThat(a.get(doc(ws, template)).status()).as(a.username()).isEqualTo(404);
        }
        // Editors who can't read it get exactly the 404 of a page that doesn't exist.
        Res missing = createFrom(editor2, "templateId", Ids.newId());
        Res hidden = createFrom(editor2, "templateId", template);
        assertThat(hidden.status()).isEqualTo(missing.status()).isEqualTo(404);
        assertThat(code(hidden)).isEqualTo(code(missing));

        // Shared with someone: they see it and can use it; their page is private too.
        assertThat(grant(editor, ws, template, editor2, "VIEW").status()).isEqualTo(200);
        assertThat(workspaceTemplateTitles(editor2)).containsExactly("Salary template");
        Res used = createFrom(editor2, "templateId", template);
        assertThat(used.status()).isEqualTo(201);
        assertThat(used.str("visibility")).isEqualTo("PRIVATE");
        assertThat(createFrom(editor2, "templateId", template, "visibility", "WORKSPACE").status()).isEqualTo(400);
        // Nobody else got access through the copy, and the grant wasn't copied.
        UUID usedId = UUID.fromString(used.str("id"));
        assertThat(grantRows(usedId)).isZero();
        assertThat(owner.get(doc(ws, usedId)).status()).isEqualTo(404);
        assertThat(editor.get(doc(ws, usedId)).status()).isEqualTo(404);
    }

    // ---- duplicates ------------------------------------------------------------------------------

    @Test
    void aDuplicateIsPlacedAfterItsSourceAndCopiesNeitherSubPagesNorSharing() {
        UUID parent = create(editor, ws, null, "Projects");
        UUID a = create(editor, ws, parent, "Alpha");
        create(editor, ws, a, "Alpha notes");
        create(editor, ws, parent, "Beta");
        assertThat(grant(editor, ws, a, viewer, "COMMENT").status()).isEqualTo(200);

        Res copy = createFrom(editor2, "duplicateOf", a, "parentId", parent);
        assertThat(copy.status()).as("%s", copy.body()).isEqualTo(201);
        UUID copyId = UUID.fromString(copy.str("id"));
        assertThat(copy.str("title")).isEqualTo("Copy of Alpha");
        assertThat(children(editor, ws, parent)).containsExactly("Alpha", "Copy of Alpha", "Beta");
        assertThat(children(editor, ws, copyId)).isEmpty(); // decision 6: one page
        assertThat(grantRows(copyId)).isZero();
        assertThat(copy.str("ownerId")).isEqualTo(editor2.id().toString());
        assertThat(source(copyId)).containsEntry("content_source_type", "DUPLICATE").containsEntry("content_source_id", a);
        assertThat(jdbc.queryForObject("select count(*) from audit_logs where workspace_id = ? and action ="
                + " 'document.created' and metadata->>'source' = 'DUPLICATE' and metadata->>'sourceId' = ?",
                Integer.class, ws, a.toString())).isEqualTo(1);

        // The viewer can read Alpha (grant) but not edit its parent: no duplicate inside it.
        assertThat(createFrom(viewer, "duplicateOf", a, "parentId", parent).status()).isEqualTo(403);
        // Elsewhere, with create rights there: fine. Without any source access: 404.
        UUID own = create(editor2, ws, null, "Mine");
        assertThat(createFrom(editor2, "duplicateOf", a, "parentId", own).status()).isEqualTo(201);
        UUID privatePage = createPrivate(editor, ws, null, "Diary");
        assertThat(createFrom(admin, "duplicateOf", privatePage).status()).isEqualTo(404);
        assertThat(createFrom(owner, "duplicateOf", privatePage).status()).isEqualTo(404);
        // A copy of a private page is private (decision 4), and only on request can't be WORKSPACE.
        Res mine = createFrom(editor, "duplicateOf", privatePage);
        assertThat(mine.status()).isEqualTo(201);
        assertThat(mine.str("visibility")).isEqualTo("PRIVATE");
        Res widened = createFrom(editor, "duplicateOf", privatePage, "visibility", "WORKSPACE");
        assertThat(widened.status()).isEqualTo(400);
        assertThat(code(widened)).isEqualTo("PRIVATE_SOURCE");
        // Trashed pages can't be copied.
        assertThat(editor2.post(doc(ws, own) + "/trash", null).status()).isEqualTo(204);
        assertThat(createFrom(editor, "duplicateOf", own).status()).isIn(404, 409);
    }

    @Test
    void outsidersCannotCopyAnythingFromAnotherWorkspace() {
        Actor stranger = actor("Stan Stranger");
        UUID theirs = newWorkspace(stranger, "Elsewhere");
        UUID page = create(editor, ws, null, "Internal");
        // Not a member here.
        assertThat(stranger.post(docs(ws), body("duplicateOf", page)).status()).isIn(403, 404);
        // A member of their own workspace, naming our page as the source: not found there.
        Res r = stranger.post(docs(theirs), body("duplicateOf", page));
        assertThat(r.status()).isEqualTo(404);
        assertThat(stranger.post(docs(theirs), body("templateId", page)).status()).isEqualTo(404);
        assertThat(stranger.post("/api/v1/workspaces/" + theirs + "/documents/" + page + "/save-as-template",
                body()).status()).isEqualTo(404);
    }

    @Test
    void repeatingADuplicateWithTheSameIdIsSafeAndCopiesFilesOnce() throws Exception {
        UUID page = create(editor, ws, null, "Report");
        upload(editor, page, "chart.png", "image/png", PNG);
        UUID id = Ids.newId();
        Res first = createFrom(editor, "id", id, "duplicateOf", page);
        Res again = createFrom(editor, "id", id, "duplicateOf", page);
        assertThat(first.status()).isEqualTo(201);
        assertThat(again.status()).isEqualTo(200);
        assertThat(attachmentRows(id)).hasSize(1);
        // Someone else can't reuse the id.
        assertThat(createFrom(editor2, "id", id, "duplicateOf", page).status()).isEqualTo(409);
        assertThat(attachmentRows(id)).hasSize(1);
        // The copy that was kept is not queued for deletion.
        assertThat(queued(ws)).doesNotContain((String) attachmentRows(id).get(0).get("object_key"));
    }

    // ---- files -----------------------------------------------------------------------------------

    @Test
    void eachCopiedFileGetsItsOwnRowAndStorageObject() throws Exception {
        UUID page = create(editor, ws, null, "Launch");
        UUID img = upload(editor, page, "chart.png", "image/png", PNG);
        UUID pdf = upload(editor, page, "plan.pdf", "application/pdf", PDF);
        List<Map<String, Object>> originals = attachmentRows(page);

        Res copy = createFrom(editor2, "duplicateOf", page);
        assertThat(copy.status()).as("%s", copy.body()).isEqualTo(201);
        UUID copyId = UUID.fromString(copy.str("id"));
        List<Map<String, Object>> copies = attachmentRows(copyId);
        assertThat(copies).hasSize(2);
        assertThat(copies).extracting(m -> m.get("source_attachment_id")).containsExactly(img, pdf);
        for (int i = 0; i < 2; i++) {
            Map<String, Object> o = originals.get(i);
            Map<String, Object> c = copies.get(i);
            assertThat(c.get("id")).isNotEqualTo(o.get("id"));
            assertThat(c.get("object_key")).isNotEqualTo(o.get("object_key"));
            assertThat(storage.head((String) c.get("object_key"))).isPresent();
            assertThat(c.get("size_bytes")).isEqualTo(o.get("size_bytes"));
        }
        assertThat(objectKeysIn(ws)).hasSize(4); // no key shared between rows
        // Nothing of the copy is waiting for deletion.
        for (Map<String, Object> c : copies) {
            assertThat(jdbc.queryForObject("select count(*) from storage_deletions where object_key = ?", Integer.class,
                    c.get("object_key"))).isZero();
        }
        // The copy's files are served to the copy's readers, and deleting one doesn't touch the original.
        UUID copiedImg = (UUID) copies.get(0).get("id");
        assertThat(editor2.get(doc(ws, copyId) + "/attachments/" + copiedImg + "/url").status()).isEqualTo(200);
        assertThat(editor2.delete(doc(ws, copyId) + "/attachments/" + copiedImg, null).status()).isEqualTo(204);
        assertThat(storage.head((String) originals.get(0).get("object_key"))).isPresent();
        assertThat(editor.get(doc(ws, page) + "/attachments/" + img + "/url").status()).isEqualTo(200);
        // A file id of another page doesn't resolve on the copy.
        assertThat(editor2.get(doc(ws, copyId) + "/attachments/" + pdf + "/url").status()).isEqualTo(404);
        // Template copies work the same way.
        Res t = saveAsTemplate(editor, page);
        assertThat(attachmentRows(UUID.fromString(t.str("id")))).hasSize(2);
        Res used = createFrom(editor2, "templateId", UUID.fromString(t.str("id")));
        assertThat(attachmentRows(UUID.fromString(used.str("id")))).hasSize(2)
                .allSatisfy(m -> assertThat(m.get("source_attachment_id")).isNotNull());
    }

    @Test
    void aCopyThatFailsHalfwayLeavesNoFilesBehind() throws Exception {
        UUID page = create(editor, ws, null, "Fragile");
        upload(editor, page, "a.png", "image/png", PNG);
        UUID second = upload(editor, page, "b.pdf", "application/pdf", PDF);
        Set<String> before = objectKeysIn(ws);
        // The second file's object is gone from storage: copying it fails after the first was copied.
        storage.delete(jdbc.queryForObject("select object_key from attachments where id = ?", String.class, second));

        Res r = createFrom(editor2, "duplicateOf", page);
        assertThat(r.status()).isGreaterThanOrEqualTo(500);
        assertThat(jdbc.queryForObject("select count(*) from documents where workspace_id = ? and title = 'Copy of Fragile'",
                Integer.class, ws)).isZero();
        assertThat(objectKeysIn(ws)).isEqualTo(before);
        // The first copy was written, then deleted; its deletion-queue entry is only the backstop.
        List<String> queued = jdbc.queryForList("select object_key from storage_deletions where object_key like ?",
                String.class, "ws/" + ws + "/att/%");
        assertThat(queued).isNotEmpty();
        for (String k : queued) assertThat(storage.head(k)).as(k).isEmpty();
    }

    @Test
    void aCopyRefusedAfterItsFilesWereCopiedDeletesThem() throws Exception {
        UUID secret = createPrivate(editor, ws, null, "Private plan");
        upload(editor, secret, "a.png", "image/png", PNG);
        Set<String> queuedBefore = queued(ws);
        // Refused inside the transaction (PRIVATE_SOURCE), after the files were copied.
        Res r = createFrom(editor, "duplicateOf", secret, "visibility", "WORKSPACE");
        assertThat(r.status()).isEqualTo(400);
        assertThat(attachmentRows(secret)).hasSize(1);
        assertThat(jdbc.queryForObject("select count(*) from attachments where workspace_id = ?", Integer.class, ws))
                .isEqualTo(1);
        Set<String> added = queued(ws);
        added.removeAll(queuedBefore);
        assertThat(added).hasSize(1); // the copy: deleted at once, its queue entry only a backstop
        assertThat(storage.head(added.iterator().next())).isEmpty();
    }

    @Test
    void copiesMustFitTheWorkspaceQuotaBeforeAnythingIsCopied() throws Exception {
        UUID page = create(editor, ws, null, "Big");
        UUID file = upload(editor, page, "a.png", "image/png", PNG);
        // Pretend this file takes 600 MB of the 1 GB quota: a copy would need 600 MB more.
        jdbc.update("update attachments set size_bytes = ? where id = ?", 600L * 1024 * 1024, file);
        Set<String> queuedBefore = queued(ws);
        Res r = createFrom(editor2, "duplicateOf", page);
        assertThat(r.status()).isEqualTo(413);
        assertThat(code(r)).isEqualTo("QUOTA_EXCEEDED");
        assertThat(queued(ws)).isEqualTo(queuedBefore); // nothing was even started
        assertThat(saveAsTemplate(editor, page).status()).isEqualTo(413);
        // Pages without files are still copied.
        assertThat(createFrom(editor2, "duplicateOf", create(editor, ws, null, "Small")).status()).isEqualTo(201);
    }

    @Test
    void copiesAreRefusedWhenTheQuotaFilledUpWhileTheyWereBeingMade() throws Exception {
        UUID page = create(editor, ws, null, "Plan");
        UUID file = upload(editor, page, "a.png", "image/png", PNG);
        UUID target = create(editor, ws, null, "Copy");
        // Copied while 400 MB of the 1 GB quota were used: it fitted then (the precheck passed).
        jdbc.update("update attachments set size_bytes = ? where id = ?", 400L * 1024 * 1024, file);
        List<CopiedFile> copies = attachments.copyFiles(ws, page);
        assertThat(copies).hasSize(1);
        // Meanwhile another copy of the same 400 MB was recorded: this one no longer fits.
        jdbc.update("""
                insert into attachments (id, workspace_id, document_id, upload_id, uploader_id, object_key, filename,
                                         mime_type, size_bytes, sha256, width, height, created_at)
                select ?, workspace_id, document_id, ?, uploader_id, ?, filename, mime_type, size_bytes, sha256, width,
                       height, now()
                  from attachments where id = ?""", Ids.newId(), Ids.newId(), "ws/" + ws + "/att/" + Ids.newId(), file);
        TransactionTemplate tx = new TransactionTemplate(txManager);
        assertThatThrownBy(() -> tx.executeWithoutResult(
                s -> attachments.recordCopies(ws, target, editor.id(), copies)))
                .isInstanceOfSatisfying(ApiException.class, e -> assertThat(e.getCode()).isEqualTo("QUOTA_EXCEEDED"));
        assertThat(attachmentRows(target)).isEmpty();
        // Still queued for deletion (the caller deletes them at once; the queue is the backstop).
        assertThat(queued(ws)).contains(copies.get(0).key());
        attachments.discardCopies(copies);
        assertThat(storage.head(copies.get(0).key())).isEmpty();
    }

    // ---- the collab server's initial-content channel ------------------------------------------------

    @Test
    @SuppressWarnings("unchecked")
    void initialContentNamesTheSourceAndMapsTheCopiedFiles() throws Exception {
        UUID plain = create(editor, ws, null, "Plain");
        assertThat(steps(editor, plain)).singleElement().satisfies(s -> assertThat(s).containsEntry("type", "NONE"));

        UUID fromKey = UUID.fromString(createFrom(editor, "templateKey", "meeting-notes").str("id"));
        assertThat(steps(viewer, fromKey)).singleElement().satisfies(s -> assertThat(s)
                .containsEntry("type", "BUILT_IN_TEMPLATE").containsEntry("templateKey", "meeting-notes")
                .containsEntry("allowed", true));

        UUID page = create(editor, ws, null, "Source");
        UUID img = upload(editor, page, "a.png", "image/png", PNG);
        UUID copy = UUID.fromString(createFrom(editor2, "duplicateOf", page).str("id"));
        Map<String, Object> step = steps(viewer, copy).get(0);
        assertThat(step).containsEntry("type", "DUPLICATE").containsEntry("sourceId", page.toString())
                .containsEntry("allowed", true);
        UUID copiedImg = (UUID) attachmentRows(copy).get(0).get("id");
        assertThat((Map<String, Object>) step.get("attachments")).containsExactly(Map.entry(img.toString(),
                copiedImg.toString()));

        // A copy of a copy nobody opened yet: the chain goes back to the page with content.
        UUID copy2 = UUID.fromString(createFrom(editor2, "duplicateOf", copy).str("id"));
        List<Map<String, Object>> chain = steps(editor2, copy2);
        assertThat(chain).extracting(s -> s.get("documentId")).containsExactly(copy2.toString(), copy.toString(),
                page.toString());
        assertThat(chain).extracting(s -> s.get("type")).containsExactly("DUPLICATE", "DUPLICATE", "NONE");

        // The caller must be able to open the page itself (the same checks as /authorize).
        UUID secretCopy = UUID.fromString(createFrom(editor, "duplicateOf", createPrivate(editor, ws, null, "S"))
                .str("id"));
        assertThat(initialContent(admin, secretCopy).getStatusCode().value()).isEqualTo(404);
        assertThat(initialContent(owner, secretCopy).getStatusCode().value()).isEqualTo(404);
        HttpHeaders h = new HttpHeaders();
        h.setContentType(MediaType.APPLICATION_JSON);
        assertThat(http.exchange("/internal/collab/initial-content", HttpMethod.POST, new HttpEntity<>(Map.of(
                "workspaceId", ws.toString(), "documentId", copy.toString(), "accessToken", editor.token()), h),
                Map.class).getStatusCode().value()).isEqualTo(401); // no service token
    }

    @Test
    void initialContentIsRefusedWhenThePagesCreatorCanNoLongerReadTheSource() {
        UUID shared = createPrivate(editor, ws, null, "Shared notes");
        assertThat(grant(editor, ws, shared, editor2, "VIEW").status()).isEqualTo(200);
        UUID copy = UUID.fromString(createFrom(editor2, "duplicateOf", shared).str("id"));
        assertThat(steps(editor2, copy).get(0)).containsEntry("allowed", true);

        // Access revoked before the copy was ever opened: it starts empty, nothing is revealed.
        assertThat(revoke(editor, ws, shared, editor2).status()).isIn(200, 204);
        assertThat(steps(editor2, copy).get(0)).containsEntry("allowed", false).containsEntry("attachments", Map.of());

        // Source in the trash: same.
        UUID page = create(editor, ws, null, "Gone soon");
        UUID copy2 = UUID.fromString(createFrom(editor2, "duplicateOf", page).str("id"));
        assertThat(editor.post(doc(ws, page) + "/trash", null).status()).isEqualTo(204);
        assertThat(steps(editor2, copy2).get(0)).containsEntry("allowed", false);

        // The creator left the workspace; someone else opens the copy first: same.
        UUID page3 = create(editor, ws, null, "Team page");
        UUID copy3 = UUID.fromString(createFrom(editor2, "duplicateOf", page3).str("id"));
        assertThat(removeMember(owner, ws, editor2).status()).isIn(200, 204);
        assertThat(steps(editor, copy3).get(0)).containsEntry("allowed", false);
    }
}
