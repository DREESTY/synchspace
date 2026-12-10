package com.syncspace.workspace.service;

import com.syncspace.activity.AuditService;
import com.syncspace.activity.AuditService.AuditEvent;
import com.syncspace.auth.service.Emails;
import com.syncspace.auth.service.RequestContext;
import com.syncspace.common.error.ApiException;
import com.syncspace.common.outbox.OutboxService;
import com.syncspace.common.security.AuthenticatedUser;
import com.syncspace.common.security.RateLimiter;
import com.syncspace.common.security.SecretBox;
import com.syncspace.common.security.SecureTokens;
import com.syncspace.user.service.UserDirectory;
import com.syncspace.user.service.UserDirectory.Person;
import com.syncspace.workspace.access.WorkspaceAccess;
import com.syncspace.workspace.access.WorkspaceAccess.AccessContext;
import com.syncspace.workspace.access.WorkspaceErrors;
import com.syncspace.workspace.access.WorkspacePermission;
import com.syncspace.workspace.access.WorkspacePolicy;
import com.syncspace.workspace.api.InvitationDtos.AcceptedInvitation;
import com.syncspace.workspace.api.InvitationDtos.CreateInvitationRequest;
import com.syncspace.workspace.api.InvitationDtos.InvitationPage;
import com.syncspace.workspace.api.InvitationDtos.InvitationPreview;
import com.syncspace.workspace.api.InvitationDtos.InvitationView;
import com.syncspace.workspace.api.InvitationDtos.MyInvitation;
import com.syncspace.workspace.api.InvitationDtos.MyInvitationList;
import com.syncspace.workspace.api.InvitationDtos.PersonRef;
import com.syncspace.workspace.api.InvitationDtos.WorkspaceBadge;
import com.syncspace.workspace.domain.InvitationStatus;
import com.syncspace.workspace.domain.Workspace;
import com.syncspace.workspace.domain.WorkspaceInvitation;
import com.syncspace.workspace.domain.WorkspaceMembership;
import com.syncspace.workspace.domain.WorkspacePreferences;
import com.syncspace.workspace.domain.WorkspaceRole;
import com.syncspace.workspace.domain.WorkspaceStatus;
import com.syncspace.workspace.repository.WorkspaceInvitationRepository;
import com.syncspace.workspace.repository.WorkspaceMembershipRepository;
import com.syncspace.workspace.repository.WorkspaceRepository;
import java.nio.charset.StandardCharsets;
import java.sql.Timestamp;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import java.util.function.Supplier;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * Invitation lifecycle: create, list, resend (rotates the token), revoke, and — for the recipient —
 * preview, accept and reject, either with the emailed token or from the in-app list.
 *
 * <p>Rules that keep this safe:
 * <ul>
 *   <li>Only the SHA-256 of a token is stored; the raw token exists only sealed (AES-GCM) in the
 *       outbox until the email is sent, and in the link's URL fragment.</li>
 *   <li>Accepting requires being signed in with a <em>verified</em> email equal to the invited
 *       address, so a forwarded or leaked link can't be used by someone else.</li>
 *   <li>Creating an invitation answers the same whether or not the address has a SyncSpace
 *       account, so it can't be used to discover accounts.</li>
 *   <li>Lock order is always workspace row, then invitation row (as in {@link WorkspaceAccess}), so
 *       concurrent accept/revoke/resend serialise without deadlocks; an invitation is used once.</li>
 * </ul>
 */
@Service
public class InvitationService {

    public static final String EMAIL_EVENT = "workspace.invitation";
    public static final int DEFAULT_LIMIT = 25;
    public static final int MAX_LIMIT = 100;

    private final WorkspaceAccess access;
    private final WorkspaceRepository workspaces;
    private final WorkspaceMembershipRepository memberships;
    private final WorkspaceInvitationRepository invitations;
    private final WorkspaceViews views;
    private final WorkspaceProperties props;
    private final UserDirectory users;
    private final AuditService audit;
    private final OutboxService outbox;
    private final SecretBox box;
    private final RateLimiter limiter;
    private final JdbcTemplate jdbc;
    private final Clock clock;

