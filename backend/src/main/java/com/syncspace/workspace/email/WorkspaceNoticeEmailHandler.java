package com.syncspace.workspace.email;

import com.syncspace.common.outbox.OutboxEvent;
import com.syncspace.common.outbox.OutboxHandler;
import com.syncspace.common.security.SecurityProperties;
import com.syncspace.notification.email.EmailMessage;
import com.syncspace.notification.email.EmailSender;
import com.syncspace.workspace.service.MemberManagementService;
import java.util.Locale;
import java.util.Set;
import org.springframework.stereotype.Component;
import org.springframework.web.util.HtmlUtils;

/** Notices about membership changes: role changed, removed, ownership given and received. No secrets. */
@Component
public class WorkspaceNoticeEmailHandler implements OutboxHandler {

    private static final Set<String> TYPES = Set.of(MemberManagementService.EMAIL_ROLE_CHANGED,
            MemberManagementService.EMAIL_REMOVED, MemberManagementService.EMAIL_OWNERSHIP_RECEIVED,
            MemberManagementService.EMAIL_OWNERSHIP_GIVEN);

    private final EmailSender sender;
    private final SecurityProperties props;

    public WorkspaceNoticeEmailHandler(EmailSender sender, SecurityProperties props) {
        this.sender = sender;
        this.props = props;
    }

    @Override
    public boolean supports(String eventType) {
        return TYPES.contains(eventType);
    }

    @Override
    public Set<String> sensitiveFields() {
        return Set.of();
    }

    @Override
    public void handle(OutboxEvent event) throws Exception {
        var p = event.payload();
        String to = p.path("to").asText();
        String name = p.path("name").asText("there");
        String ws = p.path("workspaceName").asText();
        String other = p.path("otherName").asText("A teammate");
        String role = p.path("role").asText("").toLowerCase(Locale.ROOT);
        String link = props.appBaseUrl().replaceAll("/+$", "") + "/workspaces";
        String subject;
        String body;
        switch (event.eventType()) {
            case MemberManagementService.EMAIL_ROLE_CHANGED -> {
                subject = "Your role in " + ws + " changed";
                body = other + " changed your role in the workspace \"" + ws + "\" to " + role + ".";
            }
            case MemberManagementService.EMAIL_REMOVED -> {
                subject = "You were removed from " + ws;
                body = other + " removed you from the workspace \"" + ws + "\". You no longer have access to it.";
            }
            case MemberManagementService.EMAIL_OWNERSHIP_RECEIVED -> {
                subject = "You now own " + ws;
                body = other + " transferred ownership of the workspace \"" + ws + "\" to you. "
                        + "You can now manage admins, archive, delete or transfer it.";
            }
            case MemberManagementService.EMAIL_OWNERSHIP_GIVEN -> {
                subject = "You transferred ownership of " + ws;
                body = "You transferred ownership of the workspace \"" + ws + "\" to " + other
                        + ". You're now an admin there. If this wasn't you, change your password now.";
            }
            default -> throw new IllegalArgumentException("Unsupported event " + event.eventType());
        }
        String text = "Hi " + name + ",\n\n" + body + "\n\nOpen SyncSpace: " + link + "\n\n— SyncSpace\n";
        String html = "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>" + esc(subject)
                + "</title></head><body style=\"margin:0;background:#f4f4f5;font-family:-apple-system,Segoe UI,Roboto,"
                + "sans-serif;color:#18181b\"><div style=\"max-width:520px;margin:32px auto;background:#ffffff;"
                + "border-radius:12px;padding:32px;line-height:1.55\"><div style=\"font-weight:700;font-size:18px;"
                + "margin-bottom:20px\">SyncSpace</div><p>Hi " + esc(name) + ",</p><p>" + esc(body) + "</p>"
                + "<p><a href=\"" + esc(link) + "\">Open SyncSpace</a></p></div></body></html>";
        sender.send(new EmailMessage(to, subject, text, html));
    }

    private static String esc(String s) {
        return HtmlUtils.htmlEscape(s == null ? "" : s);
    }
}
