package com.syncspace.document;

import static org.assertj.core.api.Assertions.assertThat;

import com.syncspace.common.id.Ids;
import com.syncspace.document.domain.DocumentTree;
import com.syncspace.support.AuthTestClient.Res;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.function.Supplier;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

/**
 * Concurrent tree operations through the real API: requests released together from a barrier,
 * each on its own connection. Each pair is valid on its own and invalid together, so only the
 * per-workspace tree lock keeps the tree acyclic and within the depth limit.
 */
class DocumentTreeConcurrencyIntegrationTest extends DocumentApiTestBase {

    private final ExecutorService pool = Executors.newFixedThreadPool(8);

    @AfterEach
    void stop() {
        pool.shutdownNow();
    }

    /** Runs the calls at the same moment and returns their responses in order. */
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

    /** The same user on a second HTTP client, so one user's requests can run in parallel. */
    private Actor twin(Actor a) {
        return new Actor(a.id(), a.email(), a.username(), a.token(), client());
    }

    private Supplier<Res> moveCall(Actor a, UUID ws, UUID id, UUID parentId, long version) {
        return () -> a.post(doc(ws, id) + "/move", body("parentId", parentId, "version", version));
    }

    private void assertNoCycleAndWithinDepth(UUID ws) {
        // Every live page reaches the top level within MAX_DEPTH steps.
        Integer bad = jdbc.queryForObject("""
                with recursive up (id, parent_id, depth) as (
                    select id, parent_id, 1 from documents where workspace_id = ?
                    union all
                    select u.id, p.parent_id, u.depth + 1 from up u join documents p on p.id = u.parent_id
                     where u.depth <= ?
                )
                select count(*) from up where parent_id is not null and depth > ?""", Integer.class,
                ws, DocumentTree.MAX_DEPTH + 1, DocumentTree.MAX_DEPTH);
        assertThat(bad).as("pages deeper than the limit or in a cycle").isZero();
    }

    @Test
    void crossedMovesNeverFormACycle() throws Exception {
        Actor owner = actor();
        Actor admin = actor();
        UUID ws = newWorkspace(owner, "Crossed");
        addMember(ws, admin, "ADMIN");
        for (int round = 0; round < 10; round++) {
            UUID a = create(owner, ws, null, "A" + round);
            UUID b = create(owner, ws, null, "B" + round);
            List<Res> r = together(List.of(
                    moveCall(owner, ws, a, b, docVersion(owner, ws, a)),
                    moveCall(admin, ws, b, a, docVersion(admin, ws, b))));
            List<Integer> statuses = r.stream().map(Res::status).sorted().toList();
            assertThat(statuses).as("round %d: %s", round, r.stream().map(Res::body).toList()).containsExactly(200, 400);
            assertThat(r.stream().filter(x -> x.status() == 400).map(this::code)).containsExactly(
                    "DOCUMENT_CYCLE");
        }
        assertNoCycleAndWithinDepth(ws);
    }

    @Test
    void concurrentMovesNeverExceedTheDepthLimit() throws Exception {
        Actor owner = actor();
        Actor admin = actor();
        UUID ws = newWorkspace(owner, "Depth race");
        addMember(ws, admin, "ADMIN");
        // Three chains of 4. Y under X, or X under Z, each fits (8 levels); both together would be 12.
        UUID[] x = chain(owner, ws, "X", 4);
        UUID[] y = chain(owner, ws, "Y", 4);
        UUID[] z = chain(owner, ws, "Z", 4);
        List<Res> r = together(List.of(
                moveCall(owner, ws, y[0], x[3], docVersion(owner, ws, y[0])),
                moveCall(admin, ws, x[0], z[3], docVersion(admin, ws, x[0]))));
        assertThat(r.stream().map(Res::status).sorted().toList()).as("%s", r.stream().map(Res::body).toList())
                .containsExactly(200, 400);
        assertThat(r.stream().filter(x2 -> x2.status() == 400).map(this::code))
                .containsExactly("DOCUMENT_DEPTH_LIMIT");
        assertNoCycleAndWithinDepth(ws);
    }

