package com.syncspace.collab;

import com.syncspace.collab.CollabDtos.CollabAuthorization;
import com.syncspace.collab.CollabDtos.CollabAuthorizeRequest;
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

    /** 200 with the access level; 401 INVALID_ACCESS_TOKEN; 404 DOCUMENT_NOT_FOUND for every refusal. */
    @PostMapping("/authorize")
    ResponseEntity<CollabAuthorization> authorize(@Valid @RequestBody CollabAuthorizeRequest body) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(service.authorize(body));
    }
}
