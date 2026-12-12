-- V10: document attachments (Phase 4 M7): images (PNG, JPEG, WebP) and PDF files.
--
-- Upload pipeline (same as workspace avatars, V5): the server hands out a presigned PUT for a key it
-- chooses (`ws/{workspaceId}/att/{uuid}`, never the file name), the browser uploads straight to
-- storage, and on confirm the server re-reads the object and validates its bytes. Only then does an
-- `attachments` row exist; the `storage_uploads` row is removed in the same transaction.
--
-- Lifecycle: an attachment lives exactly as long as its row. Deleting the row (one attachment, a
-- document deleted for good, the trash purge, the workspace purge, all through the FK cascade)
-- queues its object in `storage_deletions` via a trigger, in the same transaction, and a sweep
-- deletes the objects afterwards. So no delete path can forget an object, and an object is never
-- deleted for a row whose deletion rolled back.

-- 1. Pending uploads may now be attachments, which carry their document and declared file name.
ALTER TABLE storage_uploads DROP CONSTRAINT storage_uploads_purpose_chk;
ALTER TABLE storage_uploads ADD CONSTRAINT storage_uploads_purpose_chk
    CHECK (purpose IN ('WORKSPACE_AVATAR', 'DOCUMENT_ATTACHMENT'));
ALTER TABLE storage_uploads DROP CONSTRAINT storage_uploads_type_chk;
ALTER TABLE storage_uploads ADD CONSTRAINT storage_uploads_type_chk
    CHECK (content_type IN ('image/png', 'image/jpeg', 'image/webp', 'application/pdf'));
-- No FK: a pending upload must not block deleting its document; confirm re-checks the document,
-- and the sweep removes the row and object when it expires.
ALTER TABLE storage_uploads ADD COLUMN document_id UUID;
ALTER TABLE storage_uploads ADD COLUMN filename VARCHAR(255);
ALTER TABLE storage_uploads ADD CONSTRAINT storage_uploads_attachment_chk
    CHECK (purpose <> 'DOCUMENT_ATTACHMENT'
           OR (workspace_id IS NOT NULL AND document_id IS NOT NULL AND filename IS NOT NULL));
CREATE INDEX storage_uploads_quota_idx ON storage_uploads (workspace_id)
    WHERE confirmed_at IS NULL AND purpose = 'DOCUMENT_ATTACHMENT';

-- 2. Confirmed attachments.
CREATE TABLE attachments (
    id           UUID         PRIMARY KEY,
    workspace_id UUID         NOT NULL,
    document_id  UUID         NOT NULL,
    -- The upload it came from: a repeated confirm finds the same attachment (idempotent).
    upload_id    UUID         NOT NULL,
    uploader_id  UUID         REFERENCES users (id) ON DELETE SET NULL,
    object_key   VARCHAR(255) NOT NULL,
    -- Sanitised display name only (never used in a storage key or path).
    filename     VARCHAR(255) NOT NULL,
    -- Detected from the bytes, not taken from the client.
    mime_type    VARCHAR(64)  NOT NULL,
    size_bytes   BIGINT       NOT NULL,
    sha256       CHAR(64)     NOT NULL,
    width        INTEGER,
    height       INTEGER,
    created_at   TIMESTAMPTZ  NOT NULL DEFAULT now(),
    CONSTRAINT attachments_document_fk FOREIGN KEY (workspace_id, document_id)
        REFERENCES documents (workspace_id, id) ON DELETE CASCADE,
    CONSTRAINT attachments_type_chk CHECK (mime_type IN ('image/png', 'image/jpeg', 'image/webp', 'application/pdf')),
    CONSTRAINT attachments_size_chk CHECK (size_bytes > 0),
    CONSTRAINT attachments_dims_chk CHECK ((mime_type = 'application/pdf') = (width IS NULL AND height IS NULL))
);
CREATE UNIQUE INDEX attachments_key_uq ON attachments (object_key);
CREATE UNIQUE INDEX attachments_upload_uq ON attachments (upload_id);
CREATE INDEX attachments_document_idx ON attachments (document_id, created_at, id);
CREATE INDEX attachments_workspace_idx ON attachments (workspace_id);

-- 3. Objects to delete from storage, filled only by committed row deletions.
CREATE TABLE storage_deletions (
    id          BIGSERIAL    PRIMARY KEY,
    object_key  VARCHAR(255) NOT NULL,
    attempts    INTEGER      NOT NULL DEFAULT 0,
    next_try_at TIMESTAMPTZ  NOT NULL DEFAULT now(),
    created_at  TIMESTAMPTZ  NOT NULL DEFAULT now()
);
CREATE INDEX storage_deletions_due_idx ON storage_deletions (next_try_at);

CREATE FUNCTION attachments_queue_object_deletion() RETURNS trigger
    LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO storage_deletions (object_key) VALUES (OLD.object_key);
    RETURN OLD;
END;
$$;

CREATE TRIGGER attachments_after_delete
    AFTER DELETE ON attachments
    FOR EACH ROW EXECUTE FUNCTION attachments_queue_object_deletion();