    public InvitationService(WorkspaceAccess access, WorkspaceRepository workspaces,
            WorkspaceMembershipRepository memberships, WorkspaceInvitationRepository invitations,
            WorkspaceViews views, WorkspaceProperties props, UserDirectory users, AuditService audit,
            OutboxService outbox, SecretBox box, RateLimiter limiter, JdbcTemplate jdbc, Clock clock) {
        this.access = access;
        this.workspaces = workspaces;
        this.memberships = memberships;
        this.invitations = invitations;
        this.views = views;
        this.props = props;
        this.users = users;
        this.audit = audit;
        this.outbox = outbox;
        this.box = box;
        this.limiter = limiter;
        this.jdbc = jdbc;
        this.clock = clock;
    }

    // ------------------------------------------------------------ workspace side

    @Transactional
    public InvitationView create(UUID workspaceId, CreateInvitationRequest req, RequestContext ctx) {
        AccessContext a = access.requireLocked(workspaceId, WorkspacePermission.MANAGE_INVITATIONS);
        WorkspacePreferences prefs = a.workspace().getPreferences();
        WorkspaceRole role = req.role() != null ? req.role() : prefs.defaultInviteRole();
        requireCanInvite(a, role, prefs);
        limiter.enforce("workspace-invite-user", a.userId().toString());
        limiter.enforce("workspace-invite-workspace", workspaceId.toString());

        String email = Emails.normalize(req.email());
        if (!prefs.allowsEmail(email)) {
            throw new ApiException(HttpStatus.BAD_REQUEST, "EMAIL_DOMAIN_NOT_ALLOWED",
                    "This workspace only accepts invitations to: " + String.join(", ", prefs.allowedEmailDomains()) + ".",
                    Map.of("allowedDomains", prefs.allowedEmailDomains()));
        }
        Boolean member = jdbc.queryForObject("""
                select exists (select 1 from workspace_memberships m join users u on u.id = m.user_id
                                where m.workspace_id = ? and u.email = ?)""", Boolean.class, workspaceId, email);
        if (Boolean.TRUE.equals(member)) {
            throw WorkspaceErrors.conflict("ALREADY_MEMBER", "That person is already a member of this workspace.");
        }
        Instant now = clock.instant();
        Optional<WorkspaceInvitation> pending = invitations.lockPending(workspaceId, email);
        if (pending.isPresent()) {
            WorkspaceInvitation p = pending.get();
            if (p.isUsable(now)) {
                throw new ApiException(HttpStatus.CONFLICT, "INVITATION_PENDING",
                        "That address already has a pending invitation. Resend it instead.",
                        Map.of("invitationId", p.getId()));
            }
            p.expire(now); // past expiry but not yet swept: retire it so a new one can be issued
            invitations.saveAndFlush(p);
        }
        long pendingCount = jdbc.queryForObject(
                "select count(*) from workspace_invitations where workspace_id = ? and status = 'PENDING' and expires_at > ?",
                Long.class, workspaceId, Timestamp.from(now));
        if (pendingCount >= props.invitations().maxPendingPerWorkspace()) {
            throw WorkspaceErrors.conflict("INVITATION_LIMIT_REACHED", "This workspace has "
                    + props.invitations().maxPendingPerWorkspace() + " pending invitations. Revoke some before sending more.");
        }

        String raw = SecureTokens.newToken();
        WorkspaceInvitation inv = WorkspaceInvitation.issue(workspaceId, email, role, SecureTokens.sha256(raw),
                a.userId(), now, now.plus(Duration.ofDays(prefs.invitationExpiryDays())));
        invitations.saveAndFlush(inv);
        sendEmail(inv, a.workspace(), a.userId(), raw);
        audit.record(AuditEvent.inWorkspace("invitation.created", workspaceId, a.userId(), ctx.ipHash())
                .on("INVITATION", inv.getId()).with(Map.of("role", role.name())));
        return view(inv, a, now, Map.of());
    }

