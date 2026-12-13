package com.syncspace.workspace.service;

import com.syncspace.activity.AuditService;
import com.syncspace.common.revocation.RevocationPublisher;
import com.syncspace.activity.AuditService.AuditEvent;
import com.syncspace.auth.service.RequestContext;
import com.syncspace.common.security.AuthenticatedUser;
import com.syncspace.common.security.PasswordHasher;
import com.syncspace.common.security.RateLimiter;
import com.syncspace.user.service.UserDirectory;
import com.syncspace.user.repository.UserRepository;
import com.syncspace.workspace.access.Slugs;
import com.syncspace.workspace.access.WorkspaceAccess;
import com.syncspace.workspace.access.WorkspaceAccess.AccessContext;
import com.syncspace.workspace.access.WorkspaceErrors;
import com.syncspace.workspace.access.WorkspacePermission;
import com.syncspace.workspace.api.WorkspaceDtos.CreateWorkspaceRequest;
import com.syncspace.workspace.api.WorkspaceDtos.PreferencesDto;
import com.syncspace.workspace.api.WorkspaceDtos.UpdateWorkspaceRequest;
import com.syncspace.workspace.api.WorkspaceDtos.WorkspaceDetail;
import com.syncspace.workspace.api.WorkspaceDtos.WorkspaceList;
import com.syncspace.workspace.api.WorkspaceDtos.WorkspaceSummary;
import com.syncspace.workspace.domain.IconColor;
import com.syncspace.workspace.domain.Workspace;
import com.syncspace.workspace.domain.WorkspaceMembership;
import com.syncspace.workspace.domain.WorkspacePreferences;
import com.syncspace.workspace.domain.WorkspaceRole;
import com.syncspace.workspace.domain.WorkspaceStatus;
import com.syncspace.workspace.repository.WorkspaceMembershipRepository;
import com.syncspace.workspace.repository.WorkspaceRepository;
import jakarta.persistence.EntityManager;
import java.time.Clock;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionTemplate;

/** Workspace lifecycle: create, read, update, archive/restore, delete (30-day window), switch. */
@Service
public class WorkspaceService {

    private static final int SLUG_ATTEMPTS = 5;

    private final WorkspaceRepository workspaces;
    private final WorkspaceMembershipRepository memberships;
    private final WorkspaceAccess access;
    private final WorkspaceViews views;
    private final WorkspaceProperties props;
    private final AuditService audit;
    private final RateLimiter limiter;
    private final PasswordHasher hasher;
    private final UserRepository userRepo;
    private final UserDirectory users;
    private final JdbcTemplate jdbc;
    private final EntityManager em;
    private final Clock clock;
    private final RevocationPublisher revocations;
    private final TransactionTemplate tx;

    public WorkspaceService(WorkspaceRepository workspaces, WorkspaceMembershipRepository memberships,
            WorkspaceAccess access, WorkspaceViews views, WorkspaceProperties props, AuditService audit,
            RateLimiter limiter, PasswordHasher hasher, UserRepository userRepo, UserDirectory users,
            JdbcTemplate jdbc, EntityManager em, Clock clock, PlatformTransactionManager txm,
            RevocationPublisher revocations) {
        this.workspaces = workspaces;
        this.revocations = revocations;
        this.memberships = memberships;
        this.access = access;
        this.views = views;
        this.props = props;
        this.audit = audit;
        this.limiter = limiter;
        this.hasher = hasher;
        this.userRepo = userRepo;
        this.users = users;
        this.jdbc = jdbc;
        this.em = em;
        this.clock = clock;
        this.tx = new TransactionTemplate(txm);
    }

    // ---------------------------------------------------------------- create

