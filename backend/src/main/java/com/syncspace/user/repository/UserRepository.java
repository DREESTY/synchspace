package com.syncspace.user.repository;

import com.syncspace.user.domain.User;
import java.util.Optional;
import java.util.UUID;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Query;

public interface UserRepository extends JpaRepository<User, UUID> {

    // JDBC binds strings as varchar, and citext = varchar resolves to case-sensitive text
    // equality. Casting the parameter to citext keeps comparisons case-insensitive.

    @Query(value = "select * from users where email = cast(:email as citext) and deleted_at is null",
            nativeQuery = true)
    Optional<User> findActiveByEmail(String email);

    @Query(value = "select exists(select 1 from users where email = cast(:email as citext) and deleted_at is null)",
            nativeQuery = true)
    boolean existsActiveByEmail(String email);

    @Query(value = "select exists(select 1 from users where username = cast(:username as citext))",
            nativeQuery = true)
    boolean existsByUsername(String username);
}
