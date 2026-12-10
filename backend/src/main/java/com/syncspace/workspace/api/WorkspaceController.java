package com.syncspace.workspace.api;

import com.syncspace.auth.service.RequestContext;
import com.syncspace.common.security.ClientInfo;
import com.syncspace.common.security.CurrentUser;
import com.syncspace.workspace.api.WorkspaceDtos.AvatarUploadRequest;
import com.syncspace.workspace.api.WorkspaceDtos.AvatarUploadResponse;
import com.syncspace.workspace.api.WorkspaceDtos.CreateWorkspaceRequest;
import com.syncspace.workspace.api.WorkspaceDtos.DeleteWorkspaceRequest;
import com.syncspace.workspace.api.WorkspaceDtos.UpdateWorkspaceRequest;
import com.syncspace.workspace.api.WorkspaceDtos.WorkspaceDetail;
import com.syncspace.workspace.api.WorkspaceDtos.WorkspaceList;
import com.syncspace.workspace.domain.WorkspaceStatus;
import com.syncspace.workspace.service.WorkspaceAvatarService;
import com.syncspace.workspace.service.WorkspaceService;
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
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/**
 * Workspaces. Every {id} route is gated by {@code @workspaceAccess.check} (Spring Security method
 * security) and re-checked inside the service transaction. Non-members get 404.
 */
@RestController
@RequestMapping("/api/v1/workspaces")
@Tag(name = "Workspaces")
public class WorkspaceController {

    private final WorkspaceService service;
    private final WorkspaceAvatarService avatars;
    private final ClientInfo clientInfo;

    public WorkspaceController(WorkspaceService service, WorkspaceAvatarService avatars, ClientInfo clientInfo) {
        this.service = service;
        this.avatars = avatars;
        this.clientInfo = clientInfo;
    }

    private RequestContext ctx(HttpServletRequest request) {
        return new RequestContext(clientInfo.ipHash(request), clientInfo.userAgent(request));
    }

    @PostMapping
    @Operation(summary = "Create a workspace; the caller becomes its owner")
    public ResponseEntity<WorkspaceDetail> create(@Valid @RequestBody CreateWorkspaceRequest body,
            HttpServletRequest request) {
        WorkspaceDetail d = service.create(CurrentUser.require(), body, ctx(request));
        return ResponseEntity.created(URI.create("/api/v1/workspaces/" + d.id())).body(d);
    }

    @GetMapping
    @Operation(summary = "Workspaces the caller belongs to (ARCHIVED/DELETED: only those they own)")
    public WorkspaceList list(@RequestParam(defaultValue = "ACTIVE") WorkspaceStatus status) {
        return service.list(CurrentUser.require(), status);
    }

    @GetMapping("/resolve")
    @Operation(summary = "Find a workspace the caller belongs to by its slug")
    public WorkspaceDetail resolve(@RequestParam String slug) {
        return service.resolve(slug);
    }

    @GetMapping("/{id}")
    @PreAuthorize("@workspaceAccess.check(#id, 'VIEW')")
    public WorkspaceDetail get(@PathVariable UUID id) {
        return service.get(id);
    }

    @PatchMapping("/{id}")
    @PreAuthorize("@workspaceAccess.check(#id, 'UPDATE_SETTINGS')")
    @Operation(summary = "Update name, slug, description, icon or preferences (optimistic version)")
    public WorkspaceDetail update(@PathVariable UUID id, @Valid @RequestBody UpdateWorkspaceRequest body,
            HttpServletRequest request) {
        return service.update(id, body, ctx(request));
    }

    @PostMapping("/{id}/archive")
    @PreAuthorize("@workspaceAccess.check(#id, 'ARCHIVE_AND_RESTORE')")
    public WorkspaceDetail archive(@PathVariable UUID id, HttpServletRequest request) {
        return service.archive(id, ctx(request));
    }

    @PostMapping("/{id}/restore")
    @PreAuthorize("@workspaceAccess.check(#id, 'ARCHIVE_AND_RESTORE')")
    @Operation(summary = "Restore an archived workspace, or a deleted one before its purge date")
    public WorkspaceDetail restore(@PathVariable UUID id, HttpServletRequest request) {
        return service.restore(id, ctx(request));
    }

    @DeleteMapping("/{id}")
    @PreAuthorize("@workspaceAccess.check(#id, 'DELETE')")
    @Operation(summary = "Delete (restorable for 30 days); requires the owner's password and the exact name")
    public WorkspaceDetail delete(@PathVariable UUID id, @Valid @RequestBody DeleteWorkspaceRequest body,
            HttpServletRequest request) {
        return service.delete(CurrentUser.require(), id, body.password(), body.confirmName(), ctx(request));
    }

    @PostMapping("/{id}/switch")
    @PreAuthorize("@workspaceAccess.check(#id, 'VIEW')")
    @Operation(summary = "Remember this as the caller's current workspace")
    public WorkspaceDetail switchTo(@PathVariable UUID id) {
        return service.switchTo(id);
    }

    @PostMapping("/{id}/avatar/uploads")
    @PreAuthorize("@workspaceAccess.check(#id, 'UPDATE_SETTINGS')")
    @Operation(summary = "Get a presigned URL to upload a new avatar (PNG/JPEG/WebP, ≤ 1 MB)")
    public AvatarUploadResponse startAvatarUpload(@PathVariable UUID id, @Valid @RequestBody AvatarUploadRequest body) {
        return avatars.startUpload(id, body.contentType(), body.size());
    }

    @PostMapping("/{id}/avatar/uploads/{uploadId}/confirm")
    @PreAuthorize("@workspaceAccess.check(#id, 'UPDATE_SETTINGS')")
    @Operation(summary = "Validate the uploaded image and make it the avatar")
    public WorkspaceDetail confirmAvatarUpload(@PathVariable UUID id, @PathVariable UUID uploadId,
            HttpServletRequest request) {
        return avatars.confirm(id, uploadId, ctx(request));
    }

    @DeleteMapping("/{id}/avatar")
    @PreAuthorize("@workspaceAccess.check(#id, 'UPDATE_SETTINGS')")
    public WorkspaceDetail removeAvatar(@PathVariable UUID id, HttpServletRequest request) {
        return avatars.remove(id, ctx(request));
    }
}
