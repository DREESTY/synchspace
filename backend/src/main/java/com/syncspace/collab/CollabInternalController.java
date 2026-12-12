package com.syncspace.collab;

import com.syncspace.collab.CollabDtos.CollabAuthorization;
import com.syncspace.collab.CollabDtos.CollabAuthorizeRequest;
import com.syncspace.collab.CollabDtos.InitialContent;
import com.syncspace.collab.CollabDtos.InitialContentRequest;
import io.swagger.v3.oas.annotations.Hidden;
import jakarta.validation.Valid;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/**
 * The collab server's private authorization channel ({@link CollabSecurityConfig}). Internal: not in
 * the public OpenAPI document; the contract is in docs/ARCHITECTURE.md §4.
 */
@Hidden
@RestController
@RequestMapping("/internal/collab")
class CollabInternalController {

    private final CollabAuthorizationService service;

    CollabInternalController(CollabAuthorizationService service) {
        this.service = service;
    }

    /**
     * Where a never-opened page's first content comes from (M8). The caller's token is checked
     * exactly like {@code /authorize}; access to the source is checked for whoever created the page.
     */
    @PostMapping("/initial-content")
    ResponseEntity<InitialContent> initialContent(@Valid @RequestBody InitialContentRequest body) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(service.initialContent(body));
    }

    /** 200 with the access level; 401 INVALID_ACCESS_TOKEN; 404 DOCUMENT_NOT_FOUND for every refusal. */
    @PostMapping("/authorize")
    ResponseEntity<CollabAuthorization> authorize(@Valid @RequestBody CollabAuthorizeRequest body) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(service.authorize(body));
    }
}
