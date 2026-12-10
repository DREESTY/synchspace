package com.syncspace.workspace.email;

import com.syncspace.common.outbox.OutboxEvent;
import com.syncspace.common.outbox.OutboxHandler;
import com.syncspace.common.security.SecretBox;
import com.syncspace.common.security.SecurityProperties;
import com.syncspace.notification.email.EmailMessage;
import com.syncspace.notification.email.EmailSender;
import com.syncspace.workspace.service.InvitationService;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.Locale;
import java.util.Set;
import org.springframework.stereotype.Component;
import org.springframework.web.util.HtmlUtils;

/**
 * Renders invitation emails. The token travels in the URL fragment ({@code /invite#token=…}) so it
 * never reaches a server log or Referer header. Workspace and inviter names are user-supplied, so
 * they are HTML-escaped and kept out of the link.
 */
@Component
public class InvitationEmailHandler implements OutboxHandler {

    private static final DateTimeFormatter DATE = DateTimeFormatter.ofPattern("d MMMM yyyy", Locale.ENGLISH)
            .withZone(ZoneOffset.UTC);

    private final EmailSender sender;
    private final SecretBox box;
    private final SecurityProperties props;

    public InvitationEmailHandler(EmailSender sender, SecretBox box, SecurityProperties props) {
        this.sender = sender;
        this.box = box;
        this.props = props;
    }

    @Override
    public boolean supports(String eventType) {
        return InvitationService.EMAIL_EVENT.equals(eventType);
    }

    @Override
    public Set<String> sensitiveFields() {
        return Set.of("secret");
    }

    @Override
    public void handle(OutboxEvent event) throws Exception {
        var p = event.payload();
        String to = p.path("to").asText();
        String workspace = p.path("workspaceName").asText();
        String inviter = p.path("inviterName").asText("A teammate");
        String role = p.path("role").asText().toLowerCase(Locale.ROOT);
        String expires = DATE.format(Instant.parse(p.path("expiresAt").asText()));
        String url = props.appBaseUrl().replaceAll("/+$", "") + "/invite#token=" + box.open(p.path("secret").asText());

        String subject = inviter + " invited you to " + workspace + " on SyncSpace";
        String intro = inviter + " invited you to join the workspace \"" + workspace + "\" on SyncSpace as "
                + article(role) + " " + role + ".";
        String footer = "This invitation is for " + to + " and expires on " + expires
                + ". If you weren't expecting it, you can ignore this email.";
        String text = "Hi,\n\n" + intro + "\n\nAccept the invitation: " + url
                + "\n\nIf you don't have a SyncSpace account yet, you can create one with this email address.\n\n"
                + footer + "\n\n— SyncSpace\n";
        String html = "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>" + esc(subject)
                + "</title></head><body style=\"margin:0;background:#f4f4f5;font-family:-apple-system,Segoe UI,Roboto,"
                + "sans-serif;color:#18181b\"><div style=\"max-width:520px;margin:32px auto;background:#ffffff;"
                + "border-radius:12px;padding:32px;line-height:1.55\"><div style=\"font-weight:700;font-size:18px;"
                + "margin-bottom:20px\">SyncSpace</div><p>Hi,</p><p>" + esc(intro) + "</p>"
                + "<p style=\"margin:28px 0\"><a href=\"" + esc(url) + "\" style=\"background:#4f46e5;color:#ffffff;"
                + "text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:600;display:inline-block\">"
                + "Accept invitation</a></p><p style=\"font-size:13px;color:#52525b\">No account yet? You can create "
                + "one with this email address from the same link.</p><p style=\"font-size:13px;color:#52525b\">"
                + "Or paste this link into your browser:<br><span style=\"word-break:break-all\">" + esc(url)
                + "</span></p><p style=\"font-size:13px;color:#52525b\">" + esc(footer) + "</p></div></body></html>";
        sender.send(new EmailMessage(to, subject, text, html));
    }

    private static String article(String word) {
        return "aeiou".indexOf(word.isEmpty() ? 'x' : word.charAt(0)) >= 0 ? "an" : "a";
    }

    private static String esc(String s) {
        return HtmlUtils.htmlEscape(s == null ? "" : s);
    }
}
