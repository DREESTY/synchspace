package com.syncspace.workspace.access;

import com.syncspace.activity.AuditService;
import com.syncspace.activity.AuditService.AuditEvent;
import com.syncspace.common.security.ClientInfo;
import com.syncspace.common.security.RateLimiter;
import com.syncspace.workspace.access.WorkspaceAccess.AccessContext;
import jakarta.servlet.http.HttpServletRequest;
import java.util.HashMap;
import java.util.Map;
import org.springframework.stereotype.Component;
import org.springframework.web.context.request.RequestContextHolder;
import org.springframework.web.context.request.ServletRequestAttributes;

/**
 * Audits refused attempts by members (missing permission, role escalation, forbidden removal) in
 * their own transaction, so the record survives the error response. Capped per user per hour
 * ({@code audit-denied-user}) so a member can't flood the workspace's log; beyond the cap the
 * request is still refused, just not recorded again. Non-members get a 404 and are not recorded in
 * the workspace's log (they could otherwise write into any workspace's history).
 */
@Component
public class DeniedActionRecorder {

    private final AuditService audit;
    private final RateLimiter limiter;
    private final ClientInfo clientInfo;

    public DeniedActionRecorder(AuditService audit, RateLimiter limiter, ClientInfo clientInfo) {
        this.audit = audit;
        this.limiter = limiter;
        this.clientInfo = clientInfo;
    }

    public void record(String action, AccessContext ctx, Map<String, Object> metadata) {
        if (!limiter.hit("audit-denied-user", ctx.userId().toString()).allowed()) return;
        Map<String, Object> meta = new HashMap<>(metadata);
        meta.put("role", ctx.role().name());
        audit.recordIndependently(AuditEvent.inWorkspace(action, ctx.workspaceId(), ctx.userId(), ipHash())
                .on("WORKSPACE", ctx.workspaceId()).with(meta));
    }

    private String ipHash() {
        if (RequestContextHolder.getRequestAttributes() instanceof ServletRequestAttributes attrs) {
            HttpServletRequest request = attrs.getRequest();
            return clientInfo.ipHash(request);
        }
        return null;
    }
}
