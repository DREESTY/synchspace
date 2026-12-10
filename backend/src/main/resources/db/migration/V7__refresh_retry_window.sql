-- Idempotent refresh retries (Phase 3 M8).
-- When a refresh token is rotated, its successor is kept sealed (AES-256-GCM, app payload key)
-- on the rotated row for a short window, together with the SHA-256 of the CSRF value the
-- rotating request presented. A retry of the same request (same token, same CSRF value) inside
-- the window, before the successor was used, receives the same successor instead of revoking
-- the session. Sealed values are cleared when the window ends, on revocation, and by a sweep.
ALTER TABLE refresh_tokens
    ADD COLUMN successor_sealed   TEXT,
    ADD COLUMN rotation_csrf_hash BYTEA,
    ADD CONSTRAINT refresh_tokens_rotation_csrf_len_chk
        CHECK (rotation_csrf_hash IS NULL OR octet_length(rotation_csrf_hash) = 32);

CREATE INDEX refresh_tokens_sealed_idx ON refresh_tokens (rotated_at) WHERE successor_sealed IS NOT NULL;
