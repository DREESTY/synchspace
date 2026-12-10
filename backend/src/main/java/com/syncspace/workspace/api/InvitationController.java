package com.syncspace.workspace.api;

import com.syncspace.auth.service.RequestContext;
import com.syncspace.common.security.ClientInfo;
import com.syncspace.common.security.CurrentUser;
import com.syncspace.workspace.api.InvitationDtos.AcceptedInvitation;
import com.syncspace.workspace.api.InvitationDtos.CreateInvitationRequest;
import com.syncspace.workspace.api.InvitationDtos.InvitationPage;
import com.syncspace.workspace.api.InvitationDtos.InvitationPreview;
import com.syncspace.workspace.api.InvitationDtos.InvitationView;
import com.syncspace.workspace.api.InvitationDtos.MyInvitationList;
import com.syncspace.workspace.api.InvitationDtos.TokenRequest;
import com.syncspace.workspace.domain.InvitationStatus;
import com.syncspace.workspace.service.InvitationService;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import java.net.URI;
import java.util.UUID;
import org.springframework.http.ResponseEntity;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
@Tag(name = "Invitations")
public class InvitationController {

    private final InvitationService service;
    private final ClientInfo clientInfo;

    public InvitationController(InvitationService service, ClientInfo clientInfo) {
        this.service = service;
        this.clientInfo = clientInfo;
    }

    private RequestContext ctx(HttpServletRequest request) {
        return new RequestContext(clientInfo.ipHash(request), clientInfo.userAgent(request));
    }

    // -------------------------------------------------------- workspace side

    @PostMapping("/api/v1/workspaces/{id}/invitations")
    @PreAuthorize("@workspaceAccess.check(#id, 'MANAGE_INVITATIONS')")
    @Operation(summary = "Invite someone by email (the response is the same whether or not they have an account)")
    public ResponseEntity<InvitationView> create(@PathVariable UUID id, @Valid @RequestBody CreateInvitationRequest body,
            HttpServletRequest request) {
        InvitationView v = service.create(id, body, ctx(request));
        return ResponseEntity.created(URI.create("/api/v1/workspaces/" + id + "/invitations/" + v.id())).body(v);
    }

    @GetMapping("/api/v1/workspaces/{id}/invitations")
    @PreAuthorize("@workspaceAccess.check(#id, 'MANAGE_INVITATIONS')")
    @Operation(summary = "Invitations, newest first; filter by (effective) status")
    public InvitationPage list(@PathVariable UUID id, @RequestParam(required = false) InvitationStatus status,
            @RequestParam(required = false) String cursor, @RequestParam(required = false) Integer limit) {
        return service.list(id, status, cursor, limit);
    }

    @PostMapping("/api/v1/workspaces/{id}/invitations/{invitationId}/resend")
    @PreAuthorize("@workspaceAccess.check(#id, 'MANAGE_INVITATIONS')")
    @Operation(summary = "Email a new link (the old link stops working; expiry restarts)")
    public InvitationView resend(@PathVariable UUID id, @PathVariable UUID invitationId, HttpServletRequest request) {
        return service.resend(id, invitationId, ctx(request));
    }

    @DeleteMapping("/api/v1/workspaces/{id}/invitations/{invitationId}")
    @PreAuthorize("@workspaceAccess.check(#id, 'MANAGE_INVITATIONS')")
    public ResponseEntity<Void> revoke(@PathVariable UUID id, @PathVariable UUID invitationId, HttpServletRequest request) {
        service.revoke(id, invitationId, ctx(request));
        return ResponseEntity.noContent().build();
    }

    // -------------------------------------------------------- recipient side

    @PostMapping("/api/v1/invitations/preview")
    @Operation(summary = "What an invitation link is for (no sign-in needed)")
    public InvitationPreview preview(@Valid @RequestBody TokenRequest body, HttpServletRequest request) {
        return service.preview(body.token(), ctx(request));
    }

    @PostMapping("/api/v1/invitations/accept")
    @Operation(summary = "Accept with the emailed token; the signed-in verified email must match the invitation")
    public AcceptedInvitation accept(@Valid @RequestBody TokenRequest body, HttpServletRequest request) {
        return service.acceptByToken(CurrentUser.require(), body.token(), ctx(request));
    }

    @PostMapping("/api/v1/invitations/reject")
    public ResponseEntity<Void> reject(@Valid @RequestBody TokenRequest body, HttpServletRequest request) {
        service.rejectByToken(CurrentUser.require(), body.token(), ctx(request));
        return ResponseEntity.noContent().build();
    }

    @GetMapping("/api/v1/me/invitations")
    @Operation(summary = "Pending invitations to my verified email address")
    public MyInvitationList mine() {
        return service.mine(CurrentUser.require());
    }

    @PostMapping("/api/v1/me/invitations/{invitationId}/accept")
    public AcceptedInvitation acceptMine(@PathVariable UUID invitationId, HttpServletRequest request) {
        return service.acceptById(CurrentUser.require(), invitationId, ctx(request));
    }

    @PostMapping("/api/v1/me/invitations/{invitationId}/reject")
    public ResponseEntity<Void> rejectMine(@PathVariable UUID invitationId, HttpServletRequest request) {
        service.rejectById(CurrentUser.require(), invitationId, ctx(request));
        return ResponseEntity.noContent().build();
    }
}
