package com.syncspace.support;

import com.syncspace.common.outbox.OutboxEvent;
import com.syncspace.common.outbox.OutboxHandler;
import com.syncspace.common.security.SecretBox;
import com.syncspace.notification.email.EmailMessage;
import java.util.Set;
import org.springframework.stereotype.Component;

/** Test-only event type that emails the decrypted secret, exercising the outbox end-to-end. */
@Component
public class TestOutboxHandler implements OutboxHandler {

    public static final String TYPE = "TEST_EVENT";

    private final CapturingEmailSender email;
    private final SecretBox box;

    public TestOutboxHandler(CapturingEmailSender email, SecretBox box) {
        this.email = email;
        this.box = box;
    }

    @Override
    public boolean supports(String eventType) {
        return TYPE.equals(eventType);
    }

    @Override
    public void handle(OutboxEvent event) {
        email.send(new EmailMessage(event.payload().get("to").asText(), "test",
                box.open(event.payload().get("secret").asText()), null));
    }

    @Override
    public Set<String> sensitiveFields() {
        return Set.of("secret");
    }
}
