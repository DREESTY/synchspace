package com.syncspace.workspace.repository;

import com.syncspace.workspace.domain.Workspace;
import jakarta.persistence.LockModeType;
import java.time.Instant;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Lock;
import org.springframework.data.jpa.repository.Query;

public interface WorkspaceRepository extends JpaRepository<Workspace, UUID> {

    /** Row lock for owner-level changes (transfer, archive, delete) so they serialise. */
    @Lock(LockModeType.PESSIMISTIC_WRITE)
    @Query("select w from Workspace w where w.id = :id")
    Optional<Workspace> lockById(UUID id);

    boolean existsBySlug(String slug);

    @Query("select w.slug from Workspace w where w.slug = :base or w.slug like concat(:base, '-%')")
    List<String> findSlugsStartingWith(String base);

    @Query("select w from Workspace w where w.status = com.syncspace.workspace.domain.WorkspaceStatus.DELETED "
            + "and w.purgedAt is null and w.purgeAfter <= :now order by w.purgeAfter")
    List<Workspace> findDueForPurge(Instant now, org.springframework.data.domain.Limit limit);
}
