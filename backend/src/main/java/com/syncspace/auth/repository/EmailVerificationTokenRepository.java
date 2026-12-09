package com.syncspace.auth.repository;

import com.syncspace.auth.domain.EmailVerificationToken;
import jakarta.persistence.LockModeType;
import java.time.Instant;
import java.util.Optional;
import java.util.UUID;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Lock;
import org.springframework.data.jpa.repository.Modifying;
import org.springframework.data.jpa.repository.Query;

public interface EmailVerificationTokenRepository extends JpaRepository<EmailVerificationToken, UUID> {

    @Lock(LockModeType.PESSIMISTIC_WRITE)
    @Query("select t from EmailVerificationToken t where t.tokenHash = :hash")
    Optional<EmailVerificationToken> findByHashForUpdate(byte[] hash);

    /** Invalidate older unused tokens of the same kind when a new one is issued. */
    @Modifying
    @Query("""
            update EmailVerificationToken t set t.usedAt = :now
            where t.userId = :userId and t.usedAt is null
              and ((:newEmailFlow = true and t.newEmail is not null) or (:newEmailFlow = false and t.newEmail is null))
            """)
    int invalidateOutstanding(UUID userId, boolean newEmailFlow, Instant now);
}
