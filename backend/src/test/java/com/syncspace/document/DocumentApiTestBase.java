package com.syncspace.document;

import static org.assertj.core.api.Assertions.assertThat;

import com.syncspace.support.AuthTestClient.Res;
import com.syncspace.workspace.WorkspaceIntegrationTestBase;
import java.util.LinkedHashMap;
import org.springframework.http.HttpMethod;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/** Helpers for document API tests: every call goes through the real HTTP API as a signed-in user. */
public abstract class DocumentApiTestBase extends WorkspaceIntegrationTestBase {

    protected static String docs(UUID ws) {
        return "/api/v1/workspaces/" + ws + "/documents";
    }

    protected static String doc(UUID ws, Object id) {
        return docs(ws) + "/" + id;
    }

    /** A JSON body from key/value pairs; null values are left out. */
    protected static Map<String, Object> body(Object... kv) {
        Map<String, Object> m = new LinkedHashMap<>();
        for (int i = 0; i < kv.length; i += 2) {
            if (kv[i + 1] != null) m.put((String) kv[i], kv[i + 1] instanceof UUID u ? u.toString() : kv[i + 1]);
        }
        return m;
    }

    protected UUID create(Actor a, UUID ws, UUID parentId, String title) {
        Res r = a.post(docs(ws), body("parentId", parentId, "title", title));
        assertThat(r.status()).as("create %s: %s", title, r.body()).isEqualTo(201);
        return UUID.fromString(r.str("id"));
    }

    protected UUID createPrivate(Actor a, UUID ws, UUID parentId, String title) {
        Res r = a.post(docs(ws), body("parentId", parentId, "title", title, "visibility", "PRIVATE"));
        assertThat(r.status()).as("create %s: %s", title, r.body()).isEqualTo(201);
        return UUID.fromString(r.str("id"));
    }

    @SuppressWarnings("unchecked")
    protected static List<Map<String, Object>> items(Res r) {
        assertThat(r.status()).as("%s", r.body()).isEqualTo(200);
        return (List<Map<String, Object>>) r.body().get("items");
    }

    protected List<String> titles(Res r) {
        return items(r).stream().map(m -> (String) m.get("title")).toList();
    }

    /** Titles of the children the actor sees (top level for a null parent). */
    protected List<String> children(Actor a, UUID ws, UUID parentId) {
        return titles(a.get(docs(ws) + (parentId == null ? "" : "?parentId=" + parentId)));
    }

    protected long docVersion(Actor a, UUID ws, UUID id) {
        Res r = a.get(doc(ws, id));
        assertThat(r.status()).as("%s", r.body()).isEqualTo(200);
        return version(r);
    }

    protected Res move(Actor a, UUID ws, UUID id, UUID parentId, UUID afterId, UUID beforeId) {
        return a.post(doc(ws, id) + "/move", body("parentId", parentId, "afterId", afterId, "beforeId", beforeId,
                "version", docVersion(a, ws, id)));
    }

    @SuppressWarnings("unchecked")
    protected static List<String> pathTitles(Res detail) {
        return ((List<Map<String, Object>>) detail.body().get("path")).stream().map(m -> (String) m.get("title")).toList();
    }

    // ---- sharing (M3) -------------------------------------------------------------------------

    protected Res accessOf(Actor a, UUID ws, UUID doc) {
        return a.get(doc(ws, doc) + "/access");
    }

    protected Res grant(Actor a, UUID ws, UUID doc, Actor to, String level) {
        return grant(a, ws, doc, to.id(), level);
    }

    protected Res grant(Actor a, UUID ws, UUID doc, UUID to, String level) {
        return a.call(HttpMethod.PUT, doc(ws, doc) + "/access/" + to, body("access", level));
    }

    protected Res revoke(Actor a, UUID ws, UUID doc, Actor from) {
        return a.delete(doc(ws, doc) + "/access/" + from.id(), null);
    }

    protected Res setVisibility(Actor a, UUID ws, UUID doc, String visibility, long version) {
        return a.patch(doc(ws, doc) + "/visibility", body("visibility", visibility, "version", version));
    }

    /** The page's version as the database has it (works for callers who can't read the page). */
    protected long dbVersion(UUID doc) {
        return jdbc.queryForObject("select version from documents where id = ?", Long.class, doc);
    }

    protected Res transfer(Actor a, UUID ws, UUID doc, UUID newOwner, String previousOwnerAccess) {
        return a.post(doc(ws, doc) + "/transfer-owner", body("newOwnerId", newOwner, "version", dbVersion(doc),
                "previousOwnerAccess", previousOwnerAccess));
    }

    protected String yourAccess(Actor a, UUID ws, UUID doc) {
        Res r = accessOf(a, ws, doc);
        return r.status() == 200 ? r.str("yourAccess") : "HTTP " + r.status();
    }

    @SuppressWarnings("unchecked")
    protected static List<Map<String, Object>> grantsIn(Res access) {
        return (List<Map<String, Object>>) access.body().get("grants");
    }

    protected int grantRows(UUID doc) {
        return jdbc.queryForObject("select count(*) from document_permissions where document_id = ?", Integer.class, doc);
    }

    protected long memberVersion(Actor admin, UUID ws, Actor member) {
        return version(admin.get("/api/v1/workspaces/" + ws + "/members/" + member.id()));
    }

    protected Res changeRole(Actor admin, UUID ws, Actor member, String role) {
        return admin.patch("/api/v1/workspaces/" + ws + "/members/" + member.id(),
                Map.of("role", role, "version", memberVersion(admin, ws, member)));
    }

    protected Res removeMember(Actor admin, UUID ws, Actor member) {
        return admin.delete("/api/v1/workspaces/" + ws + "/members/" + member.id(), null);
    }
}
