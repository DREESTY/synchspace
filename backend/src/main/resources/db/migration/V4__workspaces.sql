-- V4: tenancy — workspaces, memberships, invitations; audit_logs linked to workspaces.
-- See docs/DATABASE.md "Tenancy". Ids are UUIDv7 from the application.
--
-- Invariants enforced here (the service checks them too, the database is the backstop):
--   * at most one OWNER membership per workspace           (partial unique index)
--   * workspaces.owner_id always holds that OWNER membership (deferred constraint triggers)
--   * at most one PENDING invitation per (workspace, email)  (partial unique index)
--   * invitation tokens are stored only as 32-byte SHA-256 hashes
-- Workspaces are never hard-deleted: purge keeps a tombstone row so audit_logs keeps its FK.

CREATE TABLE workspaces (
    id           UUID         PRIMARY KEY,
    name         VARCHAR(80)  NOT NULL,
    slug         VARCHAR(48),                              -- NULL only once purged (frees the slug)
    description  VARCHAR(500) NOT NULL DEFAULT '',
    icon_emoji   VARCHAR(16),
    icon_color   VARCHAR(16)  NOT NULL DEFAULT 'indigo',
    avatar_key   VARCHAR(255),                             -- object-storage key of the current avatar
    owner_id     UUID         NOT NULL REFERENCES users (id),
    created_by   UUID         NOT NULL REFERENCES users (id),
    status       VARCHAR(16)  NOT NULL DEFAULT 'ACTIVE',
    preferences  JSONB        NOT NULL DEFAULT '{}'::jsonb,
    archived_at  TIMESTAMPTZ,
    deleted_at   TIMESTAMPTZ,
    purge_after  TIMESTAMPTZ,
    purged_at    TIMESTAMPTZ,
    created_at   TIMESTAMPTZ  NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ  NOT NULL DEFAULT now(),
    version      BIGINT       NOT NULL DEFAULT 0,
    CONSTRAINT workspaces_name_chk   CHECK (length(btrim(name)) BETWEEN 1 AND 80),
    CONSTRAINT workspaces_slug_chk   CHECK (slug ~ '^[a-z0-9](?:[a-z0-9-]{1,46})[a-z0-9]$' AND position('--' IN slug) = 0),
    CONSTRAINT workspaces_color_chk  CHECK (icon_color IN ('slate', 'red', 'orange', 'amber', 'green', 'teal', 'sky', 'indigo', 'violet', 'pink')),
    CONSTRAINT workspaces_prefs_chk  CHECK (jsonb_typeof(preferences) = 'object'),
    CONSTRAINT workspaces_status_chk CHECK (
        (status = 'ACTIVE'   AND archived_at IS NULL     AND deleted_at IS NULL     AND purge_after IS NULL AND purged_at IS NULL)
     OR (status = 'ARCHIVED' AND archived_at IS NOT NULL AND deleted_at IS NULL     AND purge_after IS NULL AND purged_at IS NULL)
     OR (status = 'DELETED'  AND deleted_at IS NOT NULL  AND purge_after IS NOT NULL)),
    CONSTRAINT workspaces_purged_chk CHECK ((purged_at IS NULL AND slug IS NOT NULL) OR (purged_at IS NOT NULL AND slug IS NULL))
);
CREATE UNIQUE INDEX workspaces_slug_uq     ON workspaces (slug) WHERE slug IS NOT NULL;
CREATE INDEX workspaces_owner_idx          ON workspaces (owner_id);
CREATE INDEX workspaces_purge_due_idx      ON workspaces (purge_after) WHERE status = 'DELETED' AND purged_at IS NULL;

CREATE TABLE workspace_memberships (
    workspace_id UUID        NOT NULL REFERENCES workspaces (id),
    user_id      UUID        NOT NULL REFERENCES users (id),
    role         VARCHAR(16) NOT NULL,
    invited_by   UUID        REFERENCES users (id),
    joined_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    version      BIGINT      NOT NULL DEFAULT 0,
    PRIMARY KEY (workspace_id, user_id),
    CONSTRAINT workspace_memberships_role_chk CHECK (role IN ('OWNER', 'ADMIN', 'EDITOR', 'VIEWER'))
);
CREATE UNIQUE INDEX workspace_memberships_one_owner_uq ON workspace_memberships (workspace_id) WHERE role = 'OWNER';
CREATE INDEX workspace_memberships_user_idx            ON workspace_memberships (user_id);
CREATE INDEX workspace_memberships_role_idx            ON workspace_memberships (workspace_id, role);

