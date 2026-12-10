package com.syncspace.workspace.access;

import com.syncspace.common.error.ApiException;
import java.util.List;
import java.util.Map;
import org.springframework.http.HttpStatus;

/** Client-facing workspace errors. Non-members always get the same 404 as a missing workspace. */
public final class WorkspaceErrors {

    private WorkspaceErrors() {}

    public static ApiException notFound() {
        return new ApiException(HttpStatus.NOT_FOUND, "WORKSPACE_NOT_FOUND", "Workspace not found.");
    }

    public static ApiException forbidden() {
        return new ApiException(HttpStatus.FORBIDDEN, "WORKSPACE_FORBIDDEN",
                "You don't have permission to do that in this workspace.");
    }

    public static ApiException forbidden(String code, String detail) {
        return new ApiException(HttpStatus.FORBIDDEN, code, detail);
    }

    public static ApiException conflict(String code, String detail) {
        return new ApiException(HttpStatus.CONFLICT, code, detail);
    }

    public static ApiException versionConflict() {
        return conflict("VERSION_CONFLICT", "This workspace was changed elsewhere. Reload and try again.");
    }

    public static ApiException field(HttpStatus status, String code, String detail, String field, String message) {
        return new ApiException(status, code, detail, Map.of("errors", List.of(Map.of("field", field, "message", message))));
    }
}
