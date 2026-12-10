package com.syncspace.auth.repository;

import com.syncspace.auth.domain.RefreshToken;
import jakarta.persistence.LockModeType;
import java.time.Instant;
import java.util.Optional;
import java.util.UUID;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Lock;
import org.springframework.data.jpa.repository.Modifying;
import org.springframework.data.jpa.repository.Query;

public interface RefreshTokenRepository extends JpaRepository<RefreshToken, UUID> {

    /** SELECT … FOR UPDATE: concurrent refreshes of one token serialize here. */
    @Lock(LockModeType.PESSIMISTIC_WRITE)
    @Query("select t from RefreshToken t where t.tokenHash = :hash")
    Optional<RefreshToken> findByHashForUpdate(byte[] hash);

    @Query("select t from RefreshToken t where t.tokenHash = :hash")
    Optional<RefreshToken> findByHash(byte[] hash);

    @Lock(LockModeType.PESSIMISTIC_WRITE)
    @Query("select t from RefreshToken t where t.id = :id")
    Optional<RefreshToken> findByIdForUpdate(UUID id);

    /** Drops sealed successors whose retry window has ended. */
    @Modifying
    @Query("update RefreshToken t set t.successorSealed = null"
            + " where t.successorSealed is not null and t.rotatedAt < :cutoff")
    int clearSealedRotatedBefore(Instant cutoff);

    @Modifying
    @Query("update RefreshToken t set t.revokedAt = :now where t.familyId = :familyId and t.revokedAt is null")
    int revokeFamily(UUID familyId, Instant now);

    @Modifying
    @Query("update RefreshToken t set t.revokedAt = :now where t.sessionId = :sessionId and t.revokedAt is null")
    int revokeBySession(UUID sessionId, Instant now);

    @Modifying
    @Query("update RefreshToken t set t.successorSealed = null where t.familyId = :familyId and t.successorSealed is not null")
    int clearSealedInFamily(UUID familyId);

    @Modifying
    @Query("update RefreshToken t set t.successorSealed = null where t.sessionId = :sessionId and t.successorSealed is not null")
    int clearSealedInSession(UUID sessionId);
}
