package com.syncspace.user.service;

import java.sql.Array;
import java.util.Collection;
import java.util.HashMap;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;

/**
 * Read-only user lookups for other modules (workspace, later documents/comments), so they never
 * touch the user module's repositories directly (docs/ARCHITECTURE.md §1, module boundaries).
 */
@Service
public class UserDirectory {

    /** What other modules may know about a user. {@code email} only where the caller may see it. */
    public record Person(UUID id, String fullName, String username, String email, boolean emailVerified,
            boolean active) {}

    private static final String SELECT = """
            select u.id, coalesce(p.full_name, u.username) as full_name, u.username, u.email,
                   u.email_verified_at is not null as verified, u.status = 'ACTIVE' and u.deleted_at is null as active
              from users u left join user_profiles p on p.user_id = u.id
            """;

    private final JdbcTemplate jdbc;

    public UserDirectory(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    public Optional<Person> find(UUID id) {
        return jdbc.query(SELECT + " where u.id = ?", (rs, i) -> map(rs), id).stream().findFirst();
    }

    public Map<UUID, Person> findAll(Collection<UUID> ids) {
        Map<UUID, Person> out = new HashMap<>();
        if (ids.isEmpty()) return out;
        jdbc.query(con -> {
            var ps = con.prepareStatement(SELECT + " where u.id = any (?)");
            Array arr = con.createArrayOf("uuid", ids.toArray());
            ps.setArray(1, arr);
            return ps;
        }, rs -> {
            Person p = map(rs);
            out.put(p.id(), p);
        });
        return out;
    }

    public Optional<UUID> lastWorkspaceId(UUID userId) {
        return jdbc.query("select last_workspace_id from user_profiles where user_id = ?",
                (rs, i) -> (UUID) rs.getObject(1), userId).stream().filter(java.util.Objects::nonNull).findFirst();
    }

    public void setLastWorkspace(UUID userId, UUID workspaceId) {
        jdbc.update("update user_profiles set last_workspace_id = ? where user_id = ?", workspaceId, userId);
    }

    /** When a workspace disappears (purge), nobody should keep it as their last workspace. */
    public int clearLastWorkspace(UUID workspaceId) {
        return jdbc.update("update user_profiles set last_workspace_id = null where last_workspace_id = ?", workspaceId);
    }

    private static Person map(java.sql.ResultSet rs) throws java.sql.SQLException {
        return new Person((UUID) rs.getObject("id"), rs.getString("full_name"), rs.getString("username"),
                rs.getString("email"), rs.getBoolean("verified"), rs.getBoolean("active"));
    }
}
