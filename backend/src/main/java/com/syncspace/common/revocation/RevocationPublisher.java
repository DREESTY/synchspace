package com.syncspace.common.revocation;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.FunctionCounter;
import io.micrometer.core.instrument.Gauge;
import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.Timer;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import jakarta.annotation.PreDestroy;
import java.time.Clock;
import java.util.ArrayList;
import java.util.Collection;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

/**
 * Tells long-lived connections (the collab server's document rooms, M4) that access may have
 * shrunk, so they re-authorise with the backend and close connections that lost it.
 *
 * <p>Events are published on Redis channel {@value #CHANNEL} <b>after the transaction commits</b>:
 * a rolled-back change publishes nothing, and a subscriber that re-authorises on receipt always
 * reads the committed state. An event carries no decision, only what to re-check:
 * <pre>
 * {"scope":"DOCUMENT","workspaceId":"…","documentIds":["…"]}   visibility, owner, trash, purge
 * {"scope":"GRANT","workspaceId":"…","documentId":"…","userId":"…"}   one member's grant
 * {"scope":"MEMBER","workspaceId":"…","userId":"…"}             left, removed, role changed
 * {"scope":"WORKSPACE","workspaceId":"…"}                        archived, deleted, purged
 * {"scope":"SESSION","userId":"…","sessionId":"…"}             logout, session revoked, refresh reuse
 * {"scope":"USER","userId":"…"}                                 password changed or reset (token version)
 * {"scope":"HEARTBEAT","instance":"…","failures":n}             every second (RevocationHeartbeat)
 * </pre>
 * REST requests need none of this: every request re-reads membership and grants.
 *
 * <p><b>Lost events are made visible, not hidden.</b> Pub/sub keeps nothing, so a subscriber
 * cannot tell a quiet channel from a broken one. The heartbeat tells it: it carries this
 * instance's id and the number of events it failed to publish. A subscriber that stops receiving
 * heartbeats, or sees the failure count change, knows events may have been lost and stops trusting
 * the channel until it has re-checked (ARCHITECTURE §4a, "write lease").
 *
 * <p><b>Signed and ordered (Phase 5 M2r).</b> Every message, events and heartbeats alike, goes out
 * signed with Ed25519 ({@link RevocationSigner}) with this instance's next sequence number. One
 * publisher thread assigns the number, signs and publishes, in that order, one message at a time,
 * on the shared Redis connection: subscribers receive strictly increasing numbers, so a lost or
 * suppressed message shows up as a hole at the very next one, and a replayed one is refused. A
 * message that cannot be signed or published still uses up its number (a hole) and counts as a
 * failure; one that cannot even be queued does too. None of it ever affects the transaction, and no
 * request thread waits for Redis. A rolled-back transaction publishes nothing and uses no number.
 * Large DOCUMENT events are split into chunks of at most {@value #MAX_DOCUMENT_IDS} ids, so every
 * message stays far below the collab server's 64 KiB limit.
 *
 * <p><b>Capacity.</b> Ed25519 signing in the JDK measured ≈3.7 ms per message (Phase 5 M2r), so one
 * instance publishes at most ≈270 messages per second; M5 measures the queue under realistic load.
 * Metrics: {@code syncspace.revocation.queue.depth} (gauge), {@code syncspace.revocation.publish}
 * (timer from queueing to the end of the publish, tagged {@code kind} = event/heartbeat and
 * {@code outcome} = published/failed), {@code syncspace.revocation.dropped} (counter: refused by a
 * full or stopped queue, tagged {@code kind}) and {@code syncspace.revocation.failures} (events
 * not delivered since start, the value heartbeats carry).
 */
@Component
public class RevocationPublisher {

    public static final String CHANNEL = "collab:revocations";
    static final int MAX_DOCUMENT_IDS = 500;
    static final int QUEUE_CAPACITY = 10_000;
    private static final Logger log = LoggerFactory.getLogger(RevocationPublisher.class);

    private final StringRedisTemplate redis;
    private final ObjectMapper mapper;
    private final RevocationSigner signer;
    private final Clock clock;
    private final String instance = UUID.randomUUID().toString();
    private final AtomicLong failures = new AtomicLong();
    /**
     * Held by the publisher thread from numbering to publishing, so numbers go out in order. Only
     * that thread sends; {@link #seq} is atomic so that a message refused by the queue can use up
     * its number without waiting for a send in progress.
     */
    private final Object lock = new Object();
    /** Queue time and queue order agree: a message's sentAt never precedes an earlier one's. */
    private final Object queueLock = new Object();
    private final AtomicLong seq = new AtomicLong();
    private final ThreadPoolExecutor worker;
    private static final long REFUSAL_LOG_INTERVAL_NANOS = TimeUnit.SECONDS.toNanos(10);
    private final AtomicLong lastRefusalLog = new AtomicLong(System.nanoTime() - REFUSAL_LOG_INTERVAL_NANOS);
    private final Timer eventsPublished;
    private final Timer eventsFailed;
    private final Timer heartbeatsPublished;
    private final Timer heartbeatsFailed;
    private final Counter eventsDropped;
    private final Counter heartbeatsDropped;