-- owner_id must always be the user holding the OWNER membership (checked at commit, so a
-- transfer can update both tables in any order). Purged tombstones have no memberships.
CREATE FUNCTION workspace_owner_consistency() RETURNS trigger
    LANGUAGE plpgsql AS
$$
DECLARE
    ws UUID;
BEGIN
    IF TG_TABLE_NAME = 'workspaces' THEN
        ws := NEW.id;
    ELSIF TG_OP = 'DELETE' THEN
        ws := OLD.workspace_id;
    ELSE
        ws := NEW.workspace_id;
    END IF;
    PERFORM 1 FROM workspaces w
     WHERE w.id = ws AND w.purged_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM workspace_memberships m
                        WHERE m.workspace_id = w.id AND m.user_id = w.owner_id AND m.role = 'OWNER');
    IF FOUND THEN
        RAISE EXCEPTION 'workspace % must have exactly one OWNER membership matching owner_id', ws
            USING ERRCODE = 'check_violation', CONSTRAINT = 'workspace_owner_consistency';
    END IF;
    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER workspaces_owner_consistency
    AFTER INSERT OR UPDATE ON workspaces
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION workspace_owner_consistency();

CREATE CONSTRAINT TRIGGER workspace_memberships_owner_consistency
    AFTER INSERT OR UPDATE OR DELETE ON workspace_memberships
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION workspace_owner_consistency();

CREATE TABLE workspace_invitations (
    id            UUID        PRIMARY KEY,
    workspace_id  UUID        NOT NULL REFERENCES workspaces (id),
    email         CITEXT      NOT NULL,
    role          VARCHAR(16) NOT NULL,
    token_hash    BYTEA       NOT NULL,
    status        VARCHAR(16) NOT NULL DEFAULT 'PENDING',
    invited_by    UUID        NOT NULL REFERENCES users (id),
    expires_at    TIMESTAMPTZ NOT NULL,
    send_count    INTEGER     NOT NULL DEFAULT 1,
    last_sent_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    responded_at  TIMESTAMPTZ,
    responded_by  UUID        REFERENCES users (id),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    version       BIGINT      NOT NULL DEFAULT 0,
    CONSTRAINT workspace_invitations_role_chk     CHECK (role IN ('ADMIN', 'EDITOR', 'VIEWER')),
    CONSTRAINT workspace_invitations_status_chk   CHECK (status IN ('PENDING', 'ACCEPTED', 'REJECTED', 'REVOKED', 'EXPIRED')),
    CONSTRAINT workspace_invitations_hash_len_chk CHECK (octet_length(token_hash) = 32),
    CONSTRAINT workspace_invitations_email_chk    CHECK (length(email) BETWEEN 3 AND 254 AND position('@' IN email) > 1),
    CONSTRAINT workspace_invitations_sends_chk    CHECK (send_count >= 1),
    CONSTRAINT workspace_invitations_expiry_chk   CHECK (expires_at > created_at),
    CONSTRAINT workspace_invitations_response_chk CHECK ((status = 'PENDING') = (responded_at IS NULL))
);
CREATE UNIQUE INDEX workspace_invitations_token_uq   ON workspace_invitations (token_hash);
CREATE UNIQUE INDEX workspace_invitations_pending_uq ON workspace_invitations (workspace_id, email) WHERE status = 'PENDING';
CREATE INDEX workspace_invitations_ws_idx            ON workspace_invitations (workspace_id, status, created_at DESC);
CREATE INDEX workspace_invitations_email_idx         ON workspace_invitations (email) WHERE status = 'PENDING';

-- The workspace a user last switched to (survives sign-out and other devices).
ALTER TABLE user_profiles ADD COLUMN last_workspace_id UUID REFERENCES workspaces (id);

-- Audit log: link to workspaces and record the request trace id. resource_type/resource_id
-- are the event's target. ADD COLUMN / ADD CONSTRAINT don't fire the row triggers, so the
-- append-only protections from V3 stay exactly as they were.
ALTER TABLE audit_logs ADD COLUMN trace_id VARCHAR(64);
ALTER TABLE audit_logs ADD CONSTRAINT audit_logs_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces (id);
DROP INDEX audit_logs_workspace_idx;
CREATE INDEX audit_logs_workspace_idx ON audit_logs (workspace_id, created_at DESC, id DESC) WHERE workspace_id IS NOT NULL;
