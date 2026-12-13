package com.syncspace.document.api;

import com.syncspace.auth.service.RequestContext;
import com.syncspace.common.security.ClientInfo;
import com.syncspace.document.api.DocumentDtos.CreateDocumentRequest;
import com.syncspace.document.api.DocumentDtos.DocumentDetail;
import com.syncspace.document.api.DocumentDtos.DocumentPage;
import com.syncspace.document.api.DocumentDtos.MoveDocumentRequest;
import com.syncspace.document.api.DocumentDtos.RecentList;
import com.syncspace.document.api.DocumentDtos.SaveAsTemplateRequest;
import com.syncspace.document.api.DocumentDtos.TrashPage;
import com.syncspace.document.api.DocumentDtos.UpdateDocumentRequest;
import com.syncspace.document.service.DocumentCopyService;
import com.syncspace.document.service.DocumentService;
import com.syncspace.document.service.DocumentService.Created;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import java.util.UUID;
import org.springframework.http.HttpStatus;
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
 * The document tree of a workspace. Membership is checked here (method security) and again, with
 * the document policy, inside every service transaction.
 */
@RestController
@RequestMapping("/api/v1/workspaces/{id}/documents")
@Tag(name = "Documents")
public class DocumentController {

    private final DocumentService documents;
    private final DocumentCopyService copies;
    private final ClientInfo clientInfo;

    public DocumentController(DocumentService documents, DocumentCopyService copies, ClientInfo clientInfo) {
        this.documents = documents;
        this.copies = copies;
        this.clientInfo = clientInfo;
    }

    private RequestContext ctx(HttpServletRequest request) {
        return new RequestContext(clientInfo.ipHash(request), clientInfo.userAgent(request));
    }

    @PostMapping
    @PreAuthorize("@workspaceAccess.check(#id, 'VIEW')")
    @Operation(summary = "Create a page (201), blank, from a template or as a copy of a page; repeating a create"
            + " with the same client id returns it (200)")
    public ResponseEntity<DocumentDetail> create(@PathVariable UUID id, @Valid @RequestBody CreateDocumentRequest body,
            HttpServletRequest request) {
        Created c = copies.create(id, body, ctx(request));
        return ResponseEntity.status(c.created() ? HttpStatus.CREATED : HttpStatus.OK).body(c.document());
    }

    @PostMapping("/{docId}/save-as-template")
    @PreAuthorize("@workspaceAccess.check(#id, 'VIEW')")
    @Operation(summary = "Save a copy of a page as a workspace template (201); the page is unchanged")
    public ResponseEntity<DocumentDetail> saveAsTemplate(@PathVariable UUID id, @PathVariable UUID docId,
            @Valid @RequestBody SaveAsTemplateRequest body, HttpServletRequest request) {
        Created c = copies.saveAsTemplate(id, docId, body, ctx(request));
        return ResponseEntity.status(c.created() ? HttpStatus.CREATED : HttpStatus.OK).body(c.document());
    }

    @GetMapping
    @PreAuthorize("@workspaceAccess.check(#id, 'VIEW')")
    @Operation(summary = "Child pages you can see, in order (top-level pages without parentId); keyset-paginated")
    public DocumentPage children(@PathVariable UUID id, @RequestParam(required = false) UUID parentId,
            @RequestParam(required = false) String cursor, @RequestParam(required = false) Integer limit) {
        return documents.children(id, parentId, cursor, limit);
    }

    @GetMapping("/trash")
    @PreAuthorize("@workspaceAccess.check(#id, 'VIEW')")
    @Operation(summary = "Trashed pages you may restore or delete, newest first")
    public TrashPage trash(@PathVariable UUID id, @RequestParam(required = false) String cursor,
            @RequestParam(required = false) Integer limit) {
        return documents.trashList(id, cursor, limit);
    }

    @GetMapping("/recent")
    @PreAuthorize("@workspaceAccess.check(#id, 'VIEW')")
    @Operation(summary = "Pages you opened lately and can still read (up to 50)")
    public RecentList recent(@PathVariable UUID id) {
        return documents.recent(id);
    }

    @GetMapping("/{docId}")
    @PreAuthorize("@workspaceAccess.check(#id, 'VIEW')")
    @Operation(summary = "A page's details, your access and its path")
    public DocumentDetail get(@PathVariable UUID id, @PathVariable UUID docId) {
        return documents.get(id, docId);
    }

    @PatchMapping("/{docId}")
    @PreAuthorize("@workspaceAccess.check(#id, 'VIEW')")
    @Operation(summary = "Rename or change the icon (EDIT)")
    public DocumentDetail update(@PathVariable UUID id, @PathVariable UUID docId,
            @Valid @RequestBody UpdateDocumentRequest body, HttpServletRequest request) {
        return documents.update(id, docId, body, ctx(request));
    }

    @PostMapping("/{docId}/move")
    @PreAuthorize("@workspaceAccess.check(#id, 'VIEW')")
    @Operation(summary = "Move or reorder (EDIT on the page and on both parents)")
    public DocumentDetail move(@PathVariable UUID id, @PathVariable UUID docId,
            @Valid @RequestBody MoveDocumentRequest body, HttpServletRequest request) {
        return documents.move(id, docId, body, ctx(request));
    }

    @PostMapping("/{docId}/trash")
    @PreAuthorize("@workspaceAccess.check(#id, 'VIEW')")
    @Operation(summary = "Move a page and its sub-pages to the trash")
    public ResponseEntity<Void> moveToTrash(@PathVariable UUID id, @PathVariable UUID docId, HttpServletRequest request) {
        documents.trash(id, docId, ctx(request));
        return ResponseEntity.noContent().build();
    }

    @PostMapping("/{docId}/restore")
    @PreAuthorize("@workspaceAccess.check(#id, 'VIEW')")
    @Operation(summary = "Restore a trashed page with the sub-pages trashed with it")
    public ResponseEntity<Void> restore(@PathVariable UUID id, @PathVariable UUID docId, HttpServletRequest request) {
        documents.restore(id, docId, ctx(request));
        return ResponseEntity.noContent().build();
    }

    @DeleteMapping("/{docId}")
    @PreAuthorize("@workspaceAccess.check(#id, 'VIEW')")
    @Operation(summary = "Delete a trashed page and its sub-pages for good")
    public ResponseEntity<Void> purge(@PathVariable UUID id, @PathVariable UUID docId, HttpServletRequest request) {
        documents.purge(id, docId, ctx(request));
        return ResponseEntity.noContent().build();
    }

    @PostMapping("/{docId}/visits")
    @PreAuthorize("@workspaceAccess.check(#id, 'VIEW')")
    @Operation(summary = "Record that you opened the page (for the recent list)")
    public ResponseEntity<Void> visit(@PathVariable UUID id, @PathVariable UUID docId) {
        documents.recordVisit(id, docId);
        return ResponseEntity.noContent().build();
    }
}