    @Transactional(readOnly = true)
    public InvitationPage list(UUID workspaceId, InvitationStatus status, String cursor, Integer limit) {
        AccessContext a = access.require(workspaceId, WorkspacePermission.MANAGE_INVITATIONS);
        int n = limit == null ? DEFAULT_LIMIT : Math.max(1, Math.min(MAX_LIMIT, limit));
        Instant now = clock.instant();
        StringBuilder sql = new StringBuilder("select id from workspace_invitations where workspace_id = ?");
        List<Object> args = new ArrayList<>(List.of(workspaceId));
        if (status != null) {
            switch (status) {
                case PENDING -> sql.append(" and status = 'PENDING' and expires_at > ?");
                case EXPIRED -> sql.append(" and (status = 'EXPIRED' or (status = 'PENDING' and expires_at <= ?))");
                default -> sql.append(" and status = '").append(status.name()).append("'");
            }
            if (status == InvitationStatus.PENDING || status == InvitationStatus.EXPIRED) args.add(Timestamp.from(now));
        }
        Cursor c = Cursor.decode(cursor);
        if (c != null) {
            sql.append(" and (created_at, id) < (?, ?)");
            args.add(Timestamp.from(c.createdAt()));
            args.add(c.id());
        }
        sql.append(" order by created_at desc, id desc limit ?");
        args.add(n + 1);
        List<UUID> ids = jdbc.queryForList(sql.toString(), UUID.class, args.toArray());
        boolean more = ids.size() > n;
        if (more) ids = ids.subList(0, n);
        Map<UUID, WorkspaceInvitation> byId = new HashMap<>();
        invitations.findAllById(ids).forEach(i -> byId.put(i.getId(), i));
        List<WorkspaceInvitation> page = ids.stream().map(byId::get).toList();
        Set<UUID> inviters = new HashSet<>();
        page.forEach(i -> inviters.add(i.getInvitedBy()));
        Map<UUID, Person> people = users.findAll(inviters);
        List<InvitationView> items = page.stream().map(i -> view(i, a, now, people)).toList();
        String next = more ? new Cursor(page.get(page.size() - 1).getCreatedAt(), page.get(page.size() - 1).getId()).encode() : null;
        return new InvitationPage(items, next);
    }

    /** Emails a fresh link; the previous link stops working and the expiry restarts. */
    @Transactional
    public InvitationView resend(UUID workspaceId, UUID invitationId, RequestContext ctx) {
        AccessContext a = access.requireLocked(workspaceId, WorkspacePermission.MANAGE_INVITATIONS);
        WorkspaceInvitation inv = manageable(a, invitationId);
        Instant now = clock.instant();
        requirePending(inv, now);
        Instant allowedAt = inv.getLastSentAt().plus(props.invitations().resendCooldown());
        if (now.isBefore(allowedAt)) {
            long wait = Math.max(1, Duration.between(now, allowedAt).toSeconds());
            throw new ApiException(HttpStatus.TOO_MANY_REQUESTS, "RESEND_TOO_SOON",
                    "This invitation was just sent. Try again in " + wait + " seconds.", Map.of("retryAfterSeconds", wait));
        }
        if (inv.getSendCount() >= props.invitations().maxSends()) {
            throw WorkspaceErrors.conflict("RESEND_LIMIT_REACHED",
                    "This invitation has been sent " + inv.getSendCount() + " times. Revoke it and invite again if needed.");
        }
        limiter.enforce("workspace-invite-user", a.userId().toString());
        String raw = SecureTokens.newToken();
        inv.resend(SecureTokens.sha256(raw), now,
                now.plus(Duration.ofDays(a.workspace().getPreferences().invitationExpiryDays())));
        invitations.saveAndFlush(inv);
        sendEmail(inv, a.workspace(), a.userId(), raw);
        audit.record(AuditEvent.inWorkspace("invitation.resent", workspaceId, a.userId(), ctx.ipHash())
                .on("INVITATION", inv.getId()).with(Map.of("sendCount", inv.getSendCount())));
        return view(inv, a, now, Map.of());
    }

    @Transactional
    public void revoke(UUID workspaceId, UUID invitationId, RequestContext ctx) {
        AccessContext a = access.requireLocked(workspaceId, WorkspacePermission.MANAGE_INVITATIONS);
        WorkspaceInvitation inv = manageable(a, invitationId);
        Instant now = clock.instant();
        requirePending(inv, now);
        inv.revoke(a.userId(), now);
        invitations.saveAndFlush(inv);
        audit.record(AuditEvent.inWorkspace("invitation.revoked", workspaceId, a.userId(), ctx.ipHash())
                .on("INVITATION", inv.getId()).with(Map.of("role", inv.getRole().name())));
    }

    // ------------------------------------------------------------ recipient side

