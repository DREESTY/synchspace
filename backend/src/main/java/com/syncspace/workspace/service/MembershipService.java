package com.syncspace.workspace.service;

import com.syncspace.activity.AuditService;
import com.syncspace.common.revocation.RevocationPublisher;
import com.syncspace.activity.AuditService.AuditEvent;
import com.syncspace.auth.service.RequestContext;
import com.syncspace.common.error.ApiException;
import com.syncspace.user.service.UserDirectory;
import com.syncspace.workspace.access.WorkspaceAccess;
import com.syncspace.workspace.access.WorkspaceAccess.AccessContext;
import com.syncspace.workspace.access.WorkspaceErrors;
import com.syncspace.workspace.access.WorkspacePermission;
import com.syncspace.workspace.access.WorkspacePolicy;
import com.syncspace.workspace.api.MemberDtos.MemberPage;
import com.syncspace.workspace.api.MemberDtos.MemberSort;
import com.syncspace.workspace.api.MemberDtos.MemberView;
import com.syncspace.workspace.domain.WorkspaceMembership;
import com.syncspace.workspace.domain.WorkspaceRole;
import com.syncspace.workspace.repository.WorkspaceMembershipRepository;
import java.nio.charset.StandardCharsets;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.EnumMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * Member directory (search, filter, keyset pagination) and leaving a workspace. Role changes,
 * removal and ownership transfer are added in M5.
 *
 * <p>Email addresses are shown only to members who can manage members (owner/admin): editors and
 * viewers see names and usernames, which is all they need to collaborate.
 */
@Service
public class MembershipService {

    public static final int DEFAULT_LIMIT = 25;
    public static final int MAX_LIMIT = 100;

    private static final String ROLE_RANK = "case m.role when 'OWNER' then 0 when 'ADMIN' then 1 when 'EDITOR' then 2 else 3 end";
    private static final String BASE = """
            select m.user_id, m.role, m.joined_at, m.invited_by, m.version, u.username, u.email,
                   coalesce(p.full_name, u.username) as full_name,
                   lower(coalesce(p.full_name, u.username)) as sort_name,
                   %s as role_rank
              from workspace_memberships m
              join users u on u.id = m.user_id
              left join user_profiles p on p.user_id = m.user_id
             where m.workspace_id = ?
            """.formatted(ROLE_RANK);

    private final WorkspaceAccess access;
    private final WorkspaceMembershipRepository memberships;
    private final UserDirectory users;
    private final AuditService audit;
    private final JdbcTemplate jdbc;
    private final java.time.Clock clock;
    private final RevocationPublisher revocations;

    public MembershipService(WorkspaceAccess access, WorkspaceMembershipRepository memberships, UserDirectory users,
            AuditService audit, JdbcTemplate jdbc, java.time.Clock clock, RevocationPublisher revocations) {
        this.access = access;
        this.memberships = memberships;
        this.users = users;
        this.audit = audit;
        this.jdbc = jdbc;
        this.clock = clock;
        this.revocations = revocations;
    }

    @Transactional(readOnly = true)
    public MemberPage list(UUID workspaceId, String query, WorkspaceRole role, MemberSort sort, String cursor,
            Integer limit) {
        AccessContext a = access.require(workspaceId, WorkspacePermission.VIEW);
        boolean showEmail = a.can(WorkspacePermission.MANAGE_MEMBERS);
        MemberSort s = sort == null ? MemberSort.NAME : sort;
        int n = limit == null ? DEFAULT_LIMIT : Math.max(1, Math.min(MAX_LIMIT, limit));

        StringBuilder sql = new StringBuilder(BASE);
        List<Object> args = new ArrayList<>();
        args.add(workspaceId);
        if (role != null) {
            sql.append(" and m.role = ?");
            args.add(role.name());
        }
        String q = query == null ? "" : query.strip();
        if (!q.isEmpty()) {
            if (q.length() > 100) q = q.substring(0, 100);
            String like = "%" + q.toLowerCase(Locale.ROOT).replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%";
            sql.append(" and (lower(coalesce(p.full_name, '')) like ? or lower(u.username) like ?");
            args.add(like);
            args.add(like);
            if (showEmail) {
                sql.append(" or lower(u.email) like ?");
                args.add(like);
            }
            sql.append(")");
        }
        Cursor c = Cursor.decode(cursor, s);
        if (c != null) {
            switch (s) {
                case NAME -> {
                    sql.append(" and (lower(coalesce(p.full_name, u.username)), m.user_id) > (?, ?)");
                    args.add(c.name());
                    args.add(c.userId());
                }
                case JOINED -> {
                    sql.append(" and (m.joined_at, m.user_id) < (?, ?)");
                    args.add(Timestamp.from(c.joinedAt()));
                    args.add(c.userId());
                }
                case ROLE -> {
                    sql.append(" and (").append(ROLE_RANK).append(", lower(coalesce(p.full_name, u.username)), m.user_id) > (?, ?, ?)");
                    args.add(c.rank());
                    args.add(c.name());
                    args.add(c.userId());
                }
            }
        }
        sql.append(switch (s) {
            case NAME -> " order by sort_name, m.user_id";
            case JOINED -> " order by m.joined_at desc, m.user_id desc";
            case ROLE -> " order by role_rank, sort_name, m.user_id";
        });
        sql.append(" limit ?");
        args.add(n + 1);

        List<Row> rows = jdbc.query(sql.toString(), (rs, i) -> Row.of(rs), args.toArray());
        boolean more = rows.size() > n;
        if (more) rows = rows.subList(0, n);
        List<MemberView> items = rows.stream().map(r -> r.view(showEmail, a.userId())).toList();
        String next = more ? Cursor.of(s, rows.get(rows.size() - 1)).encode() : null;
        return new MemberPage(items, next, roleCounts(workspaceId));
    }

