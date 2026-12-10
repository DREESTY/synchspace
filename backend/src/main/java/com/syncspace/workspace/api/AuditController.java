package com.syncspace.workspace.api;

import com.syncspace.workspace.api.AuditDtos.AuditPage;
import com.syncspace.workspace.api.AuditDtos.SortOrder;
import com.syncspace.workspace.service.AuditQueryService;
import com.syncspace.workspace.service.AuditQueryService.Filters;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import org.springframework.format.annotation.DateTimeFormat;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/** Read-only: the audit log has no create, update or delete endpoints. */
@RestController
@Tag(name = "Workspace audit log")
public class AuditController {

    private final AuditQueryService service;

    public AuditController(AuditQueryService service) {
        this.service = service;
    }

    @GetMapping("/api/v1/workspaces/{id}/audit-events")
    @PreAuthorize("@workspaceAccess.check(#id, 'VIEW_AUDIT_LOG')")
    @Operation(summary = "Audit history (owner and admins): filter by actor, actions, category, target, date range")
    public AuditPage list(@PathVariable UUID id,
            @RequestParam(required = false) UUID actorId,
            @RequestParam(name = "action", required = false) List<String> actions,
            @RequestParam(required = false) String category,
            @RequestParam(required = false) String targetType,
            @RequestParam(required = false) UUID targetId,
            @RequestParam(required = false) @DateTimeFormat(iso = DateTimeFormat.ISO.DATE_TIME) Instant from,
            @RequestParam(required = false) @DateTimeFormat(iso = DateTimeFormat.ISO.DATE_TIME) Instant to,
            @RequestParam(defaultValue = "DESC") SortOrder order,
            @RequestParam(required = false) String cursor,
            @RequestParam(required = false) Integer limit) {
        return service.list(id, new Filters(actorId, actions, category, targetType, targetId, from, to), order, cursor, limit);
    }
}