    /** Anonymous: what a link is for. Unknown tokens get one uniform 404. */
    @Transactional(readOnly = true)
    public InvitationPreview preview(String token, RequestContext ctx) {
        limiter.enforce("invitation-token-ip", String.valueOf(ctx.ipHash()));
        WorkspaceInvitation inv = invitations.findByTokenHash(SecureTokens.sha256(token)).orElseThrow(InvitationService::notFound);
        Workspace w = workspaces.findById(inv.getWorkspaceId()).orElseThrow(InvitationService::notFound);
        Instant now = clock.instant();
        InvitationStatus status = inv.effectiveStatus(now);
        if (w.getStatus() != WorkspaceStatus.ACTIVE || w.getPurgedAt() != null) {
            // Don't describe archived/deleted workspaces to whoever holds an old link.
            return new InvitationPreview(null, null, inv.getRole(), maskEmail(inv.getEmail()),
                    status == InvitationStatus.PENDING ? InvitationStatus.REVOKED : status, inv.getExpiresAt());
        }
        String inviter = users.find(inv.getInvitedBy()).map(Person::fullName).orElse("A teammate");
        return new InvitationPreview(badge(w), inviter, inv.getRole(), maskEmail(inv.getEmail()), status, inv.getExpiresAt());
    }

    @Transactional
    public AcceptedInvitation acceptByToken(AuthenticatedUser me, String token, RequestContext ctx) {
        limiter.enforce("invitation-token-ip", String.valueOf(ctx.ipHash()));
        limiter.enforce("invitation-respond-user", me.userId().toString());
        byte[] hash = SecureTokens.sha256(token);
        UUID workspaceId = peekWorkspace("token_hash = ?", hash);
        return accept(me, workspaceId, () -> invitations.lockByTokenHash(hash), ctx);
    }

    @Transactional
    public void rejectByToken(AuthenticatedUser me, String token, RequestContext ctx) {
        limiter.enforce("invitation-token-ip", String.valueOf(ctx.ipHash()));
        limiter.enforce("invitation-respond-user", me.userId().toString());
        byte[] hash = SecureTokens.sha256(token);
        UUID workspaceId = peekWorkspace("token_hash = ?", hash);
        reject(me, workspaceId, () -> invitations.lockByTokenHash(hash), ctx);
    }

    /** Pending invitations to the caller's verified email address, in active workspaces. */
    @Transactional(readOnly = true)
    public MyInvitationList mine(AuthenticatedUser me) {
        Person p = users.find(me.userId()).orElseThrow();
        if (!p.emailVerified()) return new MyInvitationList(List.of());
        Instant now = clock.instant();
        List<WorkspaceInvitation> list = invitations.findUsableForEmail(Emails.normalize(p.email()), now);
        Map<UUID, Person> inviters = users.findAll(list.stream().map(WorkspaceInvitation::getInvitedBy).toList());
        List<MyInvitation> items = new ArrayList<>();
        for (WorkspaceInvitation i : list) {
            Workspace w = workspaces.findById(i.getWorkspaceId()).orElse(null);
            if (w == null || w.getStatus() != WorkspaceStatus.ACTIVE || w.getPurgedAt() != null) continue;
            Person inviter = inviters.get(i.getInvitedBy());
            items.add(new MyInvitation(i.getId(), w.getId(), badge(w), inviter == null ? "A teammate" : inviter.fullName(),
                    i.getRole(), i.getCreatedAt(), i.getExpiresAt()));
        }
        return new MyInvitationList(items);
    }

    @Transactional
    public AcceptedInvitation acceptById(AuthenticatedUser me, UUID invitationId, RequestContext ctx) {
        limiter.enforce("invitation-respond-user", me.userId().toString());
        UUID workspaceId = peekMine(me, invitationId);
        return accept(me, workspaceId, () -> invitations.lockInWorkspace(invitationId, workspaceId), ctx);
    }

    @Transactional
    public void rejectById(AuthenticatedUser me, UUID invitationId, RequestContext ctx) {
        limiter.enforce("invitation-respond-user", me.userId().toString());
        UUID workspaceId = peekMine(me, invitationId);
        reject(me, workspaceId, () -> invitations.lockInWorkspace(invitationId, workspaceId), ctx);
    }

