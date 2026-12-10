package com.syncspace.workspace.domain;

/** Workspace roles, highest first. Exactly one OWNER per workspace (enforced by the database). */
public enum WorkspaceRole {
    OWNER,
    ADMIN,
    EDITOR,
    VIEWER;

    /** Roles an invitation may carry; OWNER is only ever reached by ownership transfer. */
    public boolean isInvitable() {
        return this != OWNER;
    }
}
