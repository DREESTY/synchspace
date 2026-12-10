package com.syncspace.document;

import static org.assertj.core.api.Assertions.assertThat;

import com.syncspace.support.AuthTestClient.Res;
import com.syncspace.workspace.WorkspaceIntegrationTestBase;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/** Helpers for document API tests: every call goes through the real HTTP API as a signed-in user. */
abstract class DocumentApiTestBase extends WorkspaceIntegrationTestBase {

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
}