    @Transactional(readOnly = true)
    public MemberView get(UUID workspaceId, UUID userId) {
        AccessContext a = access.require(workspaceId, WorkspacePermission.VIEW);
        return jdbc.query(BASE + " and m.user_id = ?", (rs, i) -> Row.of(rs), workspaceId, userId).stream()
                .findFirst().map(r -> r.view(a.can(WorkspacePermission.MANAGE_MEMBERS), a.userId()))
                .orElseThrow(MembershipService::memberNotFound);
    }

    /** Leaves the workspace. The owner must transfer ownership first. */
    @Transactional
    public void leave(UUID workspaceId, RequestContext ctx) {
        AccessContext a = access.requireLocked(workspaceId, WorkspacePermission.VIEW);
        if (!WorkspacePolicy.canLeave(a.role())) {
            throw WorkspaceErrors.forbidden("OWNER_CANNOT_LEAVE",
                    "Transfer ownership to another member before leaving this workspace.");
        }
        WorkspaceMembership m = memberships.lock(workspaceId, a.userId()).orElseThrow(WorkspaceErrors::notFound);
        DepartureCounts left = DepartureCounts.of(jdbc, workspaceId, a.userId());
        memberships.delete(m); // the member's document grants go with it (FK cascade)
        memberships.flush();
        revocations.member(workspaceId, a.userId());
        users.lastWorkspaceId(a.userId()).filter(workspaceId::equals).ifPresent(x -> users.setLastWorkspace(a.userId(), null));
        audit.record(AuditEvent.inWorkspace("member.left", workspaceId, a.userId(), ctx.ipHash())
                .on("USER", a.userId()).with(left.withRole(m.getRole())));
    }

    Map<WorkspaceRole, Long> roleCounts(UUID workspaceId) {
        Map<WorkspaceRole, Long> counts = new EnumMap<>(WorkspaceRole.class);
        for (WorkspaceRole r : WorkspaceRole.values()) counts.put(r, 0L);
        jdbc.query("select role, count(*) from workspace_memberships where workspace_id = ? group by role",
                rs -> {
                    counts.put(WorkspaceRole.valueOf(rs.getString(1)), rs.getLong(2));
                }, workspaceId);
        return counts;
    }

    static ApiException memberNotFound() {
        return new ApiException(HttpStatus.NOT_FOUND, "MEMBER_NOT_FOUND", "That person isn't a member of this workspace.");
    }

    record Row(UUID userId, WorkspaceRole role, Instant joinedAt, UUID invitedBy, long version, String username,
            String email, String fullName, String sortName, int rank) {

        static Row of(ResultSet rs) throws SQLException {
            return new Row((UUID) rs.getObject("user_id"), WorkspaceRole.valueOf(rs.getString("role")),
                    rs.getTimestamp("joined_at").toInstant(), (UUID) rs.getObject("invited_by"), rs.getLong("version"),
                    rs.getString("username"), rs.getString("email"), rs.getString("full_name"),
                    rs.getString("sort_name"), rs.getInt("role_rank"));
        }

        MemberView view(boolean showEmail, UUID me) {
            return new MemberView(userId, fullName, username, showEmail ? email : null, role, joinedAt, invitedBy,
                    userId.equals(me), version);
        }
    }

    /** Opaque keyset cursor: base64url("SORT|rank|name|joinedAtMillis|userId"), bound to its sort. */
    record Cursor(MemberSort sort, int rank, String name, Instant joinedAt, UUID userId) {

        static Cursor of(MemberSort sort, Row r) {
            return new Cursor(sort, r.rank(), r.sortName(), r.joinedAt(), r.userId());
        }

        String encode() {
            String raw = sort + "|" + rank + "|" + joinedAt.toEpochMilli() + "|" + userId + "|" + name;
            return Base64.getUrlEncoder().withoutPadding().encodeToString(raw.getBytes(StandardCharsets.UTF_8));
        }

        static Cursor decode(String s, MemberSort expected) {
            if (s == null || s.isBlank()) return null;
            try {
                String raw = new String(Base64.getUrlDecoder().decode(s), StandardCharsets.UTF_8);
                String[] p = raw.split("\\|", 5);
                MemberSort sort = MemberSort.valueOf(p[0]);
                if (sort != expected || p.length != 5) throw new IllegalArgumentException();
                return new Cursor(sort, Integer.parseInt(p[1]), p[4], Instant.ofEpochMilli(Long.parseLong(p[2])),
                        UUID.fromString(p[3]));
            } catch (RuntimeException e) {
                throw new ApiException(HttpStatus.BAD_REQUEST, "INVALID_CURSOR", "The page cursor is invalid.");
            }
        }
    }
}
