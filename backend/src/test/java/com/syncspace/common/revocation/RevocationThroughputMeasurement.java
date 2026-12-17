package com.syncspace.common.revocation;

import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.ObjectMapper;
import io.micrometer.core.instrument.Gauge;
import io.micrometer.core.instrument.Timer;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.MethodOrderer;
import org.junit.jupiter.api.Order;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestMethodOrder;
import org.junit.jupiter.api.condition.EnabledIfSystemProperty;
import org.springframework.data.redis.connection.RedisStandaloneConfiguration;
import org.springframework.data.redis.connection.lettuce.LettuceConnectionFactory;
import org.springframework.data.redis.core.StringRedisTemplate;

/**
 * Phase 5 M5: revocation signing throughput and the publisher queue under bursts, measured, not
 * asserted against a target. Off by default (it needs the local Redis of
 * {@code infra/docker-compose.yml} and takes tens of seconds); run with
 *
 * <pre>./mvnw -B -ntp test -Dtest=RevocationThroughputMeasurement -Dsyncspace.measure=true</pre>
 *
 * Figures are for the machine it runs on, not production capacity.
 */
@EnabledIfSystemProperty(named = "syncspace.measure", matches = "true")
@TestMethodOrder(MethodOrderer.OrderAnnotation.class) // signing() first: its cold figure needs a cold JVM
class RevocationThroughputMeasurement {

    private static final byte[] PAYLOAD = ("{\"scope\":\"USER\",\"userId\":\"" + UUID.randomUUID()
            + "\",\"seq\":1,\"sentAt\":1797000000000,\"instance\":\"" + UUID.randomUUID() + "\"}")
            .getBytes(StandardCharsets.UTF_8);

    @Test
    @Order(1)
    void signing() {
        RevocationSigner signer = RevocationSigner.development();
        // Cold: the first signatures, as M2r measured them (JIT not warmed up).
        long cold = System.nanoTime();
        for (int i = 0; i < 200; i++) signer.sign(PAYLOAD);
        double coldMs = (System.nanoTime() - cold) / 1e6 / 200;
        for (int i = 0; i < 5_000; i++) signer.sign(PAYLOAD); // warm-up
        int n = 10_000;
        long[] each = new long[n];
        long t0 = System.nanoTime();
        for (int i = 0; i < n; i++) {
            long s = System.nanoTime();
            signer.sign(PAYLOAD);
            each[i] = System.nanoTime() - s;
        }
        double seconds = (System.nanoTime() - t0) / 1e9;
        java.util.Arrays.sort(each);
        System.out.printf(
                "M5 signing: cold %.3f ms/signature; warm %.0f signatures/s on one thread"
                        + " (p50 %.1f µs, p99 %.1f µs, max %.1f µs)%n",
                coldMs, n / seconds, each[n / 2] / 1e3, each[(int) (n * 0.99)] / 1e3, each[n - 1] / 1e3);
        assertThat(n / seconds).isPositive();
    }

    /**
     * Where the time goes: the signer creates a Signature and calls initSign for every message.
     * The same signature computed with one Signature object initialised once (an investigation,
     * not the production path).
     */
    @Test
    @Order(2)
    void signingWithOneInitialisedSignature() throws Exception {
        java.security.KeyPairGenerator g = java.security.KeyPairGenerator.getInstance("Ed25519");
        java.security.PrivateKey key = g.generateKeyPair().getPrivate();
        java.security.Signature fresh = null;
        int n = 3_000;
        for (int i = 0; i < 1_000; i++) { // warm-up (the sign() code is shared by both paths)
            fresh = java.security.Signature.getInstance("Ed25519");
            fresh.initSign(key);
            fresh.update(PAYLOAD);
            fresh.sign();
        }
        long t0 = System.nanoTime();
        for (int i = 0; i < n; i++) {
            java.security.Signature s = java.security.Signature.getInstance("Ed25519");
            s.initSign(key);
            s.update(PAYLOAD);
            s.sign();
        }
        double perFresh = (System.nanoTime() - t0) / 1e6 / n;
        java.security.Signature reused = java.security.Signature.getInstance("Ed25519");
        reused.initSign(key);
        t0 = System.nanoTime();
        for (int i = 0; i < n; i++) {
            reused.update(PAYLOAD);
            reused.sign();
        }
        double perReused = (System.nanoTime() - t0) / 1e6 / n;
        System.out.printf(
                "M5 signing breakdown: getInstance+initSign+sign %.3f ms; sign alone (one initialised"
                        + " Signature) %.3f ms; provider %s; java %s%n",
                perFresh, perReused, reused.getProvider().getName(), System.getProperty("java.version"));
        assertThat(perReused).isPositive();
    }

