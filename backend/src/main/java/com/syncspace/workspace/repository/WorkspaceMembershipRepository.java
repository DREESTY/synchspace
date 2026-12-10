package com.syncspace.workspace.repository;

import com.syncspace.workspace.domain.WorkspaceMembership;
import com.syncspace.workspace.domain.WorkspaceRole;
import jakarta.persistence.LockModeType;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Lock;
import org.springframework.data.jpa.repository.Modifying;
import org.springframework.data.jpa.repository.Query;

public interface WorkspaceMembershipRepository extends JpaRepository<WorkspaceMembership, WorkspaceMembership.Key> {

    @Query("select m from WorkspaceMembership m where m.id.workspaceId = :workspaceId and m.id.userId = :userId")
    Optional<WorkspaceMembership> find(UUID workspaceId, UUID userId);

    @Lock(LockModeType.PESSIMISTIC_WRITE)
    @Query("select m from WorkspaceMembership m where m.id.workspaceId = :workspaceId and m.id.userId = :userId")
    Optional<WorkspaceMembership> lock(UUID workspaceId, UUID userId);

    @Query("select m.role from WorkspaceMembership m where m.id.workspaceId = :workspaceId and m.id.userId = :userId")
    Optional<WorkspaceRole> findRole(UUID workspaceId, UUID userId);

    @Query("select count(m) from WorkspaceMembership m where m.id.workspaceId = :workspaceId")
    long countByWorkspace(UUID workspaceId);

    @Query("select m from WorkspaceMembership m where m.id.userId = :userId")
    List<WorkspaceMembership> findByUser(UUID userId);

    @Modifying
    @Query("delete from WorkspaceMembership m where m.id.workspaceId = :workspaceId")
    int deleteAllInWorkspace(UUID workspaceId);
}
