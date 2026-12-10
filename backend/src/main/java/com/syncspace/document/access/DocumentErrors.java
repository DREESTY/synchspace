package com.syncspace.document.access;

import com.syncspace.common.error.ApiException;
import org.springframework.http.HttpStatus;

/**
 * Client-facing document errors. A document the caller can't read (missing, another workspace's,
 * someone else's private one, or in the trash without trash rights) is always the same 404, so
 * existence never leaks; 403 only when the caller can already read the document.
 */
public final class DocumentErrors {

    private DocumentErrors() {}

    public static ApiException notFound() {
        return new ApiException(HttpStatus.NOT_FOUND, "DOCUMENT_NOT_FOUND", "Document not found.");
    }

    public static ApiException parentNotFound() {
        return new ApiException(HttpStatus.NOT_FOUND, "PARENT_NOT_FOUND", "The parent page was not found.");
    }

    public static ApiException forbidden() {
        return new ApiException(HttpStatus.FORBIDDEN, "DOCUMENT_FORBIDDEN",
                "You don't have permission to do that to this document.");
    }

    public static ApiException versionConflict() {
        return new ApiException(HttpStatus.CONFLICT, "VERSION_CONFLICT",
                "This document was changed elsewhere. Reload and try again.");
    }

    public static ApiException inTrash() {
        return new ApiException(HttpStatus.CONFLICT, "DOCUMENT_IN_TRASH", "This document is in the trash.");
    }

    public static ApiException notInTrash() {
        return new ApiException(HttpStatus.CONFLICT, "DOCUMENT_NOT_IN_TRASH",
                "Only documents in the trash can be deleted permanently.");
    }

    public static ApiException idConflict() {
        return new ApiException(HttpStatus.CONFLICT, "DOCUMENT_ID_CONFLICT", "This document id is already in use.");
    }

    public static ApiException invalidId() {
        return new ApiException(HttpStatus.BAD_REQUEST, "INVALID_DOCUMENT_ID", "Document ids must be UUIDv7.");
    }

    public static ApiException cycle() {
        return new ApiException(HttpStatus.BAD_REQUEST, "DOCUMENT_CYCLE", "A page can't be moved inside itself.");
    }

    public static ApiException depthLimit() {
        return new ApiException(HttpStatus.BAD_REQUEST, "DOCUMENT_DEPTH_LIMIT",
                "Pages can be nested at most 10 levels deep.");
    }

    public static ApiException siblingNotFound() {
        return new ApiException(HttpStatus.BAD_REQUEST, "SIBLING_NOT_FOUND",
                "afterId and beforeId must be pages under the target parent, in that order.");
    }

    public static ApiException templateNotInTree() {
        return new ApiException(HttpStatus.BAD_REQUEST, "TEMPLATE_NOT_IN_TREE", "Templates can't be nested.");
    }

    public static ApiException invalidCursor() {
        return new ApiException(HttpStatus.BAD_REQUEST, "INVALID_CURSOR", "The page cursor is invalid.");
    }
}
