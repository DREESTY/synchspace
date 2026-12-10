package com.syncspace.document.domain;

/**
 * Who sees a document by default. PRIVATE: its owner and explicit grantees only (workspace
 * OWNER/ADMIN included: they may transfer or delete it, never read it). WORKSPACE: every member,
 * at the level their workspace role allows.
 */
public enum DocumentVisibility {
    PRIVATE,
    WORKSPACE
}
