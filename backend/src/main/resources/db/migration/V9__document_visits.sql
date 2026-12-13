-- V9: recently opened documents, per user (Phase 4 M2). Additive only: V1–V8 are unchanged.
--
-- One row per (user, document), upserted when the user opens the document and trimmed to the
-- 50 most recent per user and workspace. Like grants, a visit belongs to a membership: it goes
-- with the membership (leave/removal) and with the document (purge). The recent list re-checks
-- access on every read, so a document that turns private disappears from it immediately.

CREATE TABLE document_visits (
    user_id      UUID        NOT NULL,
    document_id  UUID        NOT NULL,
    workspace_id UUID        NOT NULL,
    visited_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, document_id),
    CONSTRAINT document_visits_document_fk FOREIGN KEY (workspace_id, document_id)
        REFERENCES documents (workspace_id, id) ON DELETE CASCADE,
    CONSTRAINT document_visits_member_fk   FOREIGN KEY (workspace_id, user_id)
        REFERENCES workspace_memberships (workspace_id, user_id) ON DELETE CASCADE
);
CREATE INDEX document_visits_recent_idx ON document_visits (user_id, workspace_id, visited_at DESC);
CREATE INDEX document_visits_document_idx ON document_visits (workspace_id, document_id);
