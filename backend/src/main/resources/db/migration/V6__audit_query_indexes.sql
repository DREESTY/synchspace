-- V6: indexes for the workspace audit-history API (GET /workspaces/{id}/audit-events).
-- Every query is scoped to one workspace and pages by (created_at, id) in either direction, so each
-- filter gets a composite index that starts with workspace_id and ends with the sort key. The
-- existing audit_logs_workspace_idx (workspace_id, created_at DESC, id DESC) serves the unfiltered
-- list and date ranges. Additive only: works on a clean database and on an existing Phase 2/3 one.
CREATE INDEX audit_logs_ws_actor_idx  ON audit_logs (workspace_id, actor_id, created_at DESC, id DESC)
    WHERE workspace_id IS NOT NULL;
CREATE INDEX audit_logs_ws_action_idx ON audit_logs (workspace_id, action, created_at DESC, id DESC)
    WHERE workspace_id IS NOT NULL;
CREATE INDEX audit_logs_ws_target_idx ON audit_logs (workspace_id, resource_type, resource_id, created_at DESC, id DESC)
    WHERE workspace_id IS NOT NULL;
