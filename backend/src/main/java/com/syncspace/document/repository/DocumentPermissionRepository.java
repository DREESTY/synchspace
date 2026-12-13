package com.syncspace.document.repository;

import com.syncspace.document.domain.DocumentAccess;
import com.syncspace.document.domain.DocumentPermission;
import java.util.Optional;
import java.util.UUID;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Query;

public interface DocumentPermissionRepository extends JpaRepository<DocumentPermission, DocumentPermission.Key> {

    /** The caller's explicit grant on a document, for {@code DocumentAccessPolicy.access}. */
    @Query("select p.access from DocumentPermission p where p.id.documentId = :documentId and p.id.userId = :userId")
    Optional<DocumentAccess> findAccess(UUID documentId, UUID userId);
}
