package com.syncspace.auth.service;

import com.syncspace.auth.domain.EmailVerificationToken;
import com.syncspace.auth.domain.PasswordResetToken;
import com.syncspace.auth.repository.EmailVerificationTokenRepository;
import com.syncspace.auth.repository.PasswordResetTokenRepository;
import com.syncspace.common.outbox.OutboxService;
import com.syncspace.common.security.SecretBox;
import com.syncspace.common.security.SecureTokens;
import com.syncspace.common.security.SecurityProperties;
import java.time.Clock;
import java.time.Instant;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;
import org.springframework.stereotype.Component;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

/**
 * Issues single-use tokens (hash stored; older outstanding tokens of the same kind invalidated)
 * and enqueues the email through the outbox with the raw token sealed (AES-GCM).
 */
@Component
public class AuthMailer {

    private final EmailVerificationTokenRepository verifyTokens;
    private final PasswordResetTokenRepository resetTokens;
    private final OutboxService outbox;
    private final SecretBox box;
    private final SecurityProperties props;
    private final Clock clock;

    public AuthMailer(EmailVerificationTokenRepository verifyTokens, PasswordResetTokenRepository resetTokens,
            OutboxService outbox, SecretBox box, SecurityProperties props, Clock clock) {
        this.verifyTokens = verifyTokens;
        this.resetTokens = resetTokens;
        this.outbox = outbox;
        this.box = box;
        this.props = props;
        this.clock = clock;
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public void sendVerification(UUID userId, String to, String name) {
        Instant now = clock.instant();
        verifyTokens.invalidateOutstanding(userId, false, now);
        String raw = SecureTokens.newToken();
        verifyTokens.save(EmailVerificationToken.issue(userId, SecureTokens.sha256(raw), null,
                now.plus(props.tokens().emailVerificationTtl()), now));
        enqueue(AuthEvents.EMAIL_VERIFY, userId, to, name, raw);
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public void sendNewEmailVerification(UUID userId, String newEmail, String name) {
        Instant now = clock.instant();
        verifyTokens.invalidateOutstanding(userId, true, now);
        String raw = SecureTokens.newToken();
        verifyTokens.save(EmailVerificationToken.issue(userId, SecureTokens.sha256(raw), newEmail,
                now.plus(props.tokens().emailVerificationTtl()), now));
        enqueue(AuthEvents.EMAIL_VERIFY_NEW_ADDRESS, userId, newEmail, name, raw);
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public void sendPasswordReset(UUID userId, String to, String name) {
        Instant now = clock.instant();
        resetTokens.invalidateOutstanding(userId, now);
        String raw = SecureTokens.newToken();
        resetTokens.save(PasswordResetToken.issue(userId, SecureTokens.sha256(raw),
                now.plus(props.tokens().passwordResetTtl()), now));
        enqueue(AuthEvents.EMAIL_PASSWORD_RESET, userId, to, name, raw);
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public void sendNotice(String eventType, UUID userId, String to, String name) {
        enqueue(eventType, userId, to, name, null);
    }

    private void enqueue(String type, UUID userId, String to, String name, String rawToken) {
        Map<String, Object> payload = new HashMap<>();
        payload.put("to", to);
        payload.put("name", name);
        if (rawToken != null) payload.put("secret", box.seal(rawToken));
        outbox.enqueue("USER", userId, type, payload);
    }
}
