-- V8: documents — one nested page tree per workspace, explicit member grants, and the Yjs
-- persistence tables owned by the collab server. See docs/DATABASE.md "Content" and
-- docs/PHASE_4_PLAN.md (decisions A–C).
--
-- Invariants enforced here (the service checks them too, the database is the backstop):
--   * a document's parent is in the same workspace and is never the document itself
--                                                              (composite FK + CHECK)
--   * ids are UUIDv7 (clients may supply them, for offline-first creation)
--   * sibling positions are fractional-index keys compared byte-wise (COLLATE "C")
--   * templates live outside the tree (no parent)
--   * trash state is all-or-nothing: deleted_at, deleted_by, purge_after and trash_root_id
--   * a grant can only exist for a current member of the document's workspace, and disappears
--     with the membership (composite FK to workspace_memberships, ON DELETE CASCADE)
--   * Yjs state (document_snapshots, document_updates) is written by syncspace_collab only;
--     syncspace_app has no privileges on it at all. Purging a document removes its state
--     through ON DELETE CASCADE, which PostgreSQL runs with the table owner's rights.
--   * syncspace_collab can read only documents(id, workspace_id, deleted_at): never titles,
--     owners, visibility or grants. Authorization decisions stay in the backend.
-- Cycles and the depth limit (10) need the whole ancestor chain, so the service checks them
-- under a workspace-scoped advisory lock (DocumentRepository.ancestorIds).

CREATE TABLE documents (
    id             UUID         PRIMARY KEY,
    workspace_id   UUID         NOT NULL REFERENCES workspaces (id),
    parent_id      UUID,
    title          VARCHAR(200) NOT NULL DEFAULT '',
    icon_emoji     VARCHAR(16),
    owner_id       UUID         NOT NULL REFERENCES users (id),
    created_by     UUID         NOT NULL REFERENCES users (id),
    last_editor_id UUID         REFERENCES users (id),
    visibility     VARCHAR(16)  NOT NULL DEFAULT 'WORKSPACE',
    is_template    BOOLEAN      NOT NULL DEFAULT FALSE,
    position       VARCHAR(128) COLLATE "C" NOT NULL,
    created_at     TIMESTAMPTZ  NOT NULL DEFAULT now(),
    updated_at     TIMESTAMPTZ  NOT NULL DEFAULT now(),
    deleted_at     TIMESTAMPTZ,
    deleted_by     UUID         REFERENCES users (id),
    purge_after    TIMESTAMPTZ,
    trash_root_id  UUID,                                    -- the document whose trashing took this one with it
    version        BIGINT       NOT NULL DEFAULT 0,
    CONSTRAINT documents_ws_id_uq       UNIQUE (workspace_id, id),
    CONSTRAINT documents_parent_fk      FOREIGN KEY (workspace_id, parent_id) REFERENCES documents (workspace_id, id),
    CONSTRAINT documents_id_v7_chk      CHECK (substring(id::text FROM 15 FOR 1) = '7'),
    CONSTRAINT documents_not_own_parent CHECK (parent_id IS NULL OR parent_id <> id),
    CONSTRAINT documents_title_chk      CHECK (length(title) <= 200 AND title = btrim(title)),
    CONSTRAINT documents_visibility_chk CHECK (visibility IN ('PRIVATE', 'WORKSPACE')),
    CONSTRAINT documents_position_chk   CHECK (position ~ '^[0-9A-Za-z]*[1-9A-Za-z]$'),
    CONSTRAINT documents_template_chk   CHECK (NOT is_template OR parent_id IS NULL),
    CONSTRAINT documents_trash_chk      CHECK (
        (deleted_at IS NULL     AND deleted_by IS NULL     AND purge_after IS NULL     AND trash_root_id IS NULL)
     OR (deleted_at IS NOT NULL AND deleted_by IS NOT NULL AND purge_after > deleted_at AND trash_root_id IS NOT NULL))
);
-- Children of a parent in order (the tree), live documents only.
CREATE INDEX documents_children_idx ON documents (workspace_id, parent_id, position) WHERE deleted_at IS NULL;
CREATE INDEX documents_recent_idx   ON documents (workspace_id, updated_at DESC, id DESC) WHERE deleted_at IS NULL;
CREATE INDEX documents_trash_idx    ON documents (workspace_id, deleted_at DESC) WHERE deleted_at IS NOT NULL;
CREATE INDEX documents_trash_batch_idx ON documents (trash_root_id) WHERE trash_root_id IS NOT NULL;
CREATE INDEX documents_purge_due_idx   ON documents (purge_after) WHERE deleted_at IS NOT NULL;
CREATE INDEX documents_owner_idx    ON documents (workspace_id, owner_id);
CREATE INDEX documents_parent_idx   ON documents (parent_id) WHERE parent_id IS NOT NULL;

CREATE TABLE document_permissions (
    document_id  UUID        NOT NULL,
    workspace_id UUID        NOT NULL,
    user_id      UUID        NOT NULL,
    access       VARCHAR(16) NOT NULL,
    granted_by   UUID        NOT NULL REFERENCES users (id),
    granted_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    version      BIGINT      NOT NULL DEFAULT 0,
    PRIMARY KEY (document_id, user_id),
    CONSTRAINT document_permissions_document_fk FOREIGN KEY (workspace_id, document_id)
        REFERENCES documents (workspace_id, id) ON DELETE CASCADE,
    CONSTRAINT document_permissions_member_fk   FOREIGN KEY (workspace_id, user_id)
        REFERENCES workspace_memberships (workspace_id, user_id) ON DELETE CASCADE,
    CONSTRAINT document_permissions_access_chk  CHECK (access IN ('VIEW', 'COMMENT', 'EDIT'))
);
CREATE INDEX document_permissions_member_idx ON document_permissions (workspace_id, user_id);

-- Yjs persistence (docs/ARCHITECTURE.md §4): a compacted snapshot plus the updates since.
CREATE TABLE document_snapshots (
    document_id  UUID        PRIMARY KEY REFERENCES documents (id) ON DELETE CASCADE,
    state        BYTEA       NOT NULL,
    state_vector BYTEA       NOT NULL,
    last_seq     BIGINT      NOT NULL DEFAULT 0,
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT document_snapshots_seq_chk CHECK (last_seq >= 0)
);

CREATE TABLE document_updates (
    seq         BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    document_id UUID        NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
    "update"    BYTEA       NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT document_updates_size_chk CHECK (octet_length("update") > 0)
);
CREATE INDEX document_updates_doc_seq_idx ON document_updates (document_id, seq);

-- Default privileges gave syncspace_app DML on every new table; Yjs state is not the app's.
REVOKE ALL ON document_snapshots, document_updates FROM syncspace_app;
REVOKE ALL ON SEQUENCE document_updates_seq_seq FROM syncspace_app;

GRANT SELECT, INSERT, UPDATE, DELETE ON document_snapshots, document_updates TO syncspace_collab;
GRANT SELECT (id, workspace_id, deleted_at) ON documents TO syncspace_collab;
