package com.syncspace.document.attachment;

import com.syncspace.common.error.ApiException;
import java.time.Duration;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.function.Supplier;
import org.springframework.http.HttpStatus;

/**
 * Lets at most {@code permits} upload checks run at once on this server. Decoding an image can take
 * far more memory than the file's size (a ~400 KB progressive 8192×8192 JPEG needs ~400 MB of native
 * memory, outside the Java heap), so parallel confirms must not each get to decode. A caller waits
 * its turn (fairly) up to {@code wait}, then gets a retryable 503 {@code UPLOAD_BUSY}.
 */
final class CheckGate {

    private final Semaphore permits;
    private final Duration wait;

    CheckGate(int permits, Duration wait) {
        this.permits = new Semaphore(Math.max(1, permits), true);
        this.wait = wait;
    }

    <T> T run(Supplier<T> work) {
        boolean acquired;
        try {
            acquired = permits.tryAcquire(wait.toMillis(), TimeUnit.MILLISECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            acquired = false;
        }
        if (!acquired) {
            throw new ApiException(HttpStatus.SERVICE_UNAVAILABLE, "UPLOAD_BUSY",
                    "Lots of files are being checked right now. Try again in a moment.");
        }
        try {
            return work.get();
        } finally {
            permits.release();
        }
    }
}
