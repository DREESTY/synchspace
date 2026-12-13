package com.syncspace.workspace.service;

import com.syncspace.activity.AuditService;
import com.syncspace.activity.AuditService.AuditEvent;
import com.syncspace.user.service.UserDirectory;
import com.syncspace.workspace.domain.Workspace;
import com.syncspace.workspace.domain.WorkspaceInvitation;
import com.syncspace.workspace.repository.WorkspaceInvitationRepository;
import com.syncspace.workspace.repository.WorkspaceMembershipRepository;
import com.syncspace.workspace.repository.WorkspaceRepository;
import java.time.Clock;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import net.javacrumbs.shedlock.spring.annotation.SchedulerLock;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.data.domain.Limit;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Scheduled housekeeping (one instance at a time via ShedLock): purges workspaces whose 30-day
 * restore window has passed, sweeps abandoned avatar uploads and expires stale invitations. Tests call the methods directly.
 */
@Component
public class WorkspaceMaintenance {

    private static final Logger log = LoggerFactory.getLogger(WorkspaceMaintenance.class);

    private final WorkspaceRepository workspaces;
    private final WorkspaceMembershipRepository memberships;
    private final WorkspaceInvitationRepository invitations;
    private final WorkspaceAvatarService avatars;
    private final UserDirectory users;
    private final AuditService audit;
    private final JdbcTemplate jdbc;
    private final Clock clock;
    private final TransactionTemplate tx;

    public WorkspaceMaintenance(WorkspaceRepository workspaces, WorkspaceMembershipRepository memberships,
            WorkspaceInvitationRepository invitations, WorkspaceAvatarService avatars, UserDirectory users,
            AuditService audit, JdbcTemplate jdbc, Clock clock, PlatformTransactionManager txm) {
        this.workspaces = workspaces;
        this.memberships = memberships;
        this.invitations = invitations;
        this.avatars = avatars;
        this.users = users;
        this.audit = audit;
        this.jdbc = jdbc;
        this.clock = clock;
        this.tx = new TransactionTemplate(txm);
    }

    @Scheduled(fixedDelayString = "${syncspace.workspaces.purge-interval:PT1H}", initialDelayString = "PT1M")
    @SchedulerLock(name = "workspace-maintenance", lockAtMostFor = "PT30M")
    public void scheduledRun() {
        int purged = purgeDue();
        int swept = avatars.sweepExpiredUploads();
        int expired = expireInvitations();
        if (purged + swept + expired > 0) {
            log.info("Workspace maintenance: purged {} workspaces, swept {} uploads, expired {} invitations",
                    purged, swept, expired);
        }
    }

    /**
     * Marks pending invitations past their expiry as EXPIRED. Expired invitations are already
     * unusable (see {@code effectiveStatus}); this keeps the stored status and audit trail honest.
     */
    public int expireInvitations() {
        Instant now = clock.instant();
        Integer n = tx.execute(s -> {
            List<WorkspaceInvitation> due = invitations.findExpiredPending(now, Limit.of(500));
            for (WorkspaceInvitation i : due) {
                i.expire(now);
                audit.record(AuditEvent.inWorkspace("invitation.expired", i.getWorkspaceId(), null, null)
                        .on("INVITATION", i.getId()));
            }
            invitations.saveAllAndFlush(due);
            return due.size();
        });
        return n == null ? 0 : n;
    }

    /** Purges every workspace past {@code purge_after}, each in its own transaction. */
    public int purgeDue() {
        Instant now = clock.instant();
        List<UUID> due = workspaces.findDueForPurge(now, Limit.of(100)).stream().map(Workspace::getId).toList();
        int n = 0;
        for (UUID id : due) {
            String avatarKey = tx.execute(s -> purgeOne(id, now));
            if (avatarKey != null) avatars.deleteQuietly(avatarKey);
            n++;
        }
        return n;
    }

    private String purgeOne(UUID id, Instant now) {
        Workspace w = workspaces.lockById(id).orElse(null);
        if (w == null || w.getPurgedAt() != null || w.getPurgeAfter() == null || now.isBefore(w.getPurgeAfter())) {
            return null; // restored or purged concurrently
        }
        String avatarKey = w.getAvatarKey();
        List<String> pendingKeys = jdbc.queryForList(
                "select object_key from storage_uploads where workspace_id = ? and confirmed_at is null", String.class, id);
        // Documents first (one statement, so parents and children go together; grants, visits and
        // Yjs state follow through FK cascades), then the memberships they reference.
        int documents = jdbc.update("delete from documents where workspace_id = ?", id);
        int members = memberships.deleteAllInWorkspace(id);
        int invites = invitations.deleteAllInWorkspace(id);
        jdbc.update("delete from storage_uploads where workspace_id = ?", id);
        users.clearLastWorkspace(id);
        w.purge(now);
        workspaces.saveAndFlush(w);
        audit.record(AuditEvent.inWorkspace("workspace.purged", id, null, null).on("WORKSPACE", id)
                .with(Map.of("memberships", members, "invitations", invites, "documents", documents)));
        pendingKeys.forEach(avatars::deleteQuietly);
        return avatarKey;
    }
}
