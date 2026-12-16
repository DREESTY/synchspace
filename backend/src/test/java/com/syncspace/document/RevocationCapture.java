package com.syncspace.document;

import com.syncspace.common.revocation.RevocationPublisher;
import com.syncspace.common.revocation.SignedRevocations;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import org.springframework.data.redis.connection.RedisConnectionFactory;
import org.springframework.data.redis.listener.ChannelTopic;
import org.springframework.data.redis.listener.RedisMessageListenerContainer;

/** Subscribes to the real Redis revocation channel and keeps what arrives, as a subscriber would see it. */
public final class RevocationCapture implements AutoCloseable {

    private final RedisMessageListenerContainer container = new RedisMessageListenerContainer();
    private final List<Map<String, Object>> events = new CopyOnWriteArrayList<>();

    public RevocationCapture(RedisConnectionFactory factory) {
        container.setConnectionFactory(factory);
        container.addMessageListener((message, pattern) -> {
            try {
                // As the collab server sees it: signed (Ed25519, development key) and numbered.
                Map<String, Object> event =
                        SignedRevocations.event(new String(message.getBody(), StandardCharsets.UTF_8));
                // Heartbeats (every second) are liveness, not events; RevocationHeartbeatTest covers them.
                if (!"HEARTBEAT".equals(event.get("scope"))) events.add(event);
            } catch (Exception e) {
                throw new IllegalStateException(e);
            }
        }, new ChannelTopic(RevocationPublisher.CHANNEL));
        container.afterPropertiesSet();
        container.start();
        try {
            // Subscription is asynchronous: wait until Redis confirms it.
            for (int i = 0; i < 100 && !container.isListening(); i++) Thread.sleep(20);
            Thread.sleep(100);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    public List<Map<String, Object>> events() {
        return events;
    }

    /** Waits briefly for publication (pub/sub is asynchronous) and returns everything received so far. */
    public List<Map<String, Object>> awaitAtLeast(int n) {
        try {
            for (int i = 0; i < 100 && events.size() < n; i++) Thread.sleep(20);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        return List.copyOf(events);
    }

    public void clear() {
        events.clear();
    }

    @Override
    public void close() throws Exception {
        container.stop();
        container.destroy();
    }
}