    private AcceptedInvitation accept(AuthenticatedUser me, UUID workspaceId,
            Supplier<Optional<WorkspaceInvitation>> lockInvitation, RequestContext ctx) {
        Instant now = clock.instant();
        Workspace w = workspaces.lockById(workspaceId).orElseThrow(InvitationService::notFound);
        WorkspaceInvitation inv = lockInvitation.get().orElseThrow(InvitationService::notFound);
        requireRespondable(me, inv, w, now);

        Optional<WorkspaceMembership> existing = memberships.find(workspaceId, me.userId());
        if (existing.isEmpty()) {
            long joined = jdbc.queryForObject("select count(*) from workspace_memberships where user_id = ?", Long.class,
                    me.userId());
            if (joined >= props.maxMembershipsPerUser()) {
                throw WorkspaceErrors.conflict("MEMBERSHIP_LIMIT_REACHED",
                        "You're in the maximum number of workspaces (" + props.maxMembershipsPerUser()
                                + "). Leave one to join another.");
            }
            memberships.saveAndFlush(WorkspaceMembership.join(workspaceId, me.userId(), inv.getRole(), inv.getInvitedBy(), now));
        }
        inv.accept(me.userId(), now);
        invitations.saveAndFlush(inv);
        users.setLastWorkspace(me.userId(), workspaceId);
        WorkspaceRole role = existing.map(WorkspaceMembership::getRole).orElse(inv.getRole());
        audit.record(AuditEvent.inWorkspace("invitation.accepted", workspaceId, me.userId(), ctx.ipHash())
                .on("INVITATION", inv.getId()).with(Map.of("role", role.name(), "alreadyMember", existing.isPresent())));
        if (existing.isEmpty()) {
            audit.record(AuditEvent.inWorkspace("member.joined", workspaceId, me.userId(), ctx.ipHash())
                    .on("USER", me.userId()).with(Map.of("role", role.name(), "invitedBy", inv.getInvitedBy().toString())));
        }
        return new AcceptedInvitation(workspaceId, w.getSlug(), role, existing.isPresent());
    }

    private void reject(AuthenticatedUser me, UUID workspaceId, Supplier<Optional<WorkspaceInvitation>> lockInvitation,
            RequestContext ctx) {
        Instant now = clock.instant();
        Workspace w = workspaces.lockById(workspaceId).orElseThrow(InvitationService::notFound);
        WorkspaceInvitation inv = lockInvitation.get().orElseThrow(InvitationService::notFound);
        requireRespondable(me, inv, w, now);
        inv.reject(me.userId(), now);
        invitations.saveAndFlush(inv);
        audit.record(AuditEvent.inWorkspace("invitation.rejected", workspaceId, me.userId(), ctx.ipHash())
                .on("INVITATION", inv.getId()));
    }

    private void requireRespondable(AuthenticatedUser me, WorkspaceInvitation inv, Workspace w, Instant now) {
        InvitationStatus s = inv.effectiveStatus(now);
        if (s != InvitationStatus.PENDING) throw unusable(s);
        if (w.getStatus() != WorkspaceStatus.ACTIVE || w.getPurgedAt() != null) throw unusable(InvitationStatus.REVOKED);
        Person p = users.find(me.userId()).orElseThrow(InvitationService::notFound);
        if (!p.emailVerified()) {
            throw new ApiException(HttpStatus.FORBIDDEN, "EMAIL_NOT_VERIFIED",
                    "Verify your email address before accepting invitations.");
        }
        if (!Emails.normalize(p.email()).equals(Emails.normalize(inv.getEmail()))) {
            throw new ApiException(HttpStatus.FORBIDDEN, "INVITATION_EMAIL_MISMATCH",
                    "This invitation was sent to a different email address. Sign in with that address to accept it.",
                    Map.of("emailHint", maskEmail(inv.getEmail())));
        }
    }

    // ------------------------------------------------------------ helpers

    private void requireCanInvite(AccessContext a, WorkspaceRole role, WorkspacePreferences prefs) {
        if (role == WorkspaceRole.OWNER) {
            throw WorkspaceErrors.field(HttpStatus.BAD_REQUEST, "VALIDATION_FAILED", "Request validation failed.",
                    "role", "must be ADMIN, EDITOR or VIEWER");
        }
        if (!WorkspacePolicy.canInvite(a.role(), role, prefs)) {
            throw WorkspaceErrors.forbidden("INVITE_ROLE_FORBIDDEN", a.role() == WorkspaceRole.ADMIN && !prefs.adminsCanInvite()
                    ? "The owner has turned off invitations by admins."
                    : "You can't invite people as " + role.name().toLowerCase() + ".");
        }
    }

    private WorkspaceInvitation manageable(AccessContext a, UUID invitationId) {
        WorkspaceInvitation inv = invitations.lockInWorkspace(invitationId, a.workspaceId())
                .orElseThrow(InvitationService::notFound);
        if (!WorkspacePolicy.canManageInvitation(a.role(), inv.getRole(), a.workspace().getPreferences())) {
            throw WorkspaceErrors.forbidden("INVITE_ROLE_FORBIDDEN", "You can't manage this invitation.");
        }
        return inv;
    }