    /**
     * Creates the workspace and the creator's OWNER membership in one transaction. A derived slug
     * that loses a race to a concurrent insert is retried with the next suffix in a new transaction.
     */
    public WorkspaceDetail create(AuthenticatedUser me, CreateWorkspaceRequest req, RequestContext ctx) {
        limiter.enforce("workspace-create-user", me.userId().toString());
        String name = req.name().strip();
        if (name.isEmpty()) {
            throw WorkspaceErrors.field(HttpStatus.BAD_REQUEST, "VALIDATION_FAILED", "Request validation failed.",
                    "name", "must not be blank");
        }
        boolean explicitSlug = req.slug() != null;
        if (explicitSlug && !Slugs.isValid(req.slug())) throw slugReserved();
        for (int attempt = 0; ; attempt++) {
            try {
                return tx.execute(s -> createOnce(me, req, name, explicitSlug, ctx));
            } catch (DataIntegrityViolationException e) {
                if (!isSlugConflict(e)) throw e;
                if (explicitSlug) throw slugTaken();
                if (attempt + 1 >= SLUG_ATTEMPTS) throw WorkspaceErrors.conflict("SLUG_TAKEN",
                        "Couldn't find a free address for this workspace. Choose one yourself.");
            }
        }
    }

    private WorkspaceDetail createOnce(AuthenticatedUser me, CreateWorkspaceRequest req, String name,
            boolean explicitSlug, RequestContext ctx) {
        Instant now = clock.instant();
        // Serialise concurrent creates by the same user so the quota can't be raced past.
        jdbc.queryForObject("select pg_advisory_xact_lock(hashtextextended(?, 0))", Object.class,
                "workspace-create:" + me.userId());
        long owned = jdbc.queryForObject(
                "select count(*) from workspaces where owner_id = ? and purged_at is null", Long.class, me.userId());
        if (owned >= props.maxOwnedPerUser()) {
            throw WorkspaceErrors.conflict("WORKSPACE_LIMIT_REACHED",
                    "You can own at most " + props.maxOwnedPerUser() + " workspaces. Delete one you no longer need.");
        }
        long joined = jdbc.queryForObject(
                "select count(*) from workspace_memberships where user_id = ?", Long.class, me.userId());
        if (joined >= props.maxMembershipsPerUser()) {
            throw WorkspaceErrors.conflict("MEMBERSHIP_LIMIT_REACHED",
                    "You're in the maximum number of workspaces (" + props.maxMembershipsPerUser() + ").");
        }
        String slug = explicitSlug ? req.slug() : nextFreeSlug(Slugs.fromName(name));
        if (explicitSlug && workspaces.existsBySlug(slug)) throw slugTaken();

        Workspace w = Workspace.create(name, slug, strip(req.description()), blankToNull(req.iconEmoji()),
                req.iconColor() == null ? colorFor(name) : req.iconColor(), me.userId(), now);
        workspaces.saveAndFlush(w);
        memberships.saveAndFlush(WorkspaceMembership.join(w.getId(), me.userId(), WorkspaceRole.OWNER, null, now));
        users.setLastWorkspace(me.userId(), w.getId());
        audit.record(AuditEvent.inWorkspace("workspace.created", w.getId(), me.userId(), ctx.ipHash())
                .on("WORKSPACE", w.getId()).with(Map.of("slug", slug)));
        return views.detail(w, WorkspaceRole.OWNER);
    }

    private String nextFreeSlug(String base) {
        Set<String> taken = new HashSet<>(workspaces.findSlugsStartingWith(base));
        for (int n = 1; n < 10_000; n++) {
            String candidate = Slugs.withSuffix(base, n);
            if (!taken.contains(candidate)) return candidate;
        }
        throw slugTaken();
    }

    /** Stable pleasant colour from the name, so the generated icon doesn't change on reload. */
    static IconColor colorFor(String name) {
        IconColor[] all = IconColor.values();
        return all[Math.floorMod(name.toLowerCase(Locale.ROOT).hashCode(), all.length)];
    }

    // ---------------------------------------------------------------- read

