package com.syncspace.common.revocation;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.data.redis.RedisConnectionFailureException;
import org.springframework.data.redis.connection.RedisConnectionFactory;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.listener.ChannelTopic;
import org.springframework.data.redis.listener.RedisMessageListenerContainer;
import com.syncspace.document.DocumentApiTestBase;

/**
 * The revocation channel's heartbeat: how the collab server tells a quiet channel from a broken
 * one, and learns that an event was lost (ARCHITECTURE §4a).
 */
class RevocationHeartbeatTest extends DocumentApiTestBase {

    private final ObjectMapper mapper = new ObjectMapper();

    @Autowired RedisConnectionFactory redisFactory;

    @Test
    @SuppressWarnings("unchecked")
    void heartbeatsArriveOnTheRealChannelEverySecond() throws Exception {
        List<Map<String, Object>> beats = new CopyOnWriteArrayList<>();
        var container = new RedisMessageListenerContainer();
        container.setConnectionFactory(redisFactory);
        container.addMessageListener((message, pattern) -> {
            try {
                Map<String, Object> e = SignedRevocations.event(new String(message.getBody(), StandardCharsets.UTF_8));
                if ("HEARTBEAT".equals(e.get("scope"))) beats.add(e);
            } catch (Exception ex) {
                throw new IllegalStateException(ex);
            }
        }, new ChannelTopic(RevocationPublisher.CHANNEL));
        container.afterPropertiesSet();
        container.start();
        try {
            for (int i = 0; i < 100 && beats.size() < 3; i++) Thread.sleep(50);
            assertThat(beats).hasSizeGreaterThanOrEqualTo(3);
            Map<String, Object> first = beats.getFirst();
            assertThat(UUID.fromString((String) first.get("instance"))).isNotNull();
            assertThat(beats).allSatisfy(b -> {
                assertThat(b.get("instance")).isEqualTo(first.get("instance"));
                assertThat(((Number) b.get("failures")).longValue()).isZero();
            });
        } finally {
            container.stop();
            container.destroy();
        }
    }

    @Autowired RevocationPublisher publisher;

    /** B2 over the real channel: 32 threads publishing at once; a subscriber sees seq strictly +1. */
    @Test
    void concurrentEventsArriveSignedAndStrictlyInOrderOnTheRealChannel() throws Exception {
        List<Map<String, Object>> got = new CopyOnWriteArrayList<>();
        // A plain subscription, not a listener container: the container hands messages to a thread
        // pool, which would reorder them here. The connection delivers them as Redis sends them.
        var connection = redisFactory.getConnection();
        var subscriber = new Thread(() -> connection.subscribe((message, pattern) ->
                got.add(SignedRevocations.open(new String(message.getBody(), StandardCharsets.UTF_8))),
                RevocationPublisher.CHANNEL.getBytes(StandardCharsets.UTF_8)));
        subscriber.setDaemon(true);
        subscriber.start();
        var pool = java.util.concurrent.Executors.newFixedThreadPool(32);
        try {
            for (int i = 0; i < 200 && got.isEmpty(); i++) Thread.sleep(20); // the next heartbeat
            var start = new java.util.concurrent.CyclicBarrier(32);
            List<java.util.concurrent.Future<?>> done = new java.util.ArrayList<>();
            for (int t = 0; t < 32; t++) {
                done.add(pool.submit(() -> {
                    start.await();
                    for (int i = 0; i < 5; i++) publisher.user(UUID.randomUUID());
                    return null;
                }));
            }
            for (var f : done) f.get();
            assertThat(publisher.flush(60_000)).isTrue();
            for (int i = 0; i < 200 && got.stream().filter(e -> isUser(e)).count() < 160; i++) Thread.sleep(25);
            List<Map<String, Object>> mine = got.stream()
                    .filter(e -> publisher.instance().equals(e.get("instance"))).toList();
            assertThat(mine.stream().filter(RevocationHeartbeatTest::isUser).count()).isEqualTo(160);
            for (int i = 1; i < mine.size(); i++) {
                assertThat(((Number) mine.get(i).get("seq")).longValue())
                        .isEqualTo(((Number) mine.get(i - 1).get("seq")).longValue() + 1);
            }
        } finally {
            pool.shutdownNow();
            if (connection.getSubscription() != null) connection.getSubscription().close();
            connection.close();
        }
    }

    @SuppressWarnings("unchecked")
    private static boolean isUser(Map<String, Object> payload) {
        return "USER".equals(((Map<String, Object>) payload.get("event")).get("scope"));
    }

    @Test
    void aFailedPublishIsCountedAndCarriedByTheNextHeartbeat() throws Exception {
        StringRedisTemplate redis = mock(StringRedisTemplate.class);
        var publisher = new RevocationPublisher(redis, mapper, RevocationSigner.development());
        doThrow(new RedisConnectionFailureException("down"))
                .when(redis)
                .convertAndSend(eq(RevocationPublisher.CHANNEL), anyString());

        // No transaction here: published at once, fails, and the change is not undone.
        publisher.grant(UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID());
        publisher.user(UUID.randomUUID());
        assertThat(publisher.flush(5_000)).isTrue(); // sent by the publisher thread, in order
        assertThat(publisher.failures()).isEqualTo(2);

        publisher.heartbeat(); // also fails while Redis is down: not counted as a lost event
        assertThat(publisher.flush(5_000)).isTrue();
        assertThat(publisher.failures()).isEqualTo(2);

        ArgumentCaptor<String> sent = ArgumentCaptor.forClass(String.class);
        verify(redis, times(3)).convertAndSend(eq(RevocationPublisher.CHANNEL), sent.capture());
        Map<?, ?> beat = SignedRevocations.event(sent.getAllValues().get(2));
        assertThat(beat.get("scope")).isEqualTo("HEARTBEAT");
        assertThat(((Number) beat.get("failures")).longValue()).isEqualTo(2);
    }
}
