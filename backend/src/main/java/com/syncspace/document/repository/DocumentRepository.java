package com.syncspace.document.repository;

import com.syncspace.document.domain.Document;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import jakarta.persistence.LockModeType;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Lock;
import org.springframework.data.jpa.repository.Query;

/** Every lookup is scoped by workspace: a document id alone never resolves (IDOR by construction). */
public interface DocumentRepository extends JpaRepository<Document, UUID> {

    @Query("select d from Document d where d.workspaceId = :workspaceId and d.id = :id")
    Optional<Document> findInWorkspace(UUID workspaceId, UUID id);

    /**
     * The same, holding the row lock until the transaction ends: sharing changes (grants,
     * visibility, owner) on one document run one at a time and see each other's results.
     */
    @Lock(LockModeType.PESSIMISTIC_WRITE)
    @Query("select d from Document d where d.workspaceId = :workspaceId and d.id = :id")
    Optional<Document> lockInWorkspace(UUID workspaceId, UUID id);

    /**
     * Ancestors of a document, nearest first (excluding the document). Bounded by {@code maxDepth}
     * steps, so even a corrupted chain can't loop forever.
     */
    @Query(value = """
            with recursive chain (id, parent_id, depth) as (
                select d.id, d.parent_id, 0 from documents d where d.workspace_id = :workspaceId and d.id = :id
                union all
                select p.id, p.parent_id, c.depth + 1
                  from chain c join documents p on p.workspace_id = :workspaceId and p.id = c.parent_id
                 where c.depth < :maxDepth
            )
            select id from chain where depth > 0 order by depth
            """, nativeQuery = true)
    List<UUID> ancestorIds(UUID workspaceId, UUID id, int maxDepth);

    /** Levels below a document (0 for a leaf), counting live and trashed children alike, bounded. */
    @Query(value = """
            with recursive sub (id, depth) as (
                select d.id, 0 from documents d where d.workspace_id = :workspaceId and d.id = :id
                union all
                select c.id, s.depth + 1
                  from sub s join documents c on c.workspace_id = :workspaceId and c.parent_id = s.id
                 where s.depth < :maxDepth
            )
            select coalesce(max(depth), 0) from sub
            """, nativeQuery = true)
    int subtreeHeight(UUID workspaceId, UUID id, int maxDepth);
}
