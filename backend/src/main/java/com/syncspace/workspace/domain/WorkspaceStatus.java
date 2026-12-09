package com.syncspace.workspace.domain;

/** ACTIVE → ARCHIVED ⇄ ACTIVE; ACTIVE/ARCHIVED → DELETED (restorable until purge_after) → purged tombstone. */
public enum WorkspaceStatus {
    ACTIVE,
    ARCHIVED,
    DELETED
}
