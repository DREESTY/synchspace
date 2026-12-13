package com.syncspace.document;

import static org.assertj.core.api.Assertions.assertThat;

import com.syncspace.support.AuthTestClient.Res;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import org.junit.jupiter.api.Test;

/**
 * Performance smoke test (Phase 4 M9): a workspace with 1,000 pages, a quarter of them someone
 * else's private pages, listed the way the sidebar does it. Not a benchmark: it guards against an
 * order-of-magnitude regression (generous limits) and prints the measured times (`PERF` lines).
 */
class DocumentTreePerformanceIntegrationTest extends DocumentApiTestBase {

    @Test
    void aThousandPagesAreListedQuicklyAndOnlyTheVisibleOnes() {
        Actor owner = actor("Pia Perf");
        Actor colleague = actor("Cal Colleague");
        Actor second = actor("Sam Second");
        Actor third = actor("Tia Third");
        UUID ws = newWorkspace(owner, "Perf");
        addMember(ws, colleague, "EDITOR");
        addMember(ws, second, "EDITOR");
        addMember(ws, third, "EDITOR");
        // Four authors, 250 pages each: page creation is rate-limited per user (600 an hour).
        UUID section = create(owner, ws, null, "Section");

        long t = System.nanoTime();
        int mine = 0;
        for (int i = 0; i < 1_000; i++) {
            boolean theirs = i % 4 == 3;
            Actor by = switch (i % 4) {
                case 0 -> owner;
                case 1 -> second;
                case 2 -> third;
                default -> colleague;
            };
            Map<String, Object> req = body("parentId", section, "title", "Page " + i, "visibility",
                    theirs ? "PRIVATE" : "WORKSPACE");
            assertThat(by.post(docs(ws), req).status()).isEqualTo(201);
            if (!theirs) mine++;
        }
        perf("create 1,000 pages through the API", t, "");

        // The owner pages through the section the way the sidebar does (100 at a time).
        t = System.nanoTime();
        List<String> titles = new ArrayList<>();
        Set<String> ids = new HashSet<>();
        String cursor = null;
        int requests = 0;
        do {
            Res r = owner.get(docs(ws) + "?parentId=" + section + "&limit=100" + (cursor == null ? "" : "&cursor=" + cursor));
            assertThat(r.status()).isEqualTo(200);
            requests++;
            for (Map<String, Object> item : items(r)) {
                titles.add((String) item.get("title"));
                ids.add((String) item.get("id"));
            }
            cursor = (String) r.body().get("nextCursor");
        } while (cursor != null);
        long listMs = perf("list 1,000 children (750 visible) in pages of 100", t, requests + " requests");

        // Only what the owner may see, each once, in creation order; the colleague's private pages never.
        assertThat(titles).hasSize(mine).doesNotHaveDuplicates();
        assertThat(ids).hasSize(mine);
        assertThat(titles.get(0)).isEqualTo("Page 0");
        assertThat(titles).doesNotContain("Page 3", "Page 7", "Page 999");

        // One sidebar page (the default 50) and opening one page.
        t = System.nanoTime();
        assertThat(items(owner.get(docs(ws) + "?parentId=" + section))).hasSize(50);
        long firstPage = perf("first sidebar page of 50", t, "");
        t = System.nanoTime();
        assertThat(owner.get(doc(ws, section)).status()).isEqualTo(200);
        perf("open the section (detail with path and children flag)", t, "");

        assertThat(listMs).as("listing 1,000 pages").isLessThan(10_000);
        assertThat(firstPage).as("one sidebar page").isLessThan(2_000);
    }

    private static long perf(String what, long startNanos, String extra) {
        long ms = (System.nanoTime() - startNanos) / 1_000_000;
        System.out.println("PERF " + what + ": " + ms + " ms" + (extra.isEmpty() ? "" : " (" + extra + ")"));
        return ms;
    }
}
