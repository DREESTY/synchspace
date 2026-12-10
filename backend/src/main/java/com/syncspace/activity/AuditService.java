package com.syncspace.activity;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.syncspace.common.id.Ids;
import com.syncspace.common.web.TraceIdFilter;
import java.sql.Timestamp;
import java.time.Clock;
import java.util.Map;
import java.util.UUID;
import org.slf4j.MDC;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Append-only security/audit trail ({@code audit_logs}). Never store raw IPs, emails, tokens or
 * passwords in {@code metadata} — use the hashed values from ClientInfo. {@link AuditRedactor}
 * scrubs metadata on every write as a backstop.
 */
@Service
public class AuditService {

    private static final String INSERT = """
            insert into audit_logs (id, workspace_id, actor_id, action, resource_type, resource_id, ip_hash, metadata,
                                    trace_id, created_at)
            values (?, ?, ?, ?, ?, ?, ?, cast(? as jsonb), ?, ?)
            """;

    private final JdbcTemplate jdbc;
    private final ObjectMapper mapper;
    private final Clock clock;
    private final TransactionTemplate independent;

    public AuditService(JdbcTemplate jdbc, ObjectMapper mapper, Clock clock, PlatformTransactionManager tx) {
        this.jdbc = jdbc;
        this.mapper = mapper;
        this.clock = clock;
        this.independent = new TransactionTemplate(tx);
        this.independent.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
    }

    /** Records within the caller's transaction (rolled back together with the change it describes). */
    public void record(AuditEvent e) {
        try {
            jdbc.update(INSERT, Ids.newId(), e.workspaceId(), e.actorId(), e.action(), e.resourceType(),
                    e.resourceId(), e.ipHash(), mapper.writeValueAsString(AuditRedactor.redact(e.metadata())), currentTraceId(),
                    Timestamp.from(clock.instant()));
        } catch (JsonProcessingException ex) {
            throw new IllegalStateException(ex);
        }
    }

    /** The request's X-Request-Id (TraceIdFilter), so an audit row can be matched to logs. */
    private static String currentTraceId() {
        String id = MDC.get(TraceIdFilter.MDC_KEY);
        return id == null ? null : id.substring(0, Math.min(id.length(), 64));
    }

    /** Records in its own transaction — for events that precede an error response (failed login, token reuse). */
    public void recordIndependently(AuditEvent e) {
        independent.executeWithoutResult(s -> record(e));
    }

    public record AuditEvent(String action, UUID actorId, String resourceType, UUID resourceId, String ipHash,
            UUID workspaceId, Map<String, Object> metadata) {

        public static AuditEvent of(String action, UUID actorId, String ipHash) {
            return new AuditEvent(action, actorId, actorId == null ? null : "USER", actorId, ipHash, null, Map.of());
        }

        public AuditEvent with(Map<String, Object> meta) {
            return new AuditEvent(action, actorId, resourceType, resourceId, ipHash, workspaceId, meta);
        }

        /** A workspace-scoped event: {@code resourceType/resourceId} name the target entity. */
        public static AuditEvent inWorkspace(String action, UUID workspaceId, UUID actorId, String ipHash) {
            return new AuditEvent(action, actorId, null, null, ipHash, workspaceId, Map.of());
        }

        public AuditEvent on(String type, UUID id) {
            return new AuditEvent(action, actorId, type, id, ipHash, workspaceId, metadata);
        }
    }
}
