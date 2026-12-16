package com.syncspace.common.revocation;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import org.springframework.data.redis.RedisConnectionFailureException;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.AbstractPlatformTransactionManager;
import org.springframework.transaction.support.DefaultTransactionStatus;
import org.springframework.transaction.support.TransactionTemplate;

/** Numbering, ordering and failure handling of signed revocation messages (Phase 5 M2r, B2–B4, B7). */
class RevocationPublisherTest {

    private final ObjectMapper mapper = new ObjectMapper();
    private final StringRedisTemplate redis = mock(StringRedisTemplate.class);
    /** What Redis received, in the order it received it. */
    private final List<String> received = new CopyOnWriteArrayList<>();
    private final RevocationPublisher publisher =
            new RevocationPublisher(redis, mapper, RevocationSigner.development());

    RevocationPublisherTest() {
        doAnswer(inv -> {
            received.add(inv.getArgument(1));
            return 1L;
        }).when(redis).convertAndSend(eq(RevocationPublisher.CHANNEL), anyString());
    }

    private List<Long> seqs() {
        return received.stream().map(m -> ((Number) SignedRevocations.open(m).get("seq")).longValue()).toList();
    }

    /** A transaction manager with no resource: runs the real synchronization callbacks. */
    static final class NoResourceTransactions extends AbstractPlatformTransactionManager {
        @Override
        protected Object doGetTransaction() {
            return new Object();
        }

        @Override
        protected void doBegin(Object transaction, TransactionDefinition definition) {}

        @Override
        protected void doCommit(DefaultTransactionStatus status) {}

        @Override
        protected void doRollback(DefaultTransactionStatus status) {}
    }

    @Test
    void b2_concurrentPublishersYieldStrictlyIncreasingNumbersInArrivalOrder() throws Exception {
        // Ed25519 in the JDK costs a few ms per signature here: 32 x 20 keeps the test short.
        int threads = 32;
        int each = 20;
        ExecutorService pool = Executors.newFixedThreadPool(threads);
        CyclicBarrier start = new CyclicBarrier(threads);
        List<Future<?>> done = new ArrayList<>();
        for (int t = 0; t < threads; t++) {
            final int n = t;
            done.add(pool.submit(() -> {
                start.await();
                for (int i = 0; i < each; i++) {
                    if (i % 5 == 0 && n % 4 == 0) publisher.heartbeat();
                    else publisher.user(UUID.randomUUID());
                }
                return null;
            }));
        }
        for (Future<?> f : done) f.get();
        pool.shutdown();
        assertThat(publisher.flush(60_000)).isTrue();
        List<Long> seqs = seqs();
        assertThat(seqs).hasSize(threads * each);
        for (int i = 0; i < seqs.size(); i++) assertThat(seqs.get(i)).isEqualTo(i + 1L);
        List<Map<String, Object>> payloads = received.stream().map(SignedRevocations::open).toList();
        assertThat(payloads).allSatisfy(p -> assertThat(p)
                .containsEntry("instance", publisher.instance()).containsEntry("v", 1));
        // Queue time is non-decreasing in send order (a heartbeat never claims a later time than
        // a message sent after it).
        for (int i = 1; i < payloads.size(); i++) {
            assertThat(((Number) payloads.get(i).get("sentAt")).longValue())
                    .isGreaterThanOrEqualTo(((Number) payloads.get(i - 1).get("sentAt")).longValue());
        }
    }

    @Test
    void b3_aFailedPublishLeavesAHoleAndCountsWithoutTouchingTheTransaction() throws Exception {
        AtomicInteger calls = new AtomicInteger();
        doAnswer(inv -> {
            if (calls.incrementAndGet() == 2) throw new RedisConnectionFailureException("down");
            received.add(inv.getArgument(1));
            return 1L;
        }).when(redis).convertAndSend(eq(RevocationPublisher.CHANNEL), anyString());
        var tx = new TransactionTemplate(new NoResourceTransactions());
        List<String> committed = new ArrayList<>();
        for (int i = 0; i < 3; i++) {
            tx.executeWithoutResult(s -> {
                publisher.grant(UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID());
                committed.add("tx");
            });
        }
        publisher.heartbeat();
        assertThat(publisher.flush(5_000)).isTrue();
        assertThat(committed).hasSize(3); // every transaction committed
        assertThat(seqs()).containsExactly(1L, 3L, 4L); // 2 is the hole
        assertThat(publisher.failures()).isEqualTo(1);
        Map<String, Object> beat = SignedRevocations.event(received.get(2));
        assertThat(beat).containsEntry("scope", "HEARTBEAT").containsEntry("failures", 1);
    }

