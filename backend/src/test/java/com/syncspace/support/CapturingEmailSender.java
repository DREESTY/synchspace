package com.syncspace.support;

import com.syncspace.notification.email.EmailMessage;
import com.syncspace.notification.email.EmailSender;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;
import org.springframework.context.annotation.Primary;
import org.springframework.stereotype.Component;

/** Replaces SMTP in integration tests; can simulate transient delivery failures. */
@Component
@Primary
public class CapturingEmailSender implements EmailSender {

    private final List<EmailMessage> sent = new CopyOnWriteArrayList<>();
    private final AtomicInteger failNext = new AtomicInteger();

    @Override
    public void send(EmailMessage message) {
        if (failNext.getAndUpdate(n -> Math.max(0, n - 1)) > 0) {
            throw new IllegalStateException("simulated SMTP outage");
        }
        sent.add(message);
    }

    public List<EmailMessage> sent() { return sent; }

    public List<EmailMessage> sentTo(String to) {
        return sent.stream().filter(m -> m.to().equalsIgnoreCase(to)).toList();
    }

    public void failNext(int times) { failNext.set(times); }

    public void clear() {
        sent.clear();
        failNext.set(0);
    }
}
