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
                Map<String, Object> e = mapper.readValue(new String(message.getBody(), StandardCharsets.UTF_8), Map.class);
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

    @Test
    void aFailedPublishIsCountedAndCarriedByTheNextHeartbeat() throws Exception {
        StringRedisTemplate redis = mock(StringRedisTemplate.class);
        var publisher = new RevocationPublisher(redis, mapper);
        doThrow(new RedisConnectionFailureException("down"))
                .when(redis)
                .convertAndSend(eq(RevocationPublisher.CHANNEL), anyString());

        // No transaction here: published at once, fails, and the change is not undone.
        publisher.grant(UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID());
        publisher.user(UUID.randomUUID());
        assertThat(publisher.failures()).isEqualTo(2);

        publisher.heartbeat(); // also fails while Redis is down: not counted as a lost event
        assertThat(publisher.failures()).isEqualTo(2);

        ArgumentCaptor<String> sent = ArgumentCaptor.forClass(String.class);
        verify(redis, times(3)).convertAndSend(eq(RevocationPublisher.CHANNEL), sent.capture());
        Map<?, ?> beat = mapper.readValue(sent.getAllValues().get(2), Map.class);
        assertThat(beat.get("scope")).isEqualTo("HEARTBEAT");
        assertThat(((Number) beat.get("failures")).longValue()).isEqualTo(2);
    }
}
