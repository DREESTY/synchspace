package com.syncspace.workspace.domain;

import java.util.List;

/**
 * Workspace-level settings stored in {@code workspaces.preferences} (jsonb).
 *
 * @param adminsCanInvite      when false only the owner may invite
 * @param allowedEmailDomains  if non-empty, invitations are limited to these domains (lower case)
 * @param invitationExpiryDays 1–30
 * @param defaultInviteRole    pre-selected role in the invite dialog (never OWNER)
 */
public record WorkspacePreferences(
        boolean adminsCanInvite,
        List<String> allowedEmailDomains,
        int invitationExpiryDays,
        WorkspaceRole defaultInviteRole) {

    public static final int MIN_EXPIRY_DAYS = 1;
    public static final int MAX_EXPIRY_DAYS = 30;

    public WorkspacePreferences {
        allowedEmailDomains = allowedEmailDomains == null ? List.of() : List.copyOf(allowedEmailDomains);
        if (invitationExpiryDays < MIN_EXPIRY_DAYS || invitationExpiryDays > MAX_EXPIRY_DAYS) {
            invitationExpiryDays = 7;
        }
        if (defaultInviteRole == null || defaultInviteRole == WorkspaceRole.OWNER) {
            defaultInviteRole = WorkspaceRole.EDITOR;
        }
    }

    public static WorkspacePreferences defaults() {
        return new WorkspacePreferences(true, List.of(), 7, WorkspaceRole.EDITOR);
    }

    public boolean allowsEmail(String email) {
        if (allowedEmailDomains.isEmpty()) return true;
        int at = email.lastIndexOf('@');
        return at > 0 && allowedEmailDomains.contains(email.substring(at + 1).toLowerCase(java.util.Locale.ROOT));
    }
}