    @Test
    @Order(3)
    void publisherQueueUnderBursts() throws Exception {
        LettuceConnectionFactory factory =
                new LettuceConnectionFactory(new RedisStandaloneConfiguration("localhost", 6379));
        factory.afterPropertiesSet();
        try {
            StringRedisTemplate redis = new StringRedisTemplate(factory);
            redis.afterPropertiesSet();
            SimpleMeterRegistry meters = new SimpleMeterRegistry();
            RevocationPublisher publisher = new RevocationPublisher(
                    redis, new ObjectMapper(), RevocationSigner.development(), Clock.systemUTC(), meters, 10_000);
            // Warm-up: the signer and the Redis connection.
            for (int i = 0; i < 1_000; i++) publisher.user(UUID.randomUUID());
            assertThat(publisher.flush(60_000)).isTrue();
            Gauge depth = meters.get("syncspace.revocation.queue.depth").gauge();
            for (int burst : new int[] {1_000, 3_000}) {
                Timer before = meters.get("syncspace.revocation.publish").tag("kind", "event").tag("outcome", "published").timer();
                long countBefore = before.count();
                double totalBefore = before.totalTime(TimeUnit.MILLISECONDS);
                List<Double> depths = new ArrayList<>();
                Thread sampler = new Thread(() -> {
                    while (!Thread.currentThread().isInterrupted()) {
                        depths.add(depth.value());
                        try {
                            Thread.sleep(5);
                        } catch (InterruptedException e) {
                            return;
                        }
                    }
                });
                sampler.start();
                long t0 = System.nanoTime();
                // Several request threads at once, as a burst of revocations would come.
                List<Thread> producers = new ArrayList<>();
                for (int t = 0; t < 8; t++) {
                    int share = burst / 8;
                    Thread p = new Thread(() -> {
                        for (int i = 0; i < share; i++) publisher.user(UUID.randomUUID());
                    });
                    producers.add(p);
                    p.start();
                }
                for (Thread p : producers) p.join();
                double queuedMs = (System.nanoTime() - t0) / 1e6;
                assertThat(publisher.flush(120_000)).isTrue();
                double drainedMs = (System.nanoTime() - t0) / 1e6;
                sampler.interrupt();
                sampler.join();
                Timer after = meters.get("syncspace.revocation.publish").tag("kind", "event").tag("outcome", "published").timer();
                long sent = after.count() - countBefore;
                double meanMs = (after.totalTime(TimeUnit.MILLISECONDS) - totalBefore) / Math.max(1, sent);
                double maxDepth = depths.stream().mapToDouble(Double::doubleValue).max().orElse(0);
                double dropped = meters.get("syncspace.revocation.dropped").tag("kind", "event").counter().count();
                // Every event of the burst was sent: Redis was there, nothing failed or was dropped.
                assertThat(sent).isEqualTo((burst / 8) * 8);
                assertThat(dropped).isZero();
                System.out.printf(
                        "M5 publisher: burst of %d events queued in %.0f ms, all sent after %.0f ms"
                                + " (%.0f events/s); max queue depth %.0f; mean queue-to-sent %.0f ms;"
                                + " dropped so far %.0f%n",
                        (burst / 8) * 8, queuedMs, drainedMs, sent / (drainedMs / 1000), maxDepth, meanMs, dropped);
            }
            publisher.shutdown();
        } finally {
            factory.destroy();
        }
    }
}
