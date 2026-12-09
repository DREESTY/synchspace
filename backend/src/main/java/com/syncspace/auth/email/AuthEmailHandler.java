package com.syncspace.auth.email;

import com.syncspace.auth.service.AuthEvents;
import com.syncspace.common.outbox.OutboxEvent;
import com.syncspace.common.outbox.OutboxHandler;
import com.syncspace.common.security.SecretBox;
import com.syncspace.common.security.SecurityProperties;
import com.syncspace.notification.email.EmailMessage;
import com.syncspace.notification.email.EmailSender;
import java.util.Set;
import org.springframework.stereotype.Component;
import org.springframework.web.util.HtmlUtils;

/**
 * Renders authentication emails. Tokens travel in the URL fragment ({@code #token=…}) so they are
 * never sent to any server in a request line, Referer header or access log.
 */
@Component
public class AuthEmailHandler implements OutboxHandler {

    private static final Set<String> TYPES = Set.of(AuthEvents.EMAIL_VERIFY, AuthEvents.EMAIL_VERIFY_NEW_ADDRESS,
            AuthEvents.EMAIL_PASSWORD_RESET, AuthEvents.EMAIL_PASSWORD_CHANGED, AuthEvents.EMAIL_EMAIL_CHANGED);

    private final EmailSender sender;
    private final SecretBox box;
    private final SecurityProperties props;

    public AuthEmailHandler(EmailSender sender, SecretBox box, SecurityProperties props) {
        this.sender = sender;
        this.box = box;
        this.props = props;
    }

    @Override
    public boolean supports(String eventType) {
        return TYPES.contains(eventType);
    }

    @Override
    public Set<String> sensitiveFields() {
        return Set.of("secret");
    }

    @Override
    public void handle(OutboxEvent event) throws Exception {
        String to = event.payload().path("to").asText();
        String name = event.payload().path("name").asText("there");
        String secret = event.payload().hasNonNull("secret") ? box.open(event.payload().get("secret").asText()) : null;
        String base = props.appBaseUrl().replaceAll("/+$", "");

        EmailMessage message = switch (event.eventType()) {
            case AuthEvents.EMAIL_VERIFY -> withLink(to, "Verify your SyncSpace email", name,
                    "Confirm your email address to finish creating your SyncSpace account.",
                    "Verify email", base + "/verify-email#token=" + secret,
                    "This link expires in " + hours(props.tokens().emailVerificationTtl()) + ". If you didn't sign up, you can ignore this email.");
            case AuthEvents.EMAIL_VERIFY_NEW_ADDRESS -> withLink(to, "Confirm your new SyncSpace email", name,
                    "Confirm this address to make it the sign-in email for your SyncSpace account.",
                    "Confirm new email", base + "/verify-email#token=" + secret,
                    "This link expires in " + hours(props.tokens().emailVerificationTtl()) + ". If you didn't request this, ignore this email; nothing will change.");
            case AuthEvents.EMAIL_PASSWORD_RESET -> withLink(to, "Reset your SyncSpace password", name,
                    "We received a request to reset your password.",
                    "Reset password", base + "/reset-password#token=" + secret,
                    "This link expires in " + minutes(props.tokens().passwordResetTtl()) + " and can be used once. If you didn't ask for this, you can ignore this email.");
            case AuthEvents.EMAIL_PASSWORD_CHANGED -> notice(to, "Your SyncSpace password was changed", name,
                    "Your password was just changed and all your sessions were signed out.",
                    "If this wasn't you, reset your password now: " + base + "/forgot-password");
            case AuthEvents.EMAIL_EMAIL_CHANGED -> notice(to, "Your SyncSpace email was changed", name,
                    "The sign-in email for your account was changed to a different address.",
                    "If this wasn't you, contact support immediately.");
            default -> throw new IllegalArgumentException("Unsupported event " + event.eventType());
        };
        sender.send(message);
    }

    private static String hours(java.time.Duration d) {
        long h = d.toHours();
        return h + (h == 1 ? " hour" : " hours");
    }

    private static String minutes(java.time.Duration d) {
        return d.toMinutes() + " minutes";
    }

    private static EmailMessage withLink(String to, String subject, String name, String intro, String cta,
            String url, String footer) {
        String text = "Hi " + name + ",\n\n" + intro + "\n\n" + cta + ": " + url + "\n\n" + footer + "\n\n— SyncSpace\n";
        String html = layout(subject, "<p>Hi " + esc(name) + ",</p><p>" + esc(intro) + "</p>"
                + "<p style=\"margin:28px 0\"><a href=\"" + esc(url) + "\" style=\"background:#4f46e5;color:#ffffff;"
                + "text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:600;display:inline-block\">"
                + esc(cta) + "</a></p>"
                + "<p style=\"font-size:13px;color:#52525b\">Or paste this link into your browser:<br>"
                + "<span style=\"word-break:break-all\">" + esc(url) + "</span></p>"
                + "<p style=\"font-size:13px;color:#52525b\">" + esc(footer) + "</p>");
        return new EmailMessage(to, subject, text, html);
    }

    private static EmailMessage notice(String to, String subject, String name, String body, String footer) {
        String text = "Hi " + name + ",\n\n" + body + "\n\n" + footer + "\n\n— SyncSpace\n";
        String html = layout(subject, "<p>Hi " + esc(name) + ",</p><p>" + esc(body) + "</p>"
                + "<p style=\"font-size:13px;color:#52525b\">" + esc(footer) + "</p>");
        return new EmailMessage(to, subject, text, html);
    }

    private static String layout(String title, String body) {
        return "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>" + esc(title) + "</title></head>"
                + "<body style=\"margin:0;background:#f4f4f5;font-family:-apple-system,Segoe UI,Roboto,sans-serif;"
                + "color:#18181b\"><div style=\"max-width:520px;margin:32px auto;background:#ffffff;border-radius:12px;"
                + "padding:32px;line-height:1.55\"><div style=\"font-weight:700;font-size:18px;margin-bottom:20px\">"
                + "SyncSpace</div>" + body + "</div></body></html>";
    }

    private static String esc(String s) {
        return HtmlUtils.htmlEscape(s == null ? "" : s);
    }
}