    @Autowired
    public RevocationPublisher(
            StringRedisTemplate redis, ObjectMapper mapper, RevocationSigner signer, MeterRegistry meters) {
        this(redis, mapper, signer, Clock.systemUTC(), meters, QUEUE_CAPACITY);
    }

    /** For tests: a private meter registry. */
    RevocationPublisher(StringRedisTemplate redis, ObjectMapper mapper, RevocationSigner signer) {
        this(redis, mapper, signer, Clock.systemUTC(), new SimpleMeterRegistry(), QUEUE_CAPACITY);
    }

    RevocationPublisher(StringRedisTemplate redis, ObjectMapper mapper, RevocationSigner signer, Clock clock,
            MeterRegistry meters, int queueCapacity) {
        this.redis = redis;
        this.mapper = mapper;
        this.signer = signer;
        this.clock = clock;
        this.worker = new ThreadPoolExecutor(1, 1, 0, TimeUnit.MILLISECONDS,
                new ArrayBlockingQueue<>(queueCapacity), r -> {
                    Thread t = new Thread(r, "revocation-publisher");
                    t.setDaemon(true);
                    return t;
                });
        Gauge.builder("syncspace.revocation.queue.depth", worker, w -> w.getQueue().size())
                .description("Revocation messages waiting to be signed and published")
                .register(meters);
        FunctionCounter.builder("syncspace.revocation.failures", failures, AtomicLong::get)
                .description("Revocation events not delivered since start (carried by heartbeats)")
                .register(meters);
        this.eventsPublished = publishTimer(meters, "event", "published");
        this.eventsFailed = publishTimer(meters, "event", "failed");
        this.heartbeatsPublished = publishTimer(meters, "heartbeat", "published");
        this.heartbeatsFailed = publishTimer(meters, "heartbeat", "failed");
        this.eventsDropped = droppedCounter(meters, "event");
        this.heartbeatsDropped = droppedCounter(meters, "heartbeat");
        log.info("Revocation messages signed with key {}", signer.keyId());
    }

    private static Timer publishTimer(MeterRegistry meters, String kind, String outcome) {
        return Timer.builder("syncspace.revocation.publish")
                .description("From queueing to the end of signing and publishing")
                .tag("kind", kind)
                .tag("outcome", outcome)
                .register(meters);
    }

    private static Counter droppedCounter(MeterRegistry meters, String kind) {
        return Counter.builder("syncspace.revocation.dropped")
                .description("Revocation messages refused by a full or stopped queue")
                .tag("kind", kind)
                .register(meters);
    }

    public void documents(UUID workspaceId, Collection<UUID> documentIds) {
        if (documentIds.isEmpty()) return;
        List<String> ids = new ArrayList<>();
        documentIds.forEach(id -> ids.add(id.toString()));
        for (int i = 0; i < ids.size(); i += MAX_DOCUMENT_IDS) {
            List<String> chunk = List.copyOf(ids.subList(i, Math.min(ids.size(), i + MAX_DOCUMENT_IDS)));
            publish(event("DOCUMENT", workspaceId).with("documentIds", chunk));
        }
    }

    public void grant(UUID workspaceId, UUID documentId, UUID userId) {
        publish(event("GRANT", workspaceId).with("documentId", documentId.toString()).with("userId", userId.toString()));
    }

    public void member(UUID workspaceId, UUID userId) {
        publish(event("MEMBER", workspaceId).with("userId", userId.toString()));
    }

    public void workspace(UUID workspaceId) {
        publish(event("WORKSPACE", workspaceId));
    }

    /** One session ended: its access tokens stop working at once (SessionJwtAuthenticationConverter). */
    public void session(UUID userId, UUID sessionId) {
        Event e = new Event();
        e.put("scope", "SESSION");
        publish(e.with("userId", userId.toString()).with("sessionId", sessionId.toString()));
    }

    /** Every access token of the user stopped working (token version bumped). */
    public void user(UUID userId) {
        Event e = new Event();
        e.put("scope", "USER");
        publish(e.with("userId", userId.toString()));
    }

    /**
     * Queues a heartbeat (RevocationHeartbeat calls this every second). Its failure count is read
     * when it is sent, after every event queued before it. A heartbeat that can't be queued is
     * skipped: subscribers notice the missing heartbeat.
     */
    public void heartbeat() {
        try {
            synchronized (queueLock) {
                long at = clock.millis();
                long queuedNanos = System.nanoTime();
                worker.execute(() -> {
                    Event e = new Event();
                    e.put("scope", "HEARTBEAT");
                    e.put("instance", instance);
                    e.put("failures", failures.get());
                    send(e, at, queuedNanos, false);
                });
            }
        } catch (RejectedExecutionException ex) {
            heartbeatsDropped.increment();
            log.debug("Revocation heartbeat skipped: publisher queue full or stopped");
        }
    }