    /**
     * The caller's workspaces. {@code ACTIVE}: every workspace they belong to. {@code ARCHIVED} /
     * {@code DELETED}: only workspaces they own (nobody else can see those). Bounded by the
     * membership limit, so not paginated.
     */
    @Transactional(readOnly = true)
    public WorkspaceList list(AuthenticatedUser me, WorkspaceStatus status) {
        Map<UUID, WorkspaceRole> roles = new LinkedHashMap<>();
        for (WorkspaceMembership m : memberships.findByUser(me.userId())) roles.put(m.getWorkspaceId(), m.getRole());
        List<Workspace> found = roles.isEmpty() ? List.of() : workspaces.findAllById(roles.keySet());
        List<Workspace> visible = found.stream()
                .filter(w -> w.getPurgedAt() == null && w.getStatus() == status)
                .filter(w -> status == WorkspaceStatus.ACTIVE || roles.get(w.getId()) == WorkspaceRole.OWNER)
                .sorted(Comparator.comparing((Workspace w) -> w.getName().toLowerCase(Locale.ROOT))
                        .thenComparing(Workspace::getId))
                .toList();
        Map<UUID, Long> counts = memberCounts(visible.stream().map(Workspace::getId).toList());
        List<WorkspaceSummary> items = new ArrayList<>();
        for (Workspace w : visible) items.add(views.summary(w, roles.get(w.getId()), counts.getOrDefault(w.getId(), 0L)));
        UUID last = users.lastWorkspaceId(me.userId())
                .filter(id -> visible.stream().anyMatch(w -> w.getId().equals(id) && w.isActive()))
                .orElse(null);
        return new WorkspaceList(items, status == WorkspaceStatus.ACTIVE ? last : null);
    }

    private Map<UUID, Long> memberCounts(List<UUID> ids) {
        Map<UUID, Long> out = new java.util.HashMap<>();
        if (ids.isEmpty()) return out;
        jdbc.query(con -> {
            var ps = con.prepareStatement(
                    "select workspace_id, count(*) from workspace_memberships where workspace_id = any (?) group by workspace_id");
            ps.setArray(1, con.createArrayOf("uuid", ids.toArray()));
            return ps;
        }, rs -> {
            out.put((UUID) rs.getObject(1), rs.getLong(2));
        });
        return out;
    }

    @Transactional(readOnly = true)
    public WorkspaceDetail get(UUID id) {
        AccessContext a = access.require(id, WorkspacePermission.VIEW);
        return views.detail(a.workspace(), a.role());
    }

    /** Slug → workspace for URLs. Same 404 for "no such slug" and "not a member". */
    @Transactional(readOnly = true)
    public WorkspaceDetail resolve(String slug) {
        if (slug == null || !slug.matches(com.syncspace.workspace.api.WorkspaceDtos.SLUG_PATTERN)) {
            throw WorkspaceErrors.notFound();
        }
        UUID id = jdbc.query("select id from workspaces where slug = ?", (rs, i) -> (UUID) rs.getObject(1), slug)
                .stream().findFirst().orElseThrow(WorkspaceErrors::notFound);
        return get(id);
    }

    // ---------------------------------------------------------------- update

