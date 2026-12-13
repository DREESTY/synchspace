package com.syncspace.document.attachment;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.syncspace.common.error.ApiException;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;

/** Upload checks are memory-hungry: never more than the configured number at once. */
class CheckGateTest {

    @Test
    void neverRunsMoreChecksAtOnceThanAllowed() throws Exception {
        CheckGate gate = new CheckGate(2, Duration.ofSeconds(10));
        AtomicInteger running = new AtomicInteger();
        AtomicInteger most = new AtomicInteger();
        ExecutorService pool = Executors.newFixedThreadPool(8);
        try {
            List<Future<Integer>> results = new ArrayList<>();
            for (int i = 0; i < 16; i++) {
                int n = i;
                results.add(pool.submit(() -> gate.run(() -> {
                    most.accumulateAndGet(running.incrementAndGet(), Math::max);
                    try {
                        Thread.sleep(20);
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                    }
                    running.decrementAndGet();
                    return n;
                })));
            }
            for (int i = 0; i < 16; i++) assertThat(results.get(i).get(10, TimeUnit.SECONDS)).isEqualTo(i);
        } finally {
            pool.shutdownNow();
        }
        assertThat(most.get()).isEqualTo(2);
    }

    @Test
    void aCallerThatCannotGetATurnInTimeGetsARetryableBusyError() throws Exception {
        CheckGate gate = new CheckGate(1, Duration.ofMillis(100));
        CountDownLatch holding = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        Thread holder = new Thread(() -> gate.run(() -> {
            holding.countDown();
            try {
                release.await();
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
            return null;
        }));
        holder.start();
        assertThat(holding.await(5, TimeUnit.SECONDS)).isTrue();
        assertThatThrownBy(() -> gate.run(() -> "never"))
                .isInstanceOfSatisfying(ApiException.class, e -> {
                    assertThat(e.getCode()).isEqualTo("UPLOAD_BUSY");
                    assertThat(e.getStatus().value()).isEqualTo(503);
                });
        release.countDown();
        holder.join(5000);
        // A failed check gives its turn back too.
        assertThatThrownBy(() -> gate.run(() -> {
            throw new IllegalStateException("bad file");
        })).isInstanceOf(IllegalStateException.class);
        assertThat(gate.run(() -> "ok")).isEqualTo("ok");
    }
}
