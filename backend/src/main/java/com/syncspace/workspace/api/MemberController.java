package com.syncspace.workspace.api;

import com.syncspace.auth.service.RequestContext;
import com.syncspace.common.security.ClientInfo;
import com.syncspace.workspace.api.MemberDtos.ChangeRoleRequest;
import com.syncspace.workspace.api.MemberDtos.MemberPage;
import com.syncspace.workspace.api.MemberDtos.TransferOwnershipRequest;
import com.syncspace.workspace.api.WorkspaceDtos.WorkspaceDetail;
import com.syncspace.workspace.service.MemberManagementService;
import jakarta.validation.Valid;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.RequestBody;
import com.syncspace.workspace.api.MemberDtos.MemberSort;
import com.syncspace.workspace.api.MemberDtos.MemberView;
import com.syncspace.workspace.domain.WorkspaceRole;
import com.syncspace.workspace.service.MembershipService;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;
import jakarta.servlet.http.HttpServletRequest;
import java.util.UUID;
import org.springframework.http.ResponseEntity;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api/v1/workspaces/{id}")
@Tag(name = "Workspace members")
public class MemberController {

    private final MembershipService members;
    private final MemberManagementService management;
    private final ClientInfo clientInfo;

    public MemberController(MembershipService members, MemberManagementService management, ClientInfo clientInfo) {
        this.members = members;
        this.management = management;
        this.clientInfo = clientInfo;
    }

    private RequestContext ctx(HttpServletRequest request) {
        return new RequestContext(clientInfo.ipHash(request), clientInfo.userAgent(request));
    }

    @GetMapping("/members")
    @PreAuthorize("@workspaceAccess.check(#id, 'VIEW')")
    @Operation(summary = "Members, searchable and filterable by role; keyset-paginated")
    public MemberPage list(@PathVariable UUID id, @RequestParam(required = false) String query,
            @RequestParam(required = false) WorkspaceRole role,
            @RequestParam(defaultValue = "NAME") MemberSort sort,
            @RequestParam(required = false) String cursor,
            @RequestParam(required = false) Integer limit) {
        return members.list(id, query, role, sort, cursor, limit);
    }

    @GetMapping("/members/{userId}")
    @PreAuthorize("@workspaceAccess.check(#id, 'VIEW')")
    public MemberView get(@PathVariable UUID id, @PathVariable UUID userId) {
        return members.get(id, userId);
    }

    @PatchMapping("/members/{userId}")
    @PreAuthorize("@workspaceAccess.check(#id, 'MANAGE_MEMBERS')")
    @Operation(summary = "Change a member's role (ADMIN, EDITOR, VIEWER); only the owner grants or removes ADMIN")
    public MemberView changeRole(@PathVariable UUID id, @PathVariable UUID userId,
            @Valid @RequestBody ChangeRoleRequest body, HttpServletRequest request) {
        return management.changeRole(id, userId, body, ctx(request));
    }

    @DeleteMapping("/members/{userId}")
    @PreAuthorize("@workspaceAccess.check(#id, 'MANAGE_MEMBERS')")
    @Operation(summary = "Remove a member; their access ends immediately")
    public ResponseEntity<Void> remove(@PathVariable UUID id, @PathVariable UUID userId, HttpServletRequest request) {
        management.remove(id, userId, ctx(request));
        return ResponseEntity.noContent().build();
    }

    @PostMapping("/transfer-ownership")
    @PreAuthorize("@workspaceAccess.check(#id, 'TRANSFER_OWNERSHIP')")
    @Operation(summary = "Make another member the owner (password required); you become an admin")
    public WorkspaceDetail transferOwnership(@PathVariable UUID id, @Valid @RequestBody TransferOwnershipRequest body,
            HttpServletRequest request) {
        return management.transferOwnership(id, body, ctx(request));
    }

    @PostMapping("/leave")
    @PreAuthorize("@workspaceAccess.check(#id, 'VIEW')")
    @Operation(summary = "Leave the workspace (the owner must transfer ownership first)")
    public ResponseEntity<Void> leave(@PathVariable UUID id, HttpServletRequest request) {
        members.leave(id, ctx(request));
        return ResponseEntity.noContent().build();
    }
}
