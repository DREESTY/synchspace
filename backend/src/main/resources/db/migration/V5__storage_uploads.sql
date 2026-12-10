-- V5: presigned uploads awaiting confirmation (the first slice of the Phase 4 attachments pipeline).
-- A row is created when the server hands out a presigned PUT URL; it is confirmed only after the
-- server re-reads the object and validates its bytes. Unconfirmed rows past expires_at are swept,
-- and their objects deleted, by a scheduled job.

CREATE TABLE storage_uploads (
    id            UUID         PRIMARY KEY,
    purpose       VARCHAR(32)  NOT NULL,
    workspace_id  UUID         REFERENCES workspaces (id),
    object_key    VARCHAR(255) NOT NULL,
    content_type  VARCHAR(64)  NOT NULL,
    declared_size BIGINT       NOT NULL,
    created_by    UUID         NOT NULL REFERENCES users (id),
    expires_at    TIMESTAMPTZ  NOT NULL,
    confirmed_at  TIMESTAMPTZ,
    created_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
    CONSTRAINT storage_uploads_purpose_chk CHECK (purpose IN ('WORKSPACE_AVATAR')),
    CONSTRAINT storage_uploads_type_chk    CHECK (content_type IN ('image/png', 'image/jpeg', 'image/webp')),
    CONSTRAINT storage_uploads_size_chk    CHECK (declared_size > 0),
    CONSTRAINT storage_uploads_avatar_chk  CHECK (purpose <> 'WORKSPACE_AVATAR' OR workspace_id IS NOT NULL)
);
CREATE UNIQUE INDEX storage_uploads_key_uq ON storage_uploads (object_key);
CREATE INDEX storage_uploads_pending_idx  ON storage_uploads (expires_at) WHERE confirmed_at IS NULL;
