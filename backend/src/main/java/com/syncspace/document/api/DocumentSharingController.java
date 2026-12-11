package com.syncspace.document.api;

import com.syncspace.auth.service.RequestContext;
import com.syncspace.common.security.ClientInfo;
import com.syncspace.document.api.SharingDtos.AccessView;
import com.syncspace.document.api.SharingDtos.GrantRequest;
import com.syncspace.document.api.SharingDtos.PrivateDocumentPage;
import com.syncspace.document.api.SharingDtos.TransferRequest;
import com.syncspace.document.api.SharingDtos.TransferResult;
import com.syncspace.document.api.SharingDtos.VisibilityRequest;
import com.syncspace.document.service.DocumentSharingService;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import java.util.UUID;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/** Sharing a page with members, its visibility and owner, and the admin list of private pages. */
@RestController
@RequestMapping("/api/v1/workspaces/{id}/documents")
@Tag(name = "Document sharing")
public class DocumentSharingController {

    private final DocumentSharingService sharing;
    private final ClientInfo clientInfo;

    public DocumentSharingController(DocumentSharingService sharing, ClientInfo clientInfo) {
        this.sharing = sharing;
        this.clientInfo = clientInfo;
    }

    private RequestContext ctx(HttpServletRequest request) {
        return new RequestContext(clientInfo.ipHash(request), clientInfo.userAgent(request));
    }

    @GetMapping("/{docId}/access")
    @PreAuthorize("@workspaceAccess.check(#id, 'VIEW')")
    @Operation(summary = "Visibility, owner and your access; the member grants if you may share the page")
    public AccessView access(@PathVariable UUID id, @PathVariable UUID docId) {
        return sharing.view(id, docId);
    }

    @PutMapping("/{docId}/access/{userId}")
    @PreAuthorize("@workspaceAccess.check(#id, 'VIEW')")
    @Operation(summary = "Give a member VIEW, COMMENT or EDIT, or change it (MANAGE); idempotent")
    public AccessView grant(@PathVariable UUID id, @PathVariable UUID docId, @PathVariable UUID userId,
            @Valid @RequestBody GrantRequest body, HttpServletRequest request) {
        return sharing.grant(id, docId, userId, body.access(), ctx(request));
    }

    @DeleteMapping("/{docId}/access/{userId}")
    @PreAuthorize("@workspaceAccess.check(#id, 'VIEW')")
    @Operation(summary = "Remove a member's grant (MANAGE); idempotent")
    public AccessView revoke(@PathVariable UUID id, @PathVariable UUID docId, @PathVariable UUID userId,
            HttpServletRequest request) {
        return sharing.revoke(id, docId, userId, ctx(request));
    }

    @PatchMapping("/{docId}/visibility")
    @PreAuthorize("@workspaceAccess.check(#id, 'VIEW')")
    @Operation(summary = "PRIVATE or WORKSPACE (MANAGE); going private drops grants the owner didn't give")
    public AccessView visibility(@PathVariable UUID id, @PathVariable UUID docId,
            @Valid @RequestBody VisibilityRequest body, HttpServletRequest request) {
        return sharing.changeVisibility(id, docId, body, ctx(request));
    }

    @PostMapping("/{docId}/transfer-owner")
    @PreAuthorize("@workspaceAccess.check(#id, 'VIEW')")
    @Operation(summary = "Hand the page to another member who can edit (its owner, or workspace OWNER/ADMIN)")
    public TransferResult transfer(@PathVariable UUID id, @PathVariable UUID docId,
            @Valid @RequestBody TransferRequest body, HttpServletRequest request) {
        return sharing.transferOwnership(id, docId, body, ctx(request));
    }

    @GetMapping("/private")
    @PreAuthorize("@workspaceAccess.check(#id, 'VIEW')")
    @Operation(summary = "Private pages, for workspace OWNER/ADMIN to transfer or delete: metadata only, never content")
    public PrivateDocumentPage privateDocuments(@PathVariable UUID id,
            @RequestParam(defaultValue = "false") boolean formerMembersOnly,
            @RequestParam(required = false) String cursor, @RequestParam(required = false) Integer limit) {
        return sharing.privateDocuments(id, formerMembersOnly, cursor, limit);
    }
}
