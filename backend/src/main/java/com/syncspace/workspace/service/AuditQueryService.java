package com.syncspace.workspace.service;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.syncspace.activity.AuditRedactor;
import com.syncspace.common.error.ApiException;
import com.syncspace.user.service.UserDirectory;
import com.syncspace.user.service.UserDirectory.Person;
import com.syncspace.workspace.access.WorkspaceAccess;
import com.syncspace.workspace.access.WorkspaceAccess.AccessContext;
import com.syncspace.workspace.access.WorkspacePermission;
import com.syncspace.workspace.api.AuditDtos.ActorRef;
import com.syncspace.workspace.api.AuditDtos.AuditEventView;
import com.syncspace.workspace.api.AuditDtos.AuditPage;
import com.syncspace.workspace.api.AuditDtos.SortOrder;
import com.syncspace.workspace.api.AuditDtos.TargetRef;
import java.nio.charset.StandardCharsets;
import java.sql.Array;
import java.sql.PreparedStatement;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.regex.Pattern;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * Workspace audit history: filtered, keyset-paginated, newest or oldest first.
 *
 * <p>Every query is pinned to the path's workspace in SQL ({@code workspace_id = ?}), after
 * {@link WorkspaceAccess} has confirmed the caller holds VIEW_AUDIT_LOG there, so records of other
 * workspaces are unreachable whatever the filters. All filter values are bound parameters; the SQL
 * text is built only from fixed fragments. Metadata is redacted again on the way out.
 */
@Service
public class AuditQueryService {

    public static final int DEFAULT_LIMIT = 50;
    public static final int MAX_LIMIT = 200;
    public static final int MAX_ACTIONS = 20;

    private static final Pattern ACTION = Pattern.compile("^[a-z][a-z0-9_.]{0,63}$");
    private static final Pattern CATEGORY = Pattern.compile("^[a-z][a-z0-9_]{0,31}$");
    private static final Set<String> TARGET_TYPES = Set.of("WORKSPACE", "USER", "INVITATION", "DOCUMENT");
    private static final TypeReference<Map<String, Object>> MAP = new TypeReference<>() {};

    public record Filters(UUID actorId, List<String> actions, String category, String targetType, UUID targetId,
            Instant from, Instant to) {}

    private final WorkspaceAccess access;
    private final UserDirectory users;
    private final JdbcTemplate jdbc;
    private final ObjectMapper mapper;

    public AuditQueryService(WorkspaceAccess access, UserDirectory users, JdbcTemplate jdbc, ObjectMapper mapper) {
        this.access = access;
        this.users = users;
        this.jdbc = jdbc;
        this.mapper = mapper;
    }

    @Transactional(readOnly = true)
    public AuditPage list(UUID workspaceId, Filters f, SortOrder order, String cursor, Integer limit) {
        AccessContext a = access.require(workspaceId, WorkspacePermission.VIEW_AUDIT_LOG);
        validate(f);
        SortOrder o = order == null ? SortOrder.DESC : order;
        int n = limit == null ? DEFAULT_LIMIT : Math.max(1, Math.min(MAX_LIMIT, limit));

        StringBuilder sql = new StringBuilder("""
                select id, actor_id, action, resource_type, resource_id, metadata::text as metadata, trace_id, created_at
                  from audit_logs where workspace_id = ?""");
        List<Object> args = new ArrayList<>();
        args.add(a.workspaceId());
        if (f.actorId() != null) {
            sql.append(" and actor_id = ?");
            args.add(f.actorId());
        }
        List<String> actions = f.actions() == null ? List.of() : List.copyOf(new LinkedHashSet<>(f.actions()));
        if (!actions.isEmpty()) {
            sql.append(" and action = any (?)");
            args.add(actions.toArray(String[]::new));
        }
        if (f.category() != null) {
            sql.append(" and action like ?");
            args.add(f.category() + ".%"); // validated: letters, digits and _ only, so no LIKE wildcards
        }
        if (f.targetType() != null) {
            sql.append(" and resource_type = ?");
            args.add(f.targetType());
        }
        if (f.targetId() != null) {
            sql.append(" and resource_id = ?");
            args.add(f.targetId());
        }
        if (f.from() != null) {
            sql.append(" and created_at >= ?");
            args.add(Timestamp.from(f.from()));
        }
        if (f.to() != null) {
            sql.append(" and created_at < ?");
            args.add(Timestamp.from(f.to()));
        }
        Cursor c = Cursor.decode(cursor, o);
        if (c != null) {
            sql.append(o == SortOrder.DESC ? " and (created_at, id) < (?, ?)" : " and (created_at, id) > (?, ?)");
            args.add(Timestamp.from(c.createdAt()));
            args.add(c.id());
        }
        sql.append(o == SortOrder.DESC ? " order by created_at desc, id desc" : " order by created_at, id");
        sql.append(" limit ?");
        args.add(n + 1);

        List<Raw> rows = jdbc.query(con -> {
            PreparedStatement ps = con.prepareStatement(sql.toString());
            for (int i = 0; i < args.size(); i++) {
                Object v = args.get(i);
                if (v instanceof String[] arr) {
                    Array sqlArr = con.createArrayOf("varchar", arr);
                    ps.setArray(i + 1, sqlArr);
                } else {
                    ps.setObject(i + 1, v);
                }
            }
            return ps;
        }, (rs, i) -> new Raw((UUID) rs.getObject("id"), (UUID) rs.getObject("actor_id"), rs.getString("action"),
                rs.getString("resource_type"), (UUID) rs.getObject("resource_id"), rs.getString("metadata"),
                rs.getString("trace_id"), rs.getTimestamp("created_at").toInstant()));
        boolean more = rows.size() > n;
        if (more) rows = rows.subList(0, n);

        Set<UUID> people = new HashSet<>();
        Set<UUID> invitationIds = new HashSet<>();
        for (Raw r : rows) {
            if (r.actorId() != null) people.add(r.actorId());
            if ("USER".equals(r.resourceType()) && r.resourceId() != null) people.add(r.resourceId());
            if ("INVITATION".equals(r.resourceType()) && r.resourceId() != null) invitationIds.add(r.resourceId());
        }
        Map<UUID, Person> persons = users.findAll(people);
        Map<UUID, String> invitationEmails = invitationEmails(a.workspaceId(), invitationIds);
        String workspaceName = a.workspace().getName();

        List<AuditEventView> items = rows.stream().map(r -> {
            Person actor = r.actorId() == null ? null : persons.get(r.actorId());
            ActorRef actorRef = r.actorId() == null ? null
                    : new ActorRef(r.actorId(), actor == null ? null : actor.fullName(), actor == null ? null : actor.username());
            TargetRef target = r.resourceType() == null ? null : new TargetRef(r.resourceType(), r.resourceId(),
                    switch (r.resourceType()) {
                        case "USER" -> persons.containsKey(r.resourceId()) ? persons.get(r.resourceId()).fullName() : null;
                        case "INVITATION" -> invitationEmails.get(r.resourceId());
                        case "WORKSPACE" -> workspaceName;
                        // Pages get no label: titles never enter the audit log (private pages' titles
                        // are content, and admins read the log).
                        default -> null;
                    });
            return new AuditEventView(r.id(), r.action(), actorRef, target, r.createdAt(), r.traceId(), metadata(r.metadata()));
        }).toList();
        String next = more ? new Cursor(o, rows.get(rows.size() - 1).createdAt(), rows.get(rows.size() - 1).id()).encode() : null;
        return new AuditPage(items, next);
    }

