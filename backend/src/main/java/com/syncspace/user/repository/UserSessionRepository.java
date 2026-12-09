package com.syncspace.user.repository;

import com.syncspace.user.domain.UserSession;
import java.util.List;
import java.util.UUID;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Query;

public interface UserSessionRepository extends JpaRepository<UserSession, UUID> {

    @Query("select s from UserSession s where s.userId = :userId and s.revokedAt is null order by s.lastSeenAt desc")
    List<UserSession> findActiveByUserId(UUID userId);
}
