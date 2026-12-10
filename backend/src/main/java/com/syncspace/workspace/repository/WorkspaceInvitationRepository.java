package com.syncspace.workspace.repository;

import com.syncspace.workspace.domain.WorkspaceInvitation;
import jakarta.persistence.LockModeType;
import java.time.Instant;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import org.springframework.data.domain.Limit;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Lock;
import org.springframework.data.jpa.repository.Modifying;
import org.springframework.data.jpa.repository.Query;

public interface WorkspaceInvitationRepository extends JpaRepository<WorkspaceInvitation, UUID> {

    /** Locks the row so concurrent accept/reject/revoke/resend of one invitation serialise. */
    @Lock(LockModeType.PESSIMISTIC_WRITE)
    @Query("select i from WorkspaceInvitation i where i.tokenHash = :hash")
    Optional<WorkspaceInvitation> lockByTokenHash(byte[] hash);

    @Query("select i from WorkspaceInvitation i where i.tokenHash = :hash")
    Optional<WorkspaceInvitation> findByTokenHash(byte[] hash);

    @Lock(LockModeType.PESSIMISTIC_WRITE)
    @Query("select i from WorkspaceInvitation i where i.id = :id and i.workspaceId = :workspaceId")
    Optional<WorkspaceInvitation> lockInWorkspace(UUID id, UUID workspaceId);

    @Lock(LockModeType.PESSIMISTIC_WRITE)
    @Query("select i from WorkspaceInvitation i where i.workspaceId = :workspaceId and i.email = :email "
            + "and i.status = com.syncspace.workspace.domain.InvitationStatus.PENDING")
    Optional<WorkspaceInvitation> lockPending(UUID workspaceId, String email);

    @Query("select i from WorkspaceInvitation i where i.email = :email "
            + "and i.status = com.syncspace.workspace.domain.InvitationStatus.PENDING and i.expiresAt > :now "
            + "order by i.createdAt desc")
    List<WorkspaceInvitation> findUsableForEmail(String email, Instant now);

    @Query("select i from WorkspaceInvitation i where i.status = com.syncspace.workspace.domain.InvitationStatus.PENDING "
            + "and i.expiresAt <= :now order by i.expiresAt")
    List<WorkspaceInvitation> findExpiredPending(Instant now, Limit limit);

    @Modifying
    @Query("delete from WorkspaceInvitation i where i.workspaceId = :workspaceId")
    int deleteAllInWorkspace(UUID workspaceId);
}