    private void validate(Filters f) {
        if (f.actions() != null) {
            if (f.actions().size() > MAX_ACTIONS) throw bad("action", "at most " + MAX_ACTIONS + " actions");
            for (String s : f.actions()) if (s == null || !ACTION.matcher(s).matches()) throw bad("action", "invalid action");
        }
        if (f.category() != null && !CATEGORY.matcher(f.category()).matches()) throw bad("category", "invalid category");
        if (f.targetType() != null && !TARGET_TYPES.contains(f.targetType())) {
            throw bad("targetType", "must be one of WORKSPACE, USER, INVITATION, DOCUMENT");
        }
        if (f.from() != null && f.to() != null && !f.from().isBefore(f.to())) throw bad("from", "must be before 'to'");
    }

    /** Invitation addresses for labels, only for invitations of this workspace. */
    private Map<UUID, String> invitationEmails(UUID workspaceId, Set<UUID> ids) {
        Map<UUID, String> out = new HashMap<>();
        if (ids.isEmpty()) return out;
        jdbc.query(con -> {
            PreparedStatement ps = con.prepareStatement(
                    "select id, email from workspace_invitations where workspace_id = ? and id = any (?)");
            ps.setObject(1, workspaceId);
            ps.setArray(2, con.createArrayOf("uuid", ids.toArray()));
            return ps;
        }, rs -> {
            out.put((UUID) rs.getObject(1), rs.getString(2));
        });
        return out;
    }

    private Map<String, Object> metadata(String json) {
        try {
            return AuditRedactor.redact(json == null ? Map.of() : mapper.readValue(json, MAP));
        } catch (Exception e) {
            return Map.of();
        }
    }

    private static ApiException bad(String field, String message) {
        return new ApiException(HttpStatus.BAD_REQUEST, "VALIDATION_FAILED", "Request validation failed.",
                Map.of("errors", List.of(Map.of("field", field, "message", message))));
    }

    record Raw(UUID id, UUID actorId, String action, String resourceType, UUID resourceId, String metadata,
            String traceId, Instant createdAt) {}

    /** Keyset cursor bound to its sort order. */
    record Cursor(SortOrder order, Instant createdAt, UUID id) {
        String encode() {
            return Base64.getUrlEncoder().withoutPadding()
                    .encodeToString((order + "|" + createdAt + "|" + id).getBytes(StandardCharsets.UTF_8));
        }

        static Cursor decode(String s, SortOrder expected) {
            if (s == null || s.isBlank()) return null;
            try {
                String[] p = new String(Base64.getUrlDecoder().decode(s), StandardCharsets.UTF_8).split("\\|", 3);
                SortOrder o = SortOrder.valueOf(p[0]);
                if (o != expected) throw new IllegalArgumentException();
                return new Cursor(o, Instant.parse(p[1]), UUID.fromString(p[2]));
            } catch (RuntimeException e) {
                throw new ApiException(HttpStatus.BAD_REQUEST, "INVALID_CURSOR", "The page cursor is invalid.");
            }
        }
    }
}
