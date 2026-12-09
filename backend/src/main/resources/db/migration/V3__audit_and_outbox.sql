-- V3: append-only audit log + transactional outbox (docs/DATABASE.md "Events").

CREATE TABLE audit_logs (
    id            UUID         PRIMARY KEY,
    workspace_id  UUID,                                   -- FK to workspaces added in Phase 3
    actor_id      UUID,                                   -- NULL for anonymous events (e.g. failed login)
    action        VARCHAR(64)  NOT NULL,
    resource_type VARCHAR(32),
    resource_id   UUID,
    ip_hash       VARCHAR(64),
    metadata      JSONB        NOT NULL DEFAULT '{}'::jsonb,
    created_at    TIMESTAMPTZ  NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_actor_idx     ON audit_logs (actor_id, created_at DESC);
CREATE INDEX audit_logs_action_idx    ON audit_logs (action, created_at DESC);
CREATE INDEX audit_logs_workspace_idx ON audit_logs (workspace_id, created_at DESC) WHERE workspace_id IS NOT NULL;

-- Append-only, enforced twice: no UPDATE/DELETE privilege for the app role, and a trigger
-- that rejects UPDATE/DELETE for every role except a superuser disabling it deliberately.
CREATE FUNCTION audit_logs_block_mutation() RETURNS trigger
    LANGUAGE plpgsql AS
$$
BEGIN
    RAISE EXCEPTION 'audit_logs is append-only (% blocked)', TG_OP
        USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER audit_logs_append_only
    BEFORE UPDATE OR DELETE ON audit_logs
    FOR EACH ROW EXECUTE FUNCTION audit_logs_block_mutation();

CREATE TRIGGER audit_logs_no_truncate
    BEFORE TRUNCATE ON audit_logs
    FOR EACH STATEMENT EXECUTE FUNCTION audit_logs_block_mutation();

REVOKE UPDATE, DELETE, TRUNCATE ON audit_logs FROM syncspace_app;

CREATE TABLE outbox_events (
    id              UUID         PRIMARY KEY,
    aggregate_type  VARCHAR(32)  NOT NULL,
    aggregate_id    UUID         NOT NULL,
    event_type      VARCHAR(64)  NOT NULL,
    payload         JSONB        NOT NULL,
    created_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
    processed_at    TIMESTAMPTZ,
    attempts        INTEGER      NOT NULL DEFAULT 0,
    next_attempt_at TIMESTAMPTZ  NOT NULL DEFAULT now(),
    last_error      VARCHAR(1000)
);
CREATE INDEX outbox_events_pending_idx ON outbox_events (next_attempt_at) WHERE processed_at IS NULL;
