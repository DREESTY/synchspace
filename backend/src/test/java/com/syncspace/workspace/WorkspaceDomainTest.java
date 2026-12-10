package com.syncspace.workspace;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.syncspace.workspace.domain.IconColor;
import com.syncspace.workspace.domain.InvitationStatus;
import com.syncspace.workspace.domain.Workspace;
import com.syncspace.workspace.domain.WorkspaceInvitation;
import com.syncspace.workspace.domain.WorkspacePreferences;
import com.syncspace.workspace.domain.WorkspaceRole;
import com.syncspace.workspace.domain.WorkspaceStatus;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import org.junit.jupiter.api.Test;

class WorkspaceDomainTest {

    private static final Instant T0 = Instant.parse("2026-12-10T10:00:00Z");

    private Workspace ws() {
        return Workspace.create("Acme", "acme", "", null, IconColor.INDIGO, UUID.randomUUID(), T0);
    }

    @Test
    void lifecycleTransitions() {
        Workspace w = ws();
        assertThat(w.getStatus()).isEqualTo(WorkspaceStatus.ACTIVE);
        assertThatThrownBy(() -> w.unarchive(T0)).isInstanceOf(IllegalStateException.class);
        w.archive(T0);
        assertThat(w.getStatus()).isEqualTo(WorkspaceStatus.ARCHIVED);
        assertThatThrownBy(() -> w.archive(T0)).isInstanceOf(IllegalStateException.class);
        w.unarchive(T0);
        w.markDeleted(T0, Duration.ofDays(30));
        assertThat(w.getPurgeAfter()).isEqualTo(T0.plus(Duration.ofDays(30)));
        assertThatThrownBy(() -> w.markDeleted(T0, Duration.ofDays(30))).isInstanceOf(IllegalStateException.class);
        w.restoreDeleted(T0);
        assertThat(w.getStatus()).isEqualTo(WorkspaceStatus.ACTIVE);
        assertThat(w.getDeletedAt()).isNull();
    }

    @Test
    void purgeLeavesATombstoneAndFreesTheSlug() {
        Workspace w = ws();
        assertThatThrownBy(() -> w.purge(T0)).as("only deleted workspaces").isInstanceOf(IllegalStateException.class);
        w.markDeleted(T0, Duration.ofDays(30));
        w.purge(T0.plus(Duration.ofDays(31)));
        assertThat(w.getSlug()).isNull();
        assertThat(w.getPurgedAt()).isNotNull();
        assertThat(w.getName()).isEqualTo("Deleted workspace");
        assertThatThrownBy(() -> w.restoreDeleted(T0)).isInstanceOf(IllegalStateException.class);
    }

    @Test
    void invitationIsSingleUseAndExpires() {
        WorkspaceInvitation i = WorkspaceInvitation.issue(UUID.randomUUID(), "b@example.com", WorkspaceRole.EDITOR,
                new byte[32], UUID.randomUUID(), T0, T0.plus(Duration.ofDays(7)));
        assertThat(i.effectiveStatus(T0)).isEqualTo(InvitationStatus.PENDING);
        assertThat(i.effectiveStatus(T0.plus(Duration.ofDays(7)))).as("expiry is exclusive").isEqualTo(InvitationStatus.EXPIRED);
        i.accept(UUID.randomUUID(), T0);
        assertThatThrownBy(() -> i.accept(UUID.randomUUID(), T0)).isInstanceOf(IllegalStateException.class);
        assertThatThrownBy(() -> i.revoke(UUID.randomUUID(), T0)).isInstanceOf(IllegalStateException.class);
        assertThatThrownBy(() -> i.resend(new byte[32], T0, T0)).isInstanceOf(IllegalStateException.class);
    }

    @Test
    void expiredInvitationCannotBeUsed() {
        WorkspaceInvitation i = WorkspaceInvitation.issue(UUID.randomUUID(), "b@example.com", WorkspaceRole.VIEWER,
                new byte[32], UUID.randomUUID(), T0, T0.plusSeconds(60));
        Instant later = T0.plusSeconds(61);
        assertThatThrownBy(() -> i.accept(UUID.randomUUID(), later)).isInstanceOf(IllegalStateException.class);
        assertThatThrownBy(() -> i.resend(new byte[32], later, later.plusSeconds(60))).isInstanceOf(IllegalStateException.class);
        i.expire(later);
        assertThat(i.getStatus()).isEqualTo(InvitationStatus.EXPIRED);
    }

    @Test
    void resendRotatesTokenAndExtendsExpiry() {
        byte[] first = new byte[32];
        byte[] second = new byte[32];
        second[0] = 1;
        WorkspaceInvitation i = WorkspaceInvitation.issue(UUID.randomUUID(), "b@example.com", WorkspaceRole.VIEWER,
                first, UUID.randomUUID(), T0, T0.plusSeconds(60));
        i.resend(second, T0.plusSeconds(30), T0.plusSeconds(3600));
        assertThat(i.getTokenHash()).isEqualTo(second);
        assertThat(i.getSendCount()).isEqualTo(2);
        assertThat(i.getExpiresAt()).isEqualTo(T0.plusSeconds(3600));
    }

    @Test
    void ownerRoleCannotBeInvited() {
        assertThatThrownBy(() -> WorkspaceInvitation.issue(UUID.randomUUID(), "b@example.com", WorkspaceRole.OWNER,
                new byte[32], UUID.randomUUID(), T0, T0.plusSeconds(60))).isInstanceOf(IllegalArgumentException.class);
    }

    @Test
    void preferencesAreNormalised() {
        WorkspacePreferences p = new WorkspacePreferences(true, null, 0, WorkspaceRole.OWNER);
        assertThat(p.invitationExpiryDays()).isEqualTo(7);
        assertThat(p.defaultInviteRole()).isEqualTo(WorkspaceRole.EDITOR);
        assertThat(p.allowedEmailDomains()).isEmpty();
        WorkspacePreferences restricted = new WorkspacePreferences(true, List.of("acme.com"), 7, WorkspaceRole.EDITOR);
        assertThat(restricted.allowsEmail("a@ACME.com")).isTrue();
        assertThat(restricted.allowsEmail("a@evil.com")).isFalse();
        assertThat(restricted.allowsEmail("a@acme.com.evil.com")).isFalse();
    }
}