    @Transactional
    public WorkspaceDetail update(UUID id, UpdateWorkspaceRequest req, RequestContext ctx) {
        AccessContext a = access.requireLocked(id, WorkspacePermission.UPDATE_SETTINGS);
        Workspace w = a.workspace();
        if (w.getVersion() != req.version()) throw WorkspaceErrors.versionConflict();
        Instant now = clock.instant();
        Map<String, Object> changes = new LinkedHashMap<>();

        if (req.name() != null) {
            String name = req.name().strip();
            if (name.isEmpty()) throw WorkspaceErrors.field(HttpStatus.BAD_REQUEST, "VALIDATION_FAILED",
                    "Request validation failed.", "name", "must not be blank");
            if (!name.equals(w.getName())) {
                changes.put("name", Map.of("from", w.getName(), "to", name));
                w.rename(name, now);
            }
        }
        if (req.slug() != null && !req.slug().equals(w.getSlug())) {
            if (!Slugs.isValid(req.slug())) throw slugReserved();
            if (workspaces.existsBySlug(req.slug())) throw slugTaken();
            changes.put("slug", Map.of("from", w.getSlug(), "to", req.slug()));
            w.changeSlug(req.slug(), now);
        }
        if (req.description() != null && !req.description().strip().equals(w.getDescription())) {
            changes.put("description", fromTo(w.getDescription(), req.description().strip()));
            w.describe(req.description().strip(), now);
        }
        if (req.iconEmoji() != null || req.iconColor() != null) {
            String emoji = req.iconEmoji() == null ? w.getIconEmoji() : blankToNull(req.iconEmoji());
            IconColor color = req.iconColor() == null ? w.getIconColor() : req.iconColor();
            if (!Objects.equals(emoji, w.getIconEmoji()) || color != w.getIconColor()) {
                changes.put("icon", fromTo(iconOf(w.getIconEmoji(), w.getIconColor()), iconOf(emoji, color)));
                w.changeIcon(emoji, color, now);
            }
        }
        Map<String, Object> settingChanges = new LinkedHashMap<>();
        if (req.preferences() != null) {
            WorkspacePreferences next = toPreferences(req.preferences());
            WorkspacePreferences prev = w.getPreferences();
            if (!next.equals(prev)) {
                if (next.adminsCanInvite() != prev.adminsCanInvite()) settingChanges.put("adminsCanInvite", fromTo(prev.adminsCanInvite(), next.adminsCanInvite()));
                if (!next.allowedEmailDomains().equals(prev.allowedEmailDomains())) {
                    settingChanges.put("allowedEmailDomains", fromTo(prev.allowedEmailDomains(), next.allowedEmailDomains()));
                }
                if (next.invitationExpiryDays() != prev.invitationExpiryDays()) {
                    settingChanges.put("invitationExpiryDays", fromTo(prev.invitationExpiryDays(), next.invitationExpiryDays()));
                }
                if (next.defaultInviteRole() != prev.defaultInviteRole()) {
                    settingChanges.put("defaultInviteRole", fromTo(prev.defaultInviteRole().name(), next.defaultInviteRole().name()));
                }
                w.changePreferences(next, now);
            }
        }
        try {
            workspaces.saveAndFlush(w);
        } catch (DataIntegrityViolationException e) {
            if (isSlugConflict(e)) throw slugTaken();
            throw e;
        }
        if (!changes.isEmpty()) {
            audit.record(AuditEvent.inWorkspace("workspace.updated", w.getId(), a.userId(), ctx.ipHash())
                    .on("WORKSPACE", w.getId()).with(Map.of("changes", changes)));
        }
        if (!settingChanges.isEmpty()) {
            audit.record(AuditEvent.inWorkspace("workspace.settings_changed", w.getId(), a.userId(), ctx.ipHash())
                    .on("WORKSPACE", w.getId()).with(Map.of("changes", settingChanges)));
        }
        return views.detail(w, a.role());
    }

    static WorkspacePreferences toPreferences(PreferencesDto p) {
        if (p.defaultInviteRole() == WorkspaceRole.OWNER) {
            throw WorkspaceErrors.field(HttpStatus.BAD_REQUEST, "VALIDATION_FAILED", "Request validation failed.",
                    "preferences.defaultInviteRole", "OWNER can't be invited");
        }
        List<String> domains = p.allowedEmailDomains().stream().map(d -> d.strip().toLowerCase(Locale.ROOT))
                .distinct().sorted().toList();
        return new WorkspacePreferences(p.adminsCanInvite(), domains, p.invitationExpiryDays(), p.defaultInviteRole());
    }

    // ---------------------------------------------------------------- lifecycle

    @Transactional
    public WorkspaceDetail archive(UUID id, RequestContext ctx) {
        AccessContext a = access.requireOwnerAnyStatus(id, WorkspacePermission.ARCHIVE_AND_RESTORE);
        Workspace w = a.workspace();
        if (w.getStatus() != WorkspaceStatus.ACTIVE) {
            throw WorkspaceErrors.conflict("WORKSPACE_NOT_ACTIVE", "Only an active workspace can be archived.");
        }
        w.archive(clock.instant());
        workspaces.saveAndFlush(w);
        revocations.workspace(w.getId());
        audit.record(AuditEvent.inWorkspace("workspace.archived", w.getId(), a.userId(), ctx.ipHash())
                .on("WORKSPACE", w.getId()));
        return views.detail(w, a.role());
    }

    /** Restores an archived workspace, or a deleted one inside its retention window. */
    @Transactional
    public WorkspaceDetail restore(UUID id, RequestContext ctx) {
        AccessContext a = access.requireOwnerAnyStatus(id, WorkspacePermission.ARCHIVE_AND_RESTORE);
        Workspace w = a.workspace();
        Instant now = clock.instant();
        WorkspaceStatus from = w.getStatus();
        switch (from) {
            case ARCHIVED -> w.unarchive(now);
            case DELETED -> {
                if (!now.isBefore(w.getPurgeAfter())) throw WorkspaceErrors.notFound();
                w.restoreDeleted(now);
            }
            case ACTIVE -> throw WorkspaceErrors.conflict("WORKSPACE_ALREADY_ACTIVE", "This workspace is already active.");
        }
        workspaces.saveAndFlush(w);
        audit.record(AuditEvent.inWorkspace("workspace.restored", w.getId(), a.userId(), ctx.ipHash())
                .on("WORKSPACE", w.getId()).with(Map.of("from", from.name())));
        return views.detail(w, a.role());
    }

