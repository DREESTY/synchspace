package com.syncspace.document.domain;

import java.util.EnumSet;
import java.util.Set;

/**
 * Effective access to a document, lowest first: each level includes the ones below it.
 * NONE is surfaced to callers as 404, never 403, so existence doesn't leak.
 * Explicit grants carry only VIEW, COMMENT or EDIT; MANAGE (share, change visibility, trash)
 * comes from ownership or workspace administration, never from a grant.
 */
public enum DocumentAccess {
    NONE,
    VIEW,
    COMMENT,
    EDIT,
    MANAGE;

    /** The levels an explicit grant may carry. */
    public static final Set<DocumentAccess> GRANTABLE = EnumSet.of(VIEW, COMMENT, EDIT);

    public boolean atLeast(DocumentAccess other) {
        return compareTo(other) >= 0;
    }

    public boolean canRead() { return atLeast(VIEW); }
    public boolean canComment() { return atLeast(COMMENT); }
    public boolean canEdit() { return atLeast(EDIT); }
    public boolean canManage() { return this == MANAGE; }

    public static DocumentAccess max(DocumentAccess a, DocumentAccess b) {
        return a.compareTo(b) >= 0 ? a : b;
    }

    public static DocumentAccess min(DocumentAccess a, DocumentAccess b) {
        return a.compareTo(b) <= 0 ? a : b;
    }
}