    @Test
    void b3_aMessageThatCannotBeQueuedStillUsesUpItsNumber() throws Exception {
        publisher.user(UUID.randomUUID());
        assertThat(publisher.flush(5_000)).isTrue();
        publisher.shutdown(); // the queue refuses from now on
        publisher.user(UUID.randomUUID());
        assertThat(publisher.failures()).isEqualTo(1);
        assertThat(publisher.lastSeq()).isEqualTo(2L); // the refused message's number is gone
    }

    @Test
    @SuppressWarnings("unchecked")
    void b4_largeDocumentEventsAreSplitIntoChunksWellUnder64KiB() throws Exception {
        List<UUID> ids = new ArrayList<>();
        for (int i = 0; i < 1200; i++) ids.add(UUID.randomUUID());
        publisher.documents(UUID.randomUUID(), ids);
        assertThat(publisher.flush(5_000)).isTrue();
        assertThat(received).hasSize(3);
        List<String> all = new ArrayList<>();
        for (String m : received) {
            assertThat(m.getBytes(StandardCharsets.UTF_8).length).isLessThanOrEqualTo(64 * 1024);
            List<String> chunk = (List<String>) SignedRevocations.event(m).get("documentIds");
            assertThat(chunk.size()).isLessThanOrEqualTo(RevocationPublisher.MAX_DOCUMENT_IDS);
            all.addAll(chunk);
        }
        assertThat(all).containsExactlyElementsOf(ids.stream().map(UUID::toString).toList());
        assertThat(seqs()).containsExactly(1L, 2L, 3L);
    }

    @Test
    void b7_aRolledBackTransactionPublishesNothingAndUsesNoNumber() throws Exception {
        var tx = new TransactionTemplate(new NoResourceTransactions());
        tx.executeWithoutResult(s -> {
            publisher.member(UUID.randomUUID(), UUID.randomUUID());
            s.setRollbackOnly();
        });
        try {
            tx.executeWithoutResult(s -> {
                publisher.workspace(UUID.randomUUID());
                throw new IllegalStateException("boom");
            });
        } catch (IllegalStateException expected) {
            // rolled back
        }
        assertThat(publisher.flush(5_000)).isTrue();
        assertThat(received).isEmpty();
        tx.executeWithoutResult(s -> publisher.workspace(UUID.randomUUID()));
        assertThat(publisher.flush(5_000)).isTrue();
        assertThat(seqs()).containsExactly(1L);
        assertThat(publisher.failures()).isZero();
    }

    @Test
    void sentAtIsTheQueueTimeSoABackedUpQueueMakesHeartbeatsOld() throws Exception {
        java.util.concurrent.CountDownLatch release = new java.util.concurrent.CountDownLatch(1);
        doAnswer(inv -> {
            release.await();
            received.add(inv.getArgument(1));
            return 1L;
        }).when(redis).convertAndSend(eq(RevocationPublisher.CHANNEL), anyString());
        publisher.user(UUID.randomUUID()); // holds the publisher thread (Redis slow)
        long queued = System.currentTimeMillis();
        publisher.heartbeat();
        Thread.sleep(300);
        release.countDown();
        assertThat(publisher.flush(5_000)).isTrue();
        long sentAt = ((Number) SignedRevocations.open(received.get(1)).get("sentAt")).longValue();
        assertThat(sentAt).isBetween(queued, queued + 100); // not the (later) send time
    }