    @Test
    void createUnderAPageBeingMovedDeepStaysWithinTheLimit() throws Exception {
        Actor owner = actor();
        Actor admin = actor();
        UUID ws = newWorkspace(owner, "Create race");
        addMember(ws, admin, "ADMIN");
        UUID[] deep = chain(owner, ws, "D", 8);
        UUID[] two = chain(owner, ws, "T", 2); // moving T under D8 makes T2 level 10
        List<Res> r = together(List.of(
                moveCall(owner, ws, two[0], deep[7], docVersion(owner, ws, two[0])),
                () -> admin.post(docs(ws), body("parentId", two[1], "title", "leaf"))));
        // Either the leaf came first (then T's subtree is 3 high and can't go under D8), or the move did
        // (then T2 is at level 10 and can't take a child): never both.
        assertThat(r.stream().filter(x -> x.status() >= 400).map(this::code))
                .containsExactly("DOCUMENT_DEPTH_LIMIT");
        assertNoCycleAndWithinDepth(ws);
    }

    @Test
    void concurrentCreatesGetDistinctOrderedPositions() throws Exception {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Burst");
        UUID parent = create(owner, ws, null, "Parent");
        List<Supplier<Res>> calls = new ArrayList<>();
        for (int i = 0; i < 8; i++) {
            Actor a = twin(owner);
            String title = "C" + i;
            calls.add(() -> a.post(docs(ws), body("parentId", parent, "title", title)));
        }
        List<Res> r = together(calls);
        assertThat(r).allSatisfy(x -> assertThat(x.status()).as("%s", x.body()).isEqualTo(201));
        assertThat(children(owner, ws, parent)).hasSize(8);
        List<String> positions = jdbc.queryForList("select position from documents where parent_id = ?", String.class,
                parent);
        assertThat(new HashSet<>(positions)).hasSize(8);
    }

    @Test
    void concurrentRetriesOfOneCreateMakeOnePage() throws Exception {
        Actor owner = actor();
        UUID ws = newWorkspace(owner, "Retry");
        UUID id = Ids.newId();
        List<Supplier<Res>> calls = new ArrayList<>();
        for (int i = 0; i < 4; i++) {
            Actor a = twin(owner);
            calls.add(() -> a.post(docs(ws), body("id", id, "title", "Once")));
        }
        List<Res> r = together(calls);
        assertThat(r.stream().map(Res::status).sorted().toList()).containsExactly(200, 200, 200, 201);
        assertThat(r).allSatisfy(x -> assertThat(x.str("id")).isEqualTo(id.toString()));
        assertThat(jdbc.queryForObject("select count(*) from documents where id = ?", Integer.class, id)).isEqualTo(1);
        assertThat(auditCount(ws, "document.created")).isEqualTo(1);
    }

    @Test
    void trashingAParentWhileAChildIsMovedUnderItLeavesNoLiveChildOfATrashedPage() throws Exception {
        Actor owner = actor();
        Actor admin = actor();
        UUID ws = newWorkspace(owner, "Trash race");
        addMember(ws, admin, "ADMIN");
        for (int round = 0; round < 5; round++) {
            UUID parent = create(owner, ws, null, "P" + round);
            UUID loose = create(owner, ws, null, "L" + round);
            together(List.of(
                    () -> admin.post(doc(ws, parent) + "/trash", null),
                    moveCall(owner, ws, loose, parent, docVersion(owner, ws, loose))));
        }
        assertThat(jdbc.queryForObject("select count(*) from documents c join documents p on p.id = c.parent_id"
                + " where c.workspace_id = ? and c.deleted_at is null and p.deleted_at is not null", Integer.class, ws))
                .as("live pages under trashed parents").isZero();
    }

    private UUID[] chain(Actor a, UUID ws, String prefix, int length) {
        UUID[] ids = new UUID[length];
        UUID parent = null;
        for (int i = 0; i < length; i++) parent = ids[i] = create(a, ws, parent, prefix + (i + 1));
        return ids;
    }
}
