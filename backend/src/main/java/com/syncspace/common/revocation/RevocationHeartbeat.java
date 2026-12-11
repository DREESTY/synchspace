package com.syncspace.common.revocation;

import java.time.Duration;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.SmartLifecycle;
import org.springframework.stereotype.Component;

/**
 * Publishes {@link RevocationPublisher#heartbeat()} on its own thread, so a slow scheduled job
 * (purges, the outbox) never delays it: a late heartbeat makes the collab server re-check writers
 * with the backend, which is safe but costs requests. {@code syncspace.collab.heartbeat-interval}
 * (default 1 s; zero disables it). The collab server's write lease must be longer than this.
 */
@Component
public class RevocationHeartbeat implements SmartLifecycle {

    private final RevocationPublisher publisher;
    private final Duration interval;
    private ScheduledExecutorService executor;

    public RevocationHeartbeat(
            RevocationPublisher publisher,
            @Value("${syncspace.collab.heartbeat-interval:PT1S}") Duration interval) {
        this.publisher = publisher;
        this.interval = interval;
    }

    @Override
    public synchronized void start() {
        if (executor != null || interval.isZero() || interval.isNegative()) return;
        executor = Executors.newSingleThreadScheduledExecutor(r -> {
            Thread t = new Thread(r, "revocation-heartbeat");
            t.setDaemon(true);
            return t;
        });
        long ms = interval.toMillis();
        executor.scheduleAtFixedRate(publisher::heartbeat, 0, ms, TimeUnit.MILLISECONDS);
    }

    @Override
    public synchronized void stop() {
        if (executor == null) return;
        executor.shutdownNow();
        executor = null;
    }

    @Override
    public synchronized boolean isRunning() {
        return executor != null;
    }
}