    /** Events this instance could not publish since it started (carried by every heartbeat). */
    public long failures() {
        return failures.get();
    }

    /** The last number used (sent, failed or skipped). */
    long lastSeq() {
        return seq.get();
    }

    /** This instance's id (in every heartbeat). */
    public String instance() {
        return instance;
    }

    /** The signing key's id (never the key). */
    public String keyId() {
        return signer.keyId();
    }

    /** Waits until everything queued so far has been sent or has failed (tests, shutdown). */
    public boolean flush(long timeoutMs) {
        long deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs);
        CountDownLatch done = new CountDownLatch(1);
        try {
            while (true) {
                try {
                    worker.execute(done::countDown);
                    break;
                } catch (RejectedExecutionException e) {
                    // Queue full: wait for room (never from a request thread; tests and shutdown).
                    if (worker.isShutdown() || System.nanoTime() > deadline) return false;
                    Thread.sleep(5);
                }
            }
            return done.await(Math.max(0, deadline - System.nanoTime()), TimeUnit.NANOSECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return false;
        }
    }

    @PreDestroy
    void shutdown() {
        worker.shutdown();
        try {
            if (!worker.awaitTermination(2, TimeUnit.SECONDS)) worker.shutdownNow();
        } catch (InterruptedException e) {
            worker.shutdownNow();
            Thread.currentThread().interrupt();
        }
    }

    private static Event event(String scope, UUID workspaceId) {
        Event e = new Event();
        e.put("scope", scope);
        e.put("workspaceId", workspaceId.toString());
        return e;
    }

    /** Registers the event to go out once the current transaction commits (at once if there is none). */
    private void publish(Event event) {
        if (!TransactionSynchronizationManager.isSynchronizationActive()) {
            enqueue(event);
            return;
        }
        TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
            @Override
            public void afterCommit() {
                enqueue(event);
            }
        });
    }

    private void enqueue(Event event) {
        try {
            synchronized (queueLock) {
                long at = clock.millis();
                long queuedNanos = System.nanoTime();
                worker.execute(() -> send(event, at, queuedNanos, true));
            }
        } catch (RejectedExecutionException e) {
            // Not sent: use up a number so subscribers see the hole at the next message, and count it.
            seq.incrementAndGet();
            failures.incrementAndGet();
            eventsDropped.increment();
            // Rate-limited: this runs on the request thread, and a full queue means many of these.
            long now = System.nanoTime();
            long last = lastRefusalLog.get();
            if (now - last >= REFUSAL_LOG_INTERVAL_NANOS && lastRefusalLog.compareAndSet(last, now)) {
                log.warn("Could not queue revocation events: publisher queue full or stopped ({} refused so far)",
                        (long) eventsDropped.count());
            }
        }
    }

    /**
     * On the publisher thread: number, sign, publish. A failure leaves a hole and never throws.
     *
     * <p>{@code sentAt} is when the message was queued (for an event: right after its commit), not
     * when the thread got to it. A heartbeat vouches for everything queued before it, so it must
     * not claim a later time: if the queue backs up (Redis slow, a burst of events), heartbeats
     * arrive old, the collab server finds them stale and asks the backend before applying writes.
     */
    private void send(Event event, long sentAt, long queuedNanos, boolean counts) {
        synchronized (lock) {
            long n = seq.incrementAndGet();
            try {
                Envelope envelope = new Envelope(1, instance, n, sentAt, event);
                String message = signer.sign(mapper.writeValueAsBytes(envelope));
                redis.convertAndSend(CHANNEL, message);
                (counts ? eventsPublished : heartbeatsPublished)
                        .record(System.nanoTime() - queuedNanos, TimeUnit.NANOSECONDS);
            } catch (JsonProcessingException | RuntimeException e) {
                (counts ? eventsFailed : heartbeatsFailed)
                        .record(System.nanoTime() - queuedNanos, TimeUnit.NANOSECONDS);
                // The change is committed either way. The event is not retried: the hole in the
                // sequence (and the next heartbeat's failure count) makes subscribers re-check all.
                if (counts) failures.incrementAndGet();
                log.warn("Could not publish revocation {} (seq {}): {}", event.get("scope"), n,
                        e.getClass().getSimpleName());
            }
        }
    }

    /** The signed payload. Field order is fixed (record components). */
    record Envelope(int v, String instance, long seq, long sentAt, Object event) {}

    private static final class Event extends LinkedHashMap<String, Object> {
        Event with(String key, Object value) {
            put(key, value);
            return this;
        }
    }
}
