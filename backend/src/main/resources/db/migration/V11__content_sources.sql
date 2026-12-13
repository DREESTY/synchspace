-- V11: templates, duplication and legacy content backups (Phase 4 M8).
--
-- A page created from a template or as a copy records where its content comes from. The backend
-- never reads page content; the collab server writes it, server-side and once, the first time the
-- page is opened (docs/ARCHITECTURE.md §4b):
--   BUILT_IN_TEMPLATE  content_source_key = a built-in template's stable key (packages/shared)
--   TEMPLATE           content_source_id  = a workspace template (a document with is_template)
--   DUPLICATE          content_source_id  = the page that was copied (also "Save as template")
-- No foreign key to the source: it may be deleted later, and then the copy simply starts empty.

ALTER TABLE documents ADD COLUMN content_source_type VARCHAR(24);
ALTER TABLE documents ADD COLUMN content_source_id UUID;
ALTER TABLE documents ADD COLUMN content_source_key VARCHAR(64);
-- A CASE, not ORs: with ORs a NULL type would make the check NULL, which passes.
ALTER TABLE documents ADD CONSTRAINT documents_content_source_chk CHECK (
    CASE content_source_type
        WHEN 'BUILT_IN_TEMPLATE' THEN content_source_key IS NOT NULL AND content_source_id IS NULL
        WHEN 'TEMPLATE' THEN content_source_id IS NOT NULL AND content_source_key IS NULL AND content_source_id <> id
        WHEN 'DUPLICATE' THEN content_source_id IS NOT NULL AND content_source_key IS NULL AND content_source_id <> id
        ELSE content_source_type IS NULL AND content_source_id IS NULL AND content_source_key IS NULL
    END);
-- Templates outside the tree, for the template list.
CREATE INDEX documents_templates_idx ON documents (workspace_id, updated_at DESC) WHERE is_template AND deleted_at IS NULL;
-- syncspace_collab keeps reading only documents(id, workspace_id, deleted_at): the content source
-- reaches it through the backend's internal API, which re-checks access first.

-- An attachment copied with its page records the attachment it was copied from. A copy has its
-- own row and its own storage object (never the original's key), so deleting either one can't
-- affect the other. Unique per page, so a retried copy can't copy the same file twice.
ALTER TABLE attachments ADD COLUMN source_attachment_id UUID;
CREATE UNIQUE INDEX attachments_copy_uq ON attachments (document_id, source_attachment_id)
    WHERE source_attachment_id IS NOT NULL;

-- Stored content that predates the M8 content rules and doesn't fit them is never rewritten by
-- the server. The first time such a page is loaded, the collab server keeps a copy of its stored
-- state here, before any editor can change it, so nothing is silently lost (an operator can
-- restore it). Like the Yjs state itself, the application role can't read it.
CREATE TABLE document_content_backups (
    document_id UUID        PRIMARY KEY REFERENCES documents (id) ON DELETE CASCADE,
    state       BYTEA       NOT NULL,
    -- Problem categories and counts only (never content), e.g. {"unknown-node": 2}.
    problems    JSONB       NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
REVOKE ALL ON document_content_backups FROM syncspace_app;
GRANT SELECT, INSERT ON document_content_backups TO syncspace_collab;
