package com.syncspace.document.attachment;

import com.syncspace.auth.service.RequestContext;
import com.syncspace.common.security.ClientInfo;
import com.syncspace.document.attachment.AttachmentDtos.AttachmentList;
import com.syncspace.document.attachment.AttachmentDtos.AttachmentView;
import com.syncspace.document.attachment.AttachmentDtos.DownloadLink;
import com.syncspace.document.attachment.AttachmentDtos.StartUploadRequest;
import com.syncspace.document.attachment.AttachmentDtos.StorageUsage;
import com.syncspace.document.attachment.AttachmentDtos.UploadTicket;
import com.syncspace.document.attachment.AttachmentService.Confirmed;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import java.util.UUID;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/**
 * Attachments of a page. Membership is checked here (method security) and again, with the page's
 * access, inside every service call: VIEW to read, EDIT to upload or delete.
 */
@RestController
@Tag(name = "Attachments")
public class AttachmentController {

    private static final String BASE = "/api/v1/workspaces/{id}/documents/{docId}/attachments";

    private final AttachmentService attachments;
    private final ClientInfo clientInfo;

    public AttachmentController(AttachmentService attachments, ClientInfo clientInfo) {
        this.attachments = attachments;
        this.clientInfo = clientInfo;
    }

    private RequestContext ctx(HttpServletRequest request) {
        return new RequestContext(clientInfo.ipHash(request), clientInfo.userAgent(request));
    }

    @GetMapping(BASE)
    @PreAuthorize("@workspaceAccess.check(#id, 'VIEW')")
    @Operation(summary = "The page's attachments, oldest first (VIEW)")
    public AttachmentList list(@PathVariable UUID id, @PathVariable UUID docId) {
        return attachments.list(id, docId);
    }

    @PostMapping(BASE + "/uploads")
    @PreAuthorize("@workspaceAccess.check(#id, 'VIEW')")
    @Operation(summary = "Start an upload (EDIT): a presigned PUT for a server-chosen key")
    public UploadTicket startUpload(@PathVariable UUID id, @PathVariable UUID docId,
            @Valid @RequestBody StartUploadRequest body) {
        return attachments.startUpload(id, docId, body);
    }

    @PostMapping(BASE + "/uploads/{uploadId}/confirm")
    @PreAuthorize("@workspaceAccess.check(#id, 'VIEW')")
    @Operation(summary = "Validate the uploaded bytes and record the attachment (201; 200 when repeated)")
    public ResponseEntity<AttachmentView> confirm(@PathVariable UUID id, @PathVariable UUID docId,
            @PathVariable UUID uploadId, HttpServletRequest request) {
        Confirmed c = attachments.confirm(id, docId, uploadId, ctx(request));
        return ResponseEntity.status(c.created() ? HttpStatus.CREATED : HttpStatus.OK).body(c.attachment());
    }

    @GetMapping(BASE + "/{attId}")
    @PreAuthorize("@workspaceAccess.check(#id, 'VIEW')")
    @Operation(summary = "One attachment's details (VIEW)")
    public AttachmentView get(@PathVariable UUID id, @PathVariable UUID docId, @PathVariable UUID attId) {
        return attachments.get(id, docId, attId);
    }

    @GetMapping(BASE + "/{attId}/url")
    @PreAuthorize("@workspaceAccess.check(#id, 'VIEW')")
    @Operation(summary = "A short-lived link to the file (VIEW); download=true forces a download")
    public ResponseEntity<DownloadLink> url(@PathVariable UUID id, @PathVariable UUID docId, @PathVariable UUID attId,
            @RequestParam(required = false) Boolean download) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(attachments.link(id, docId, attId, download));
    }

    @DeleteMapping(BASE + "/{attId}")
    @PreAuthorize("@workspaceAccess.check(#id, 'VIEW')")
    @Operation(summary = "Delete an attachment and its file (EDIT)")
    public ResponseEntity<Void> delete(@PathVariable UUID id, @PathVariable UUID docId, @PathVariable UUID attId,
            HttpServletRequest request) {
        attachments.delete(id, docId, attId, ctx(request));
        return ResponseEntity.noContent().build();
    }

    @GetMapping("/api/v1/workspaces/{id}/storage")
    @PreAuthorize("@workspaceAccess.check(#id, 'VIEW')")
    @Operation(summary = "Attachment storage used by the workspace, its quota and the per-file limit")
    public StorageUsage storage(@PathVariable UUID id) {
        return attachments.usage(id);
    }
}
