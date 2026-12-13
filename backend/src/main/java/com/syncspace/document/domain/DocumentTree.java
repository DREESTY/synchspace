package com.syncspace.document.domain;

import java.util.List;
import java.util.Optional;
import java.util.UUID;

/**
 * Tree rules that need more than one row: no cycles, at most {@link #MAX_DEPTH} levels. Pure; the
 * service loads the inputs with {@code DocumentRepository} under the workspace's advisory lock.
 */
public final class DocumentTree {

    /** A root document is at depth 1. */
    public static final int MAX_DEPTH = 10;

    public enum MoveRefusal { CYCLE, DEPTH_LIMIT }

    private DocumentTree() {}

    /**
     * Why moving {@code documentId} under {@code newParentId} is refused, if it is.
     *
     * @param ancestorsOfNewParent the new parent's ancestors, nearest first (empty for a root or a null parent)
     * @param subtreeHeight        levels below the moved document (0 for a leaf)
     */
    public static Optional<MoveRefusal> moveRefusal(UUID documentId, UUID newParentId,
            List<UUID> ancestorsOfNewParent, int subtreeHeight) {
        if (newParentId == null) return subtreeHeight + 1 > MAX_DEPTH ? Optional.of(MoveRefusal.DEPTH_LIMIT) : Optional.empty();
        if (documentId.equals(newParentId) || ancestorsOfNewParent.contains(documentId)) {
            return Optional.of(MoveRefusal.CYCLE);
        }
        int newDepth = ancestorsOfNewParent.size() + 2; // parent's depth + 1
        return newDepth + subtreeHeight > MAX_DEPTH ? Optional.of(MoveRefusal.DEPTH_LIMIT) : Optional.empty();
    }
}
