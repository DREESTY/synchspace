package com.syncspace.workspace.service;

import com.syncspace.workspace.domain.WorkspaceRole;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;
import org.springframework.jdbc.core.JdbcTemplate;

/**
 * What a departing member leaves behind, recorded in {@code member.left} / {@code member.removed}.
 * Their document grants are deleted with the membership (FK cascade). Their private pages are
 * kept, untouched and unreadable by anyone else, and appear in the admins' private-pages list to
 * be transferred or deleted (decision C). Their WORKSPACE pages stay where they are.
 */
record DepartureCounts(int grantsRemoved, int privateDocumentsKept) {

    static DepartureCounts of(JdbcTemplate jdbc, UUID workspaceId, UUID userId) {
        Integer grants = jdbc.queryForObject(
                "select count(*) from document_permissions where workspace_id = ? and user_id = ?",
                Integer.class, workspaceId, userId);
        Integer privateDocs = jdbc.queryForObject("select count(*) from documents where workspace_id = ?"
                + " and owner_id = ? and visibility = 'PRIVATE' and deleted_at is null", Integer.class, workspaceId, userId);
        return new DepartureCounts(grants == null ? 0 : grants, privateDocs == null ? 0 : privateDocs);
    }

    Map<String, Object> withRole(WorkspaceRole role) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("role", role.name());
        m.put("documentGrantsRemoved", grantsRemoved);
        m.put("privateDocumentsKept", privateDocumentsKept);
        return m;
    }
}