    @Test
    void requestThreadsNeverWaitForRedisEvenWithTheQueueFull() throws Exception {
        java.util.concurrent.CountDownLatch redisBack = new java.util.concurrent.CountDownLatch(1);
        doAnswer(inv -> {
            redisBack.await(); // Redis hangs (half-open connection, long command timeout)
            received.add(inv.getArgument(1));
            return 1L;
        }).when(redis).convertAndSend(eq(RevocationPublisher.CHANNEL), anyString());
        var meters = new io.micrometer.core.instrument.simple.SimpleMeterRegistry();
        var small = new RevocationPublisher(redis, mapper, RevocationSigner.development(),
                java.time.Clock.systemUTC(), meters, 5);
        var tx = new TransactionTemplate(new NoResourceTransactions());
        long started = System.nanoTime();
        for (int i = 0; i < 50; i++) {
            tx.executeWithoutResult(s -> small.user(UUID.randomUUID())); // afterCommit: queue only
        }
        small.heartbeat();
        long elapsedMs = (System.nanoTime() - started) / 1_000_000;
        try {
            assertThat(elapsedMs).isLessThan(2_000); // never waited on the hung Redis call
            // One message is in flight (stuck), five are queued, the rest were refused and counted.
            assertThat(meters.get("syncspace.revocation.queue.depth").gauge().value()).isEqualTo(5.0);
            assertThat(small.failures()).isEqualTo(44);
            assertThat(meters.get("syncspace.revocation.dropped").tag("kind", "event").counter().count())
                    .isEqualTo(44.0);
            assertThat(meters.get("syncspace.revocation.dropped").tag("kind", "heartbeat").counter().count())
                    .isEqualTo(1.0);
            assertThat(meters.get("syncspace.revocation.failures").functionCounter().count()).isEqualTo(44.0);
        } finally {
            redisBack.countDown();
        }
        assertThat(small.flush(10_000)).isTrue();
        // Six went out; every refused one left a hole, so subscribers see that messages were lost.
        assertThat(seqs()).hasSize(6);
        assertThat(small.lastSeq()).isEqualTo(50L);
        assertThat(seqs().getLast()).isGreaterThan(6L);
        assertThat(meters.get("syncspace.revocation.publish").tag("kind", "event").tag("outcome", "published")
                .timer().count()).isEqualTo(6);
        small.shutdown();
    }

    @Test
    void publishLatencyAndFailuresAreMeasured() throws Exception {
        AtomicInteger calls = new AtomicInteger();
        doAnswer(inv -> {
            if (calls.incrementAndGet() == 1) throw new RedisConnectionFailureException("down");
            received.add(inv.getArgument(1));
            return 1L;
        }).when(redis).convertAndSend(eq(RevocationPublisher.CHANNEL), anyString());
        var meters = new io.micrometer.core.instrument.simple.SimpleMeterRegistry();
        var p = new RevocationPublisher(redis, mapper, RevocationSigner.development(),
                java.time.Clock.systemUTC(), meters, 100);
        p.user(UUID.randomUUID());
        p.user(UUID.randomUUID());
        p.heartbeat();
        assertThat(p.flush(5_000)).isTrue();
        assertThat(meters.get("syncspace.revocation.publish").tag("kind", "event").tag("outcome", "failed")
                .timer().count()).isEqualTo(1);
        assertThat(meters.get("syncspace.revocation.publish").tag("kind", "event").tag("outcome", "published")
                .timer().count()).isEqualTo(1);
        var beats = meters.get("syncspace.revocation.publish").tag("kind", "heartbeat").tag("outcome", "published")
                .timer();
        assertThat(beats.count()).isEqualTo(1);
        assertThat(beats.totalTime(java.util.concurrent.TimeUnit.NANOSECONDS)).isPositive();
        assertThat(meters.get("syncspace.revocation.failures").functionCounter().count()).isEqualTo(1.0);
        p.shutdown();
    }

    @Test
    void sentAtIsOnTheBackendClock() throws Exception {
        long before = System.currentTimeMillis();
        publisher.heartbeat();
        assertThat(publisher.flush(5_000)).isTrue();
        long sentAt = ((Number) SignedRevocations.open(received.getFirst()).get("sentAt")).longValue();
        assertThat(sentAt).isBetween(before, System.currentTimeMillis());
    }
}
