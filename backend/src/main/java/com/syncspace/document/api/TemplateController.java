package com.syncspace.document.api;

import com.syncspace.document.api.DocumentDtos.TemplateList;
import com.syncspace.document.service.DocumentService;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;
import java.util.UUID;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/**
 * Templates (Phase 4 M8). Workspace templates are documents with {@code is_template}: renamed with
 * {@code PATCH /documents/{docId}}, removed with the trash, created with
 * {@code POST /documents/{docId}/save-as-template}, used with {@code POST /documents} and
 * {@code templateId}. Built-in templates are used with {@code templateKey}.
 */
@RestController
@RequestMapping("/api/v1/workspaces/{id}/templates")
@Tag(name = "Documents")
public class TemplateController {

    private final DocumentService documents;

    public TemplateController(DocumentService documents) {
        this.documents = documents;
    }

    @GetMapping
    @PreAuthorize("@workspaceAccess.check(#id, 'VIEW')")
    @Operation(summary = "Built-in templates and the workspace templates you can read")
    public ResponseEntity<TemplateList> list(@PathVariable UUID id) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(documents.templates(id));
    }
}