    /**
     * Soft delete: members lose access immediately; the owner can restore it until
     * {@code purgeAfter}. Requires the owner's password and the exact workspace name.
     */
    @Transactional
    public WorkspaceDetail delete(AuthenticatedUser me, UUID id, String password, String confirmName,
            RequestContext ctx) {
        limiter.enforce("workspace-delete-user", me.userId().toString());
        AccessContext a = access.requireOwnerAnyStatus(id, WorkspacePermission.DELETE);
        Workspace w = a.workspace();
        if (w.getStatus() == WorkspaceStatus.DELETED) {
            throw WorkspaceErrors.conflict("WORKSPACE_ALREADY_DELETED", "This workspace is already scheduled for deletion.");
        }
        String hash = userRepo.findById(me.userId()).map(u -> u.getPasswordHash()).orElse(null);
        if (hash == null || !hasher.matches(password, hash)) {
            audit.recordIndependently(AuditEvent.inWorkspace("workspace.delete_denied", w.getId(), me.userId(),
                    ctx.ipHash()).on("WORKSPACE", w.getId()).with(Map.of("reason", "password")));
            throw WorkspaceErrors.field(HttpStatus.BAD_REQUEST, "INVALID_CURRENT_PASSWORD",
                    "Your password is incorrect.", "password", "INVALID_CURRENT_PASSWORD");
        }
        if (!w.getName().equals(confirmName == null ? null : confirmName.strip())) {
            throw WorkspaceErrors.field(HttpStatus.BAD_REQUEST, "CONFIRMATION_MISMATCH",
                    "Type the workspace name exactly to confirm.", "confirmName", "CONFIRMATION_MISMATCH");
        }
        w.markDeleted(clock.instant(), props.deletionRetention());
        workspaces.saveAndFlush(w);
        revocations.workspace(w.getId());
        audit.record(AuditEvent.inWorkspace("workspace.deleted", w.getId(), a.userId(), ctx.ipHash())
                .on("WORKSPACE", w.getId()).with(Map.of("purgeAfter", w.getPurgeAfter().toString())));
        return views.detail(w, a.role());
    }

    /** Remembers the workspace the user is in. Authorization is still per request, by id. */
    @Transactional
    public WorkspaceDetail switchTo(UUID id) {
        AccessContext a = access.require(id, WorkspacePermission.VIEW);
        users.setLastWorkspace(a.userId(), id);
        return views.detail(a.workspace(), a.role());
    }

    // ---------------------------------------------------------------- helpers

    private static boolean isSlugConflict(DataIntegrityViolationException e) {
        Throwable t = e.getMostSpecificCause();
        return t != null && t.getMessage() != null && t.getMessage().contains("workspaces_slug_uq");
    }

    private static com.syncspace.common.error.ApiException slugTaken() {
        return WorkspaceErrors.field(HttpStatus.CONFLICT, "SLUG_TAKEN", "That workspace address is already taken.",
                "slug", "SLUG_TAKEN");
    }

    private static com.syncspace.common.error.ApiException slugReserved() {
        return WorkspaceErrors.field(HttpStatus.BAD_REQUEST, "SLUG_RESERVED", "That workspace address isn't available.",
                "slug", "SLUG_RESERVED");
    }

    /** Audit before/after pair; nulls kept (a cleared field is a change to null). */
    private static Map<String, Object> fromTo(Object from, Object to) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("from", from);
        m.put("to", to);
        return m;
    }

    private static Map<String, Object> iconOf(String emoji, IconColor color) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("emoji", emoji);
        m.put("color", color == null ? null : color.name());
        return m;
    }

    private static String strip(String s) {
        return s == null ? "" : s.strip();
    }

    private static String blankToNull(String s) {
        return s == null || s.isBlank() ? null : s.strip();
    }
}
