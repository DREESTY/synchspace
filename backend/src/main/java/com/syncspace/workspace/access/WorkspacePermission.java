package com.syncspace.workspace.access;

/** Coarse workspace permissions. Which role holds which is defined only in {@link WorkspacePolicy}. */
public enum WorkspacePermission {
    /** Read the workspace, its member list and member-visible activity. */
    VIEW,
    /** Name, description, slug, icon, avatar and workspace preferences. */
    UPDATE_SETTINGS,
    /** Create, resend and revoke invitations (subject to role-level rules). */
    MANAGE_INVITATIONS,
    /** Change roles and remove members (subject to role-level rules). */
    MANAGE_MEMBERS,
    VIEW_AUDIT_LOG,
    ARCHIVE_AND_RESTORE,
    DELETE,
    TRANSFER_OWNERSHIP,
    LEAVE
}