    private static void requirePending(WorkspaceInvitation inv, Instant now) {
        InvitationStatus s = inv.effectiveStatus(now);
        if (s != InvitationStatus.PENDING) {
            throw new ApiException(HttpStatus.CONFLICT, "INVITATION_NOT_PENDING",
                    "This invitation is " + s.name().toLowerCase() + ".", Map.of("status", s.name()));
        }
    }

    private UUID peekWorkspace(String where, Object arg) {
        return jdbc.queryForList("select workspace_id from workspace_invitations where " + where, UUID.class, arg)
                .stream().findFirst().orElseThrow(InvitationService::notFound);
    }

    /** The invitation's workspace, only if it is addressed to the caller's email. */
    private UUID peekMine(AuthenticatedUser me, UUID invitationId) {
        String email = users.find(me.userId()).map(Person::email).map(Emails::normalize).orElseThrow(InvitationService::notFound);
        return jdbc.queryForList("select workspace_id from workspace_invitations where id = ? and email = ?", UUID.class,
                invitationId, email).stream().findFirst().orElseThrow(InvitationService::notFound);
    }

    private void sendEmail(WorkspaceInvitation inv, Workspace w, UUID inviterId, String rawToken) {
        Map<String, Object> payload = new HashMap<>();
        payload.put("to", inv.getEmail());
        payload.put("workspaceName", w.getName());
        payload.put("inviterName", users.find(inviterId).map(Person::fullName).orElse("A teammate"));
        payload.put("role", inv.getRole().name());
        payload.put("expiresAt", inv.getExpiresAt().toString());
        payload.put("secret", box.seal(rawToken));
        outbox.enqueue("WORKSPACE_INVITATION", inv.getId(), EMAIL_EVENT, payload);
    }

    private InvitationView view(WorkspaceInvitation i, AccessContext a, Instant now, Map<UUID, Person> people) {
        Person inviter = people.containsKey(i.getInvitedBy()) ? people.get(i.getInvitedBy())
                : users.find(i.getInvitedBy()).orElse(null);
        InvitationStatus s = i.effectiveStatus(now);
        boolean canManage = s == InvitationStatus.PENDING
                && WorkspacePolicy.canManageInvitation(a.role(), i.getRole(), a.workspace().getPreferences());
        return new InvitationView(i.getId(), i.getEmail(), i.getRole(), s,
                new PersonRef(i.getInvitedBy(), inviter == null ? null : inviter.fullName()), i.getCreatedAt(),
                i.getExpiresAt(), i.getLastSentAt(), i.getSendCount(), i.getRespondedAt(), canManage);
    }

    private WorkspaceBadge badge(Workspace w) {
        return new WorkspaceBadge(w.getName(), w.getIconEmoji(), w.getIconColor(), views.avatarUrl(w));
    }

    /** {@code jane@example.com} → {@code j•••@example.com}. */
    static String maskEmail(String email) {
        int at = email.lastIndexOf('@');
        if (at <= 0) return "•••";
        return email.charAt(0) + "•••" + email.substring(at);
    }

    static ApiException notFound() {
        return new ApiException(HttpStatus.NOT_FOUND, "INVITATION_NOT_FOUND",
                "This invitation link isn't valid. Ask for a new invitation.");
    }

    private static ApiException unusable(InvitationStatus s) {
        return switch (s) {
            case EXPIRED -> new ApiException(HttpStatus.GONE, "INVITATION_EXPIRED",
                    "This invitation has expired. Ask for a new one.");
            case ACCEPTED, REJECTED -> new ApiException(HttpStatus.GONE, "INVITATION_ALREADY_USED",
                    "This invitation has already been used.");
            default -> new ApiException(HttpStatus.GONE, "INVITATION_REVOKED", "This invitation is no longer valid.");
        };
    }

    /** Keyset cursor over (created_at desc, id desc). */
    record Cursor(Instant createdAt, UUID id) {
        String encode() {
            return Base64.getUrlEncoder().withoutPadding()
                    .encodeToString((createdAt + "|" + id).getBytes(StandardCharsets.UTF_8));
        }

        static Cursor decode(String s) {
            if (s == null || s.isBlank()) return null;
            try {
                String[] p = new String(Base64.getUrlDecoder().decode(s), StandardCharsets.UTF_8).split("\\|", 2);
                return new Cursor(Instant.parse(p[0]), UUID.fromString(p[1]));
            } catch (RuntimeException e) {
                throw new ApiException(HttpStatus.BAD_REQUEST, "INVALID_CURSOR", "The page cursor is invalid.");
            }
        }
    }
}
