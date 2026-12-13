# Phase 4 — Documents: Plan (draft for owner approval)

_Status: **approved by the owner on 2026-12-11** (architecture and decisions A–F, with the
safeguards below). Implementation proceeds milestone by milestone on `phase-4-documents`; each
milestone is reported and approved before the next starts. Nothing is merged into `main` without
the owner's approval._

_**Completed:** all milestones M1–M9 merged into `main` on 2026-12-13 through PR #5 (merge commit
`b3d0979`), with every CI check green and the owner's approval. What Phase 5 still covers after
decision A is in ARCHITECTURE.md §11, "Phase 5 scope"; open follow-ups are in PROGRESS.md,
"Follow-ups and deferred work"._

---

## 1. Where the project stands

### 1.1 Implemented (Phases 0–3)

| Area | What exists | Evidence |
|---|---|---|
| Foundation | pnpm monorepo (web, collab, shared, api-types), Spring Boot 3.5 / Java 21, Compose (Postgres 16, Redis 7, Mailpit, MinIO), Flyway, health, structured logs, CI (backend, TypeScript, e2e) | Phase 1, CI green |
| Identity | Register, email verification, login, remember-me, refresh rotation with reuse detection and an idempotent retry window (V7), logout, password reset/change, email change, sessions and device revocation, RS256 JWT plus JWKS, CSRF on cookie endpoints, rate limits, audit | Phase 2 + M8 |
| Workspaces | CRUD, archive, soft delete with 30-day restore, purge, slugs, avatars (MinIO, presigned PUT, server-side validation), switcher, last-used workspace | Phase 3 M1–M2 |
| Membership | Directory (search, filter, sort, keyset paging), roles OWNER/ADMIN/EDITOR/VIEWER, one pure policy, role changes, removal, leave, ownership transfer (password, version, locks) | M3, M5 |
| Invitations | Hash-only single-use tokens (URL fragment), outbox email, accept/decline by link or inbox, expiry sweeper, domain allow-list, limits | M4 |
| Audit | Append-only `audit_logs` (DB-enforced), workspace history API with filters and paging, before/after values, redaction, refused-attempt auditing | M6 |
| Frontend | Next 15 App Router, TanStack Query, Radix, react-hook-form + Zod, types generated from OpenAPI, app shell, all workspace screens, responsive | M7 |
| Tests | Backend 264 (JUnit + Testcontainers); JS 153 (web 135, shared 10, collab 4); Playwright 32 against the real stack; CI uploads failure artifacts | M8–M9 |

### 1.2 Partially implemented (foundations Phase 4 builds on)

- **Collab server** (`apps/collab`): Hocuspocus 4 with `/health` only. `src/auth`, `src/persistence`, `src/extensions` and `src/internal` are empty. Dependencies are already present: `yjs`, `y-protocols`, `pg`, `ioredis`.
- **DB role `syncspace_collab`** exists (`infra/postgres/init/01-roles.sh`) with CONNECT and USAGE only; no table grants yet.
- **JWKS** is published (`/.well-known/jwks.json`), so the collab server can verify access tokens without a shared secret (ADR 2).
- **Storage pipeline:** `storage_uploads` (V5) is "the first slice of the Phase 4 attachments pipeline": presigned PUT, server re-read and validation, sweep of unconfirmed uploads. Its `purpose` check allows only `WORKSPACE_AVATAR`.
- **Outbox and ShedLock jobs**, the `AuditService` and the `WorkspaceAccess` checks are reusable as they are.
- **Web:** the `/w/[slug]/documents` route exists as an honest "coming later" placeholder.
- **Empty backend packages:** `document`, `collab`, `revision`, `comment`, `project`, `task`, `search`, `admin`.

### 1.3 Missing core capabilities (whole product)

Documents and the tree; the rich-text editor; document permissions and sharing; real-time collaboration (presence, cursors, multi-instance); offline (IndexedDB, service worker); revisions and comments; projects and tasks; in-app notifications (SSE) and search; deployment.

### 1.4 Architectural limitations and technical debt

| # | Item | Impact | Proposed handling |
|---|---|---|---|
| D1 | The Phase 0 plan builds a **non-collaborative** editor in Phase 4, then moves to Yjs in Phase 5 | Two content formats and a data migration; editor save and conflict logic that gets thrown away | **Decision A** (§2): Yjs content from Phase 4 |
| D2 | The DB plan has **both** `folders` and nested `documents` (`parent_document_id`) | Two tree models, two orderings, two permission paths | **Decision B**: one tree of nodes |
| D3 | The authorization model (ARCHITECTURE §3) mentions a `GUEST` role; Phase 3 shipped four roles | Spec and code disagree | Drop GUEST from the document policy; revisit with share links |
| D4 | Open question #1: can workspace OWNER/ADMIN read private documents? | Blocks the document policy | **Decision C** |
| D5 | `storage_uploads.purpose` allows only avatars | Attachments need a new purpose | New migration alters the CHECK (old migrations untouched) |
| D6 | The collab server has no tests beyond health, no metrics, and no CI database | Persistence bugs would only surface in e2e | Collab integration tests against Postgres in CI (M4) |
| D7 | Spring Boot 3.5 is past OSS support (open question #3) | Security patches | Out of Phase 4 scope; recommend a dedicated upgrade before Phase 11 |
| D8 | E2E runs Chromium only with one worker; the suite takes about 5 minutes | Slower feedback as the suite grows | Keep one worker; add a Firefox smoke project in M9 only if time allows |
| D9 | Frontend audit labels are a static map (`AUDIT_ACTIONS`) | New `document.*` events need labels | Extend the map with the backend (contract test) |
| D10 | Workspace purge deletes memberships and invitations only | Documents and blobs of purged workspaces would leak | Purge cascade for documents, collab state and attachments (M2/M7) |
| D11 | **The post-merge CI run on `main` failed in the e2e job** ([run 48622647139](https://github.com/DREESTY/synchspace/actions/runs/48622647139)); the same commit passed on PR #3. Reproduced locally in CI mode (1 of 64): `password-reset.spec.ts` read the URL once after `load`, racing the app's post-hydration removal of the `#token=` fragment; `scenario-a` had the same pattern. | `main` red; flaky test, app behaviour correct | **Fixed** on `fix/e2e-token-strip-race` (`8b5fa23`, poll until the fragment is gone; 15/15 over 5 repeats); merged via PR before M1 |
| D12 | CI warnings: actions targeting Node 20 are deprecated (forced onto a newer Node); `actions/setup-java@v4` is deprecated | Future CI breakage | Bump action versions in M9 (or with the D11 fix) |

### 1.5 Security and scalability concerns to carry into Phase 4

- **Long-lived WebSockets outlive access tokens (15 min).** A connection opened with a valid token must not keep working after the member is removed, the document turns private, the session is revoked or the workspace is deleted. Needs server-pushed revocation (M4).
- **The collab server must never decide permissions** (ADR 1). It asks the backend over an internal channel that the public proxy does not expose.
- **The collab DB role must stay least-privilege:** collab tables, plus a read of `documents(id, workspace_id, deleted_at)` only.
- **Rich text is an injection surface:** paste, link `href`s, image sources. The ProseMirror schema is the allow-list. Links are restricted to `http`, `https` and `mailto`. Images are attachment ids, never arbitrary URLs.
- **Unbounded growth:** the Yjs update log needs compaction (ADR 4), plus per-document size limits and per-workspace attachment quotas.
- **IDOR:** every document query is filtered by `workspace_id` from the membership; non-members always get 404.

### 1.6 Dependencies between future phases

```mermaid
flowchart LR
  P4[4 Documents<br/>tree · permissions · Yjs editor · attachments · templates]
  P5[5 Collaboration<br/>presence · cursors · multi-instance · convergence]
  P6[6 Offline<br/>IndexedDB · SW · outbox]
  P7[7 History & comments]
  P8[8 Projects & tasks]
  P9[9 Notifications & search]
  P4 --> P5 --> P6
  P4 --> P7
  P5 --> P7
  P4 --> P8
  P7 --> P9
  P8 --> P9
```

Phase 4 is the critical path: everything after it needs documents, the access policy and the Yjs persistence layer.

---

## 2. Architecture decisions for owner approval

### Decision A — Store document content as Yjs from day one (recommended)

| | **A1 (recommended): Yjs + Hocuspocus persistence in Phase 4** | A2 (original): REST-saved ProseMirror JSON in Phase 4, Yjs in Phase 5 |
|---|---|---|
| Content format | One format forever (Yjs state + update log, ADR 4) | JSON now, migration to Yjs later |
| Throwaway work | None | Save endpoint, debounce, version-conflict UI, JSON→Yjs migration |
| Phase 4 risk | Collab server persistence and auth land earlier | Lower now, higher in Phase 5 |
| Offline (Phase 6) | `y-indexeddb` plugs straight in | Rework again |

With A1, Phase 4 delivers the collaboration **foundation**: a single collab instance, authenticated rooms, durable persistence, the `persisted` acknowledgement, and read-only for viewers. Two people editing at once already merges correctly, because that is how Yjs works. **Phase 5 keeps** what makes collaboration a product: presence and cursors (*in the end built early, in M6*), Redis fan-out across instances, convergence and chaos test suites, and load testing. This is a deviation from the Phase 0 milestone table and needs your approval.

### Decision B — One document tree

A single `documents` table forms the tree (`parent_id`), so pages nest inside pages, Notion-style. **No separate `folders` table.** A page with children *is* the folder, which gives one ordering, one permission path and one trash. `projects`/`project_documents` remain Phase 8.

### Decision C — Private documents and workspace admins (open question #1)

Approved, as proposed in ARCHITECTURE §3:
- **PRIVATE** documents are readable only by their owner and explicit grantees.
- Workspace **OWNER/ADMIN cannot read** them.
- OWNER/ADMIN **can** see that they exist in a "private documents" admin list (title and owner only), **transfer** their ownership and **delete** them. Both actions are audited.
- When a member leaves or is removed, their private documents are **kept** and listed for admins to transfer or delete. Nothing is auto-deleted.

**Safeguard (owner requirement):** workspace OWNER/ADMIN must **never** be able to read a private document's content, through **any** path. Concretely:
- the access policy returns no read access for them (M1 policy tests assert it for every combination);
- the REST API exposes only title, icon, owner and timestamps in the admin list, never the body (M3);
- the collab authorize endpoint refuses them, so they can't open the room (M4);
- template, duplicate and attachment paths require read access on the source (M7, M8);
- transfer and delete never return content.

Each path has a dedicated test asserting the refusal.

### Decision D — Collab ↔ backend trust

- **Client → collab:** the access token in the Hocuspocus auth message. Collab verifies the RS256 signature and expiry against the cached JWKS, using Node's built-in `crypto` (no new JWT library).
- **Collab → backend:** `POST /internal/collab/authorize` with a **service token** (`COLLAB_SERVICE_TOKEN`, 32+ random bytes, constant-time compare, required in prod by `ProductionSecretsGuard`). `/internal/**` is **not** under `/api`, so the Next proxy cannot reach it; Spring also restricts it to a separate filter chain. The backend re-validates the user's token (session active, token version) and returns the effective permission.
- **Revocation:** the backend publishes `{documentId | workspaceId | userId | sessionId}` events on Redis `collab:revocations` after commit. Collab re-authorizes the affected connections and closes those that lost access.

### Decision E — Dependencies (minimal, justified)

| Package | Where | Why |
|---|---|---|
| `@tiptap/core`, `@tiptap/pm`, `@tiptap/react`, `@tiptap/starter-kit`, `@tiptap/extension-collaboration`, `@tiptap/extension-link`, `@tiptap/extension-placeholder`, `@tiptap/extension-task-list`, `@tiptap/extension-task-item`, `@tiptap/extension-image` (or a custom node) | web; `@tiptap/core` + extensions in `packages/shared` | Editor named in the architecture; a shared schema prevents drift (ARCHITECTURE §1) |
| `yjs`, `@hocuspocus/provider` | web | Client side of the existing collab server |
| `y-prosemirror` | collab (M8) | Initialise documents from template JSON on the server |
| *(none)* | backend | Magic-byte checks hand-written for the small allow-list; no Apache Tika |

No new backend libraries. Versions are pinned like the existing ones.

### Decision F — Scope boundaries

**In Phase 4:** document tree, metadata API, access policy, member grants, collab authentication and persistence, editor, attachments (images and PDF), templates, trash, recent documents, audit.

**Not in Phase 4:**
- multi-instance fan-out (Phase 5); *presence and cursors were planned for Phase 5 too, but M6 built them with the editor, with owner approval (see M6 as built);*
- IndexedDB and service worker (Phase 6);
- revisions and comments (7);
- full-text search (9);
- **public share links** (proposed for Phase 7 together with comment-level access);
- import/export.

**Offline-first hooks added now so Phase 6 needs no API change:**
- document ids may be **client-generated UUIDv7**, and create is idempotent;
- ~~every mutating request accepts an `Idempotency-Key`~~ — *not built; corrected in M9 (owner decision C1): each retryable endpoint is idempotent in its own way (client-generated ids, versions, state checks, upserts), documented in API_DOCUMENTATION.md "Retries and idempotency" and tested;*
- the Yjs-only content model.

---

## 3. Milestones

Order follows dependency and value: schema → API → permissions → collaboration → UI → editor → attachments → templates → QA. Each milestone is committed separately with all tests green, as in Phase 3.

### M1 — Document schema and domain model

1. **Objective:** a database and domain model that enforce the document invariants on their own.
2. **Features:** none user-visible.
3. **Backend:** `document` module (`domain`, `repository`); entities `Document` and `DocumentPermission`; enums `DocumentVisibility {PRIVATE, WORKSPACE}` and `DocumentAccess {NONE, VIEW, COMMENT, EDIT, MANAGE}`; `DocumentAccessPolicy`, a pure function (workspace role × visibility × ownership × explicit grant × document state → access); ordering helper (server-computed fractional keys).
4. **Frontend:** none.
5. **Database:** `V8__documents.sql`:
   - **`documents`:**
     - columns: id (UUID, client-suppliable), workspace_id, parent_id null (self FK, same workspace enforced), title (≤ 200, default ''), icon_emoji, owner_id, created_by, last_editor_id, visibility, is_template, position (text), created_at, updated_at, deleted_at, deleted_by, purge_after, version;
     - indexes: (workspace_id, parent_id, position) where deleted_at is null; (workspace_id, updated_at desc); (workspace_id, deleted_at) where deleted_at is not null;
     - CHECKs: a parent is not self; template and trash rules.
   - **`document_permissions`:** document_id, user_id, access (VIEW/COMMENT/EDIT), granted_by, granted_at; PK(document_id, user_id).
   - **`document_snapshots`, `document_updates`:** as in DATABASE.md.
   - **Grants:** `syncspace_collab` gets SELECT, INSERT, UPDATE and DELETE on the two collab tables, and column-level SELECT on `documents(id, workspace_id, deleted_at)`. `syncspace_app` gets no write access to collab tables except DELETE for the purge.
   - **Cycle prevention:** moves are validated in the service under a workspace-scoped advisory lock, plus a depth limit of 10; a recursive CTE check is tested.
6. **API contracts:** none yet.
7. **Security:** non-members can never resolve a document (the policy returns NONE, surfaced as 404); a parent must be in the same workspace (composite FK); collab role grants tested as the collab role.
8. **Unit and integration tests:**
   - `DocumentAccessPolicyTest`: exhaustive matrix of 4 roles × 2 visibilities × owner/not × 4 grant levels × deleted/not, compared against an explicit allow-list (the M1 Phase 3 pattern).
   - `DocumentSchemaIntegrationTest`, using raw SQL as each role: cross-workspace parent rejected, self-parent rejected, collab role cannot read titles or write `documents`, app role cannot touch the snapshot state.
   - `MigrationUpgradeIntegrationTest` extended to V8 with Phase 3 data.
9. **E2E:** none.
10. **Definition of done:** `mvnw verify` green; DATABASE.md updated; Decisions B and C reflected in ARCHITECTURE §3.

**M1 as built (2026-12-11):** the schema and policy follow the plan, with these refinements:
- **Stricter than planned:**
  - the app role has **no** privileges on the Yjs tables, not even DELETE; purges reach them through ON DELETE CASCADE;
  - grants reference `workspace_memberships`, so they exist only for members and vanish with the membership (the M3 cleanup hook becomes unnecessary);
  - ids are checked to be UUIDv7 in the database.
- **Added for M2:**
  - `trash_root_id`, so a restore brings back exactly the batch that was trashed;
  - positions use `COLLATE "C"`, so SQL order equals Java order.
- **Policy choices M2/M3 build on:**
  - MANAGE (share, change visibility, trash) belongs to the owner, and to workspace OWNER/ADMIN on WORKSPACE documents; an EDITOR edits others' workspace documents but doesn't manage them;
  - grants only raise access; restricting means making the document PRIVATE;
  - a workspace VIEWER is capped at COMMENT everywhere, even on documents they own;
  - ownership can be transferred only to a non-VIEWER member.

### M2 — Document metadata API and tree

1. **Objective:** create, organise and trash documents through the API.
2. **Features:** create (root or child, optional template; template content in M8), get, list children (lazy tree), breadcrumb path, rename and set icon, move and reorder, trash and restore (30 days), permanent delete from trash, recent documents, purge job.
3. **Backend:** `DocumentService` and `DocumentController`. Every method runs `WorkspaceAccess` (VIEW) then the `DocumentAccessPolicy` inside the transaction. Additional pieces:
   - optimistic `version` on metadata updates;
   - trash cascades to descendants (one `deleted_at` batch; restore restores the batch);
   - `DocumentMaintenance` purges after `purge_after`, including collab state and later attachments;
   - workspace purge cascades;
   - audit `document.created / renamed / moved / trashed / restored / purged`;
   - rate limit `document-create-user`.
4. **Frontend:** API client and hooks only (`lib/documents`).
5. **Database:** none beyond V8, unless `V9__document_recent.sql` (`document_visits(user_id, document_id, visited_at)`) is chosen for "recent"; alternatively, recent = `updated_at` plus `last_editor_id`. **Proposed: `document_visits`**, upserted when a document is opened, capped at 50 per user.
6. **API contracts** (all under `/api/v1/workspaces/{id}`, bearer token, RFC 9457 errors):

   | Method | Path | Notes |
   |---|---|---|
   | POST | `/documents` | `{id?, parentId?, title?, visibility?, templateId?}` → 201 `DocumentDetail`. A repeated `id` with the same body → 200 (idempotent). |
   | GET | `/documents?parentId=&cursor=&limit=` | Children the caller can see, by position; `hasChildren` per item |
   | GET | `/documents/{docId}` | `DocumentDetail`: metadata, `access`, `path[]` (ancestors the caller can see) |
   | PATCH | `/documents/{docId}` | `{title?, iconEmoji?, version}`; 409 `VERSION_CONFLICT` |
   | POST | `/documents/{docId}/move` | `{parentId?, afterId?, beforeId?, version}`; 400 `DOCUMENT_CYCLE`, `DEPTH_LIMIT` |
   | POST | `/documents/{docId}/trash` · `/restore` | Trash cascades to children |
   | DELETE | `/documents/{docId}` | Only from trash; owner or MANAGE |
   | GET | `/documents/trash` · `/documents/recent` | Paged |

   New error codes: `DOCUMENT_NOT_FOUND`, `DOCUMENT_CYCLE`, `DOCUMENT_DEPTH_LIMIT`, `DOCUMENT_IN_TRASH`, `PARENT_NOT_FOUND`.
7. **Security:** a child is never visible through its parent when its own access is NONE; `path` omits ancestors the caller cannot see; uniform 404 for non-members and NONE; moving requires EDIT on the document, the source parent and the target parent; trash restore keeps the original visibility.
8. **Unit and integration tests:**
   - per-endpoint role matrix;
   - cross-workspace and IDOR swap matrix (as in Phase 3 M2);
   - idempotent create;
   - move cycle and depth;
   - concurrent reorder under the lock;
   - trash/restore cascade;
   - purge, including the workspace purge cascade;
   - version conflicts;
   - audit rows and redaction.
9. **E2E:** none (no UI yet).
10. **Definition of done:** OpenAPI and `api-types` regenerated; API_DOCUMENTATION has a Documents section; `mvnw verify` green.

**M2 as built (2026-12-11):** as planned, with these refinements:
- **Recent** uses `V9__document_visits.sql` (the proposed option), with FKs to the document and to the membership so visits vanish with either.
- **Idempotent create** keys on the id alone: the same user repeating a create in the same workspace gets 200 with the page's current state, whatever the body. A retry after an offline rename then doesn't fail; any other use of the id is 409 `DOCUMENT_ID_CONFLICT`. Ids must be UUIDv7.
- **Top-level pages** need OWNER/ADMIN/EDITOR (`DocumentAccessPolicy.canCreateAtRoot`); a VIEWER can't create pages, consistent with the COMMENT cap.
- **Audit:** `document.updated {fields}` instead of `renamed` (covers icon changes), plus `document.action_denied`. No titles in any metadata, and document targets get no label in the history.
- **Restore** falls back to the top level when the old parent is still trashed, gone, or the depth limit would be exceeded.
- **Trash list** shows a trashed batch once, as its top page, but a private page inside someone else's trashed page is listed on its own for its owner.
- **`templateId` is not accepted yet** (M8).
- The rate limit is 600 creates/hour per user. The limit applies only to new pages, so retries never count.

### M3 — Document permissions and sharing (members)

1. **Objective:** private documents and per-member access.
2. **Features:** visibility toggle (PRIVATE ↔ WORKSPACE); grant, change and revoke member access (VIEW / COMMENT / EDIT); effective access for the caller; admin list of private documents with transfer and delete (Decision C); cleanup when a member leaves or is removed.
3. **Backend:**
   - `DocumentSharingService` with grants only to current workspace members, no self-escalation, and only MANAGE (owner, or EDIT holders on WORKSPACE documents per policy) may share;
   - member removal and leave hook: delete that member's grants; their private documents are listed for admins;
   - audit `document.visibility_changed / access_granted / access_changed / access_revoked / owner_transferred`;
   - publish revocation events (used in M4).
4. **Frontend:** API and hooks.
5. **Database:** none (V8 tables).
6. **API contracts:**

   | Method | Path | Notes |
   |---|---|---|
   | GET | `/documents/{docId}/access` | `{visibility, owner, grants[{userId, access}], yourAccess}`; grants are visible to MANAGE only |
   | PUT | `/documents/{docId}/access/{userId}` | `{access}`; 400 `NOT_A_MEMBER`, 403 `FORBIDDEN` |
   | DELETE | `/documents/{docId}/access/{userId}` | |
   | PATCH | `/documents/{docId}/visibility` | `{visibility, version}` |
   | GET | `/admin/private-documents` | OWNER/ADMIN: title, owner, updatedAt; no content |
   | POST | `/documents/{docId}/transfer-owner` | `{newOwnerId, version}`; OWNER/ADMIN or the owner |

7. **Security:** on a PRIVATE document, only the owner and explicit grantees have access (no stored NONE rows: absence means none). A grant can raise a member's access up to EDIT, except that **a workspace VIEWER can be granted at most COMMENT** (proposed), so the workspace role stays meaningful. Every refusal is audited, as in Phase 3 (`document.access_denied`, capped per user).
8. **Unit and integration tests:** policy matrix extended with grants; sharing rules (non-member, self, cap by role); removal cleanup; admin private list shows no content; transfer audited; revocation events published after commit only (rolled-back transaction → no event).
9. **E2E:** none (UI in M5).
10. **Definition of done:** ARCHITECTURE §3 rewritten to match the implementation; `mvnw verify` green.

**M3 as built (2026-12-11):** as planned, with these refinements:
- **Admin self-transfer blocked (security finding).** The M1 policy let a workspace OWNER/ADMIN transfer someone else's PRIVATE page to themselves, which would have given them read access and broken decision C. `canTransferOwnership` now refuses it; admins can still transfer to another member or delete.
- **Going PRIVATE keeps only the owner's grants.** Grants last set by someone else, such as an admin while the page was open, are removed, so "private" means the owner and the people the owner chose (`grantsRemoved` in the audit).
- **Paths.** The admin list lives at `GET /documents/private` under the workspace, not a separate `/admin` path.
- **Error codes.** `CANNOT_GRANT_SELF`, `CANNOT_GRANT_OWNER`, `INVALID_GRANT`, `GRANT_EXCEEDS_ROLE`, `GRANT_LIMIT_REACHED` (200 per page), `ALREADY_OWNER` and `NEW_OWNER_CANNOT_EDIT` sit alongside `NOT_A_MEMBER`.
- **Transfer.** It takes an optional `previousOwnerAccess`, so an owner can hand a page on and stay on it.
- **Departures.** `member.left` / `member.removed` record `documentGrantsRemoved` and `privateDocumentsKept`. Pages are never deleted on departure; someone invited back owns their pages again.
- **Revocation.** `RevocationPublisher` (planned for M4) was built now for grant, document, member and workspace events. The collab subscriber, and session and token-version events, remain in M4.
- **Locking.** Sharing changes take the document row lock; refusals are audited as `document.action_denied` (no separate `document.access_denied`).

### M4 — Collaboration foundation: authentication, persistence, revocation

1. **Objective:** durable, authorised Yjs rooms. Single instance; multi-instance is Phase 5.
2. **Features:** connect to a document room with an access token; load and save content; `persisted` acknowledgement; read-only connections for VIEW and COMMENT; connections closed on revocation; size limits.
3. **Backend and collab server:**
   - **Backend** `collab` module: `CollabInternalController` (`POST /internal/collab/authorize {documentId, accessToken}` → `{access, userId, workspaceId, sessionId}`) in a separate `SecurityFilterChain` that requires the service token;
   - `RevocationPublisher` (Redis, after commit), fired on grant/visibility/trash/member/session/token-version changes;
   - `COLLAB_SERVICE_TOKEN` added to `ProductionSecretsGuard`.
   - **Collab `auth/`:** JWKS fetch and cache with rotation; RS256 verification with `crypto.verify`; `onAuthenticate` → backend authorize; `connection.readOnly` for VIEW/COMMENT.
   - **Collab `persistence/`:** Postgres extension as in ARCHITECTURE §4: append the update log (batched about 500 ms), load snapshot + tail, compaction under `pg_advisory_xact_lock`, `persisted` stateless message with the state vector after commit.
   - **Collab `extensions/`:** a revocation subscriber (ioredis) that re-authorises or closes connections; a maximum update size (1 MB) and document size (5 MB, configurable); idle unload.
   - **Collab metrics:** connections and persist latency, reusing the existing logger and health.
4. **Frontend:** none yet (M6).
5. **Database:** none (V8). Collab connects as `syncspace_collab`.
6. **API contracts:** internal only; documented in ARCHITECTURE §4, not in the public OpenAPI. WebSocket URL `wss://<collab>/` with document name `ws:{workspaceId}:doc:{documentId}`. Close codes: 4401 unauthenticated, 4403 forbidden, 4404 not found, 4413 too large.
7. **Security:**
   - service token never in the browser;
   - `/internal` unreachable through the Next proxy (tested);
   - a token for workspace A cannot open a document in workspace B (the room name is checked against the backend answer);
   - read-only connections' updates are dropped server-side;
   - revocation closes within about 1 s;
   - a revoked or expired session cannot reconnect;
   - no document content in logs.
8. **Unit and integration tests:**
   - **Backend:** the authorize endpoint matrix (roles, visibility, grants, trashed, deleted workspace, revoked session, stale token version, wrong service token, cross-workspace room name).
   - **Collab** (Vitest against a real Postgres, added to the TypeScript CI job as a `services: postgres` container):
     - persistence round trip and restart;
     - compaction correctness and crash safety (rollback);
     - concurrent writers converge (two `Y.Doc`s through the server);
     - read-only drop;
     - the `persisted` acknowledgement arrives only after commit;
     - JWT verification (bad signature, expired, wrong issuer/audience, unknown `kid`, JWKS rotation);
     - revocation closes the connection.
9. **E2E:** none (no UI); covered by collab integration tests.
10. **Definition of done:** both suites green in CI; ARCHITECTURE §4 updated to match what was built; the collab service is part of Compose and of the Playwright `webServer` list.

**M4 as built (2026-12-11):** as planned (ARCHITECTURE §4a), with these refinements:
- **Authorize contract.** The request carries `{workspaceId, documentId, accessToken, purpose}`. Because the backend resolves the page *within* the workspace named in the room, a token for workspace A cannot open a page of workspace B.
  - The answer adds `readOnly` and `tokenExpiresAt`.
  - `purpose` separates first opens (CONNECT; refusals audited) from re-checks (RECHECK; not audited).
- **Revocation events.** `SESSION` (logout, a session revoked, refresh-token reuse) and `USER` (password change or reset) are new. Session and token-version changes are now pushed, not only noticed at the next check.
- **Authorization races** (owner requirement):
  - Messages wait for an in-flight check, and a closed session refuses everything after it.
  - An answer that an event may have overtaken is discarded and asked again.
  - Event and connect checks fail closed; only the periodic sweep fails open.

  Mutation-tested: either guard removed, the race tests fail.
- **Acknowledgement.** The `persisted` message carries a Yjs *snapshot* (state vector plus delete set), not only the state vector: deletions do not advance the state vector, so it would report a deletion saved before it is.
- **Failed stores.** They are kept in memory and retried with backoff, without waiting for another edit. A load failure refuses the client instead of serving an empty document.
- **Re-invited members** (owner decision on the M3 question): a former member invited back with the same account owns their earlier pages again. Their old grants are not restored; access follows only current membership and grants. This is tested in `CollabAuthorizeIntegrationTest`.
- **Deviations.**
  - The collab integration suite runs in the e2e CI job, after the backend has applied the schema with Flyway, rather than in a separate `services: postgres` container that would need the schema duplicated.
  - Compose still holds infrastructure only (Postgres, Redis, Mailpit, MinIO). The backend, web and collab run as processes, as before; their containers come in Phase 11.
  - The Playwright `webServer` list now starts collab, and `e2e/tests/collab.spec.ts` exercises it against the real backend.
  - Idle documents are unloaded by Hocuspocus once their last connection closes and the final store has run.
- **Security review: Redis outage** (owner request, before approval). Without it, a revoked editor could keep writing, and be acknowledged, for up to 60 s while Redis was down. A half-open connection, or a single failed publish, went unnoticed entirely. Now:
  - the backend heartbeat carries a failure count;
  - a write lease (3 s) makes writes fail closed whenever delivery can't be trusted;
  - readers are re-checked every 10 s (fail-open).

  Trade-off documented in ARCHITECTURE §4a: in that state, writers need the backend. Tested with a cut/blackhole proxy and mutation-checked.

### M5 — Document tree, trash and sharing UI

1. **Objective:** users can organise and share documents.
2. **Features:**
   - workspace sidebar section "Documents" with a lazy tree (expand, collapse, create child, rename, move by drag and drop **and** a keyboard/menu alternative "Move to…", trash);
   - documents index page (replaces the placeholder) with recent and all-root lists;
   - trash page with restore, permanent delete and the days-left indicator;
   - share dialog (visibility, member grants, your access);
   - "Private documents" admin page;
   - breadcrumbs extended with the document path;
   - audit labels for `document.*`.
3. **Backend:** none, except fixes found.
4. **Frontend:** components in `components/documents/`; tree state in TanStack Query (per-parent queries, optimistic moves with rollback on 409); role- and access-aware actions (actions hidden or disabled exactly as the API decides, as in M7); accessible tree (`role="tree"`, `treeitem`, `aria-expanded`, arrow-key navigation).
5. **Database:** none.
6. **API contracts:** consumes M2/M3.
7. **Security:** titles rendered as text (no HTML); share dialog lists only current members; errors shown as returned (no client-side guessing).
8. **Unit and integration tests:** component tests with the real providers and a mocked API (Phase 3 M7 pattern): tree expand and lazy load, optimistic move and rollback, keyboard navigation, share dialog by role, trash flows, admin private list.
9. **E2E** (Playwright, real stack):
   - create a nested structure, move, reorder, reload persists;
   - trash cascades and restore;
   - private document invisible to another member, then shared with VIEW;
   - viewer cannot create;
   - admin sees the private document's title but cannot open it, then transfers ownership;
   - removed member's private documents appear for the admin;
   - responsive tree in the mobile drawer.
10. **Definition of done:** all suites green; screenshots of the tree and share dialog in PROGRESS.

**M5 as built (2026-12-12):** as planned, with these notes:
- The sidebar section is called **Pages** (matching the UI copy); the route stays `/w/[slug]/documents`. A page lives at `/w/[slug]/d/[docId]`.
- Reordering without a mouse: **Move up/down** in the page's menu, next to **Move to…**.
- No backend change was needed. One web bug found and fixed: back-to-back moves sent a stale version (see PROGRESS).
- Phones show only the current breadcrumb (existing shell behaviour); the full path shows from `sm` up.
- Screenshots in `docs/screenshots/`.

### M6 — Collaborative editor

1. **Objective:** write and format documents; content persists through the collab server.
2. **Features:**
   - document page `/w/[slug]/d/[docId]`: title (REST, M2) and body (Yjs);
   - TipTap with headings, bold/italic/strike/code, lists, task list, quote, code block, horizontal rule and links (`http`, `https`, `mailto` only);
   - keyboard shortcuts and a toolbar;
   - empty-document placeholder;
   - save status from `persisted` (`Connecting · Saving · Saved · Reconnecting · Sync failed`, the subset of ARCHITECTURE §5 that applies online);
   - read-only mode with a banner for VIEW/COMMENT;
   - "you lost access" state when the server closes the room;
   - unsaved-changes guard on sign-out.
3. **Backend:** none.
4. **Frontend and shared:**
   - `packages/shared/editor`: the **single extension list and schema**, used by web now and by collab in M8;
   - `HocuspocusProvider` with an access-token callback that refreshes through the existing `refreshSession()` (one in-flight refresh, Web Locks);
   - `next/dynamic` loading of the editor bundle to keep other routes light.
5. **Database:** none.
6. **API contracts:** WebSocket as in M4; `NEXT_PUBLIC_COLLAB_URL`.
7. **Security:**
   - paste goes through the schema (unknown nodes and attributes dropped);
   - link `href` sanitised on input and render, with `rel="noopener noreferrer nofollow"` and `target=_blank`;
   - no `dangerouslySetInnerHTML`;
   - the token is sent in the auth message, never in the URL;
   - CSP updated with `connect-src` for the collab origin only.
8. **Unit and integration tests:**
   - shared schema round trip (JSON → Yjs → JSON is identical; guards against drift, ARCHITECTURE risk table);
   - link sanitiser;
   - status state machine;
   - token refresh during a long session;
   - read-only rendering.
9. **E2E:**
   - type and format, reload, content persists (database as the source);
   - two browser contexts editing the same document converge;
   - viewer is read-only (typing has no effect and the server drops it);
   - access revoked while open → "lost access", content no longer updates;
   - network drop then reconnect → "Saved" only after the `persisted` acknowledgement (route-level WebSocket interruption, real server);
   - restart the collab server mid-session → content intact.
10. **Definition of done:** all suites green; keyboard and screen reader pass on the editor toolbar; ARCHITECTURE §4/§5 statuses match.

**M6 as built (2026-12-12):** as planned, with these refinements:
- **Dependencies beyond Decision E's list**, each needed for a requested feature or by TipTap 3's package layout (versions pinned):
  - `@tiptap/extension-text-style`, `@tiptap/extension-highlight`, `@tiptap/extension-text-align` (text colour, highlight, alignment);
  - `@tiptap/extension-collaboration-caret` (live cursors and selections);
  - `@tiptap/extension-list` and `@tiptap/extensions` (TipTap 3 ships the task list and the placeholder there, not in the packages named in Decision E);
  - `@tiptap/y-tiptap` (the required peer of the collaboration extensions), `y-protocols` (deduplicated to one version);
  - `@tiptap/extension-code-block` as a direct dependency of `packages/shared` (added by the security review for `SafeCodeBlock`; already installed through StarterKit, same version).

  Underline and link are part of StarterKit 3; the link extension is replaced by `SafeLink`, and StarterKit's code block by `SafeCodeBlock`.
- **Safe code block** (security review): content from other clients arrives through Yjs without being parsed, and the code block's `language` attribute became `class="language-…"` unchecked, so a modified client could add any app CSS class to other people's view. `SafeCodeBlock` accepts only a short identifier (`/^[a-z0-9][a-z0-9+#._-]{0,31}$/i`) when parsing and when rendering. A shared test renders every node and mark attribute in the schema with hostile values and allows only known-safe `style`, `class` and `href` values, and no event handlers or `src`.
- **Richer formatting than item 2 listed:** underline, text and highlight colours, text alignment, H1–H3, a contextual toolbar on selection and a `/` menu. Colours are a fixed palette stored by name (`data-text-color`, `data-color`), never as CSS, so stored content can't carry styles.
- **Presence is stamped by the server** (planned for later): the collab server rewrites awareness (verified user id, validated colour and cursor, nothing else) and stops one connection from overwriting another's entries. Names and avatars come from the member list.
- **Presence validation and limits** (security review): a cursor is kept only if it is `null` or exactly `{anchor, head}` of well-formed Yjs relative positions, at most 1 KB (`isCaretCursor` in `packages/shared/src/presence.ts`). Receiving editors decode cursors without guarding, so a malformed one, publishable by any member including readers, broke their editor: remote changes stopped appearing and their next edit overwrote others' work. The web session also nulls any invalid peer cursor before the editor sees it. One connection may introduce at most 4 awareness client ids per page (`MAX_CLIENTS_PER_CONNECTION`).
- **COMMENT is read-only** until comments exist (Phase 6), with its own notice.
- **No CSP exists in the app yet**, so item 7's "CSP updated with `connect-src`" has nothing to update. A site-wide CSP is Phase 10's (PROGRESS, Phase 2 notes); the collab origin must be in its `connect-src`.
- **The page title** is edited in place on the page for EDIT and OWNER (REST, with the page's version); readers see plain text.
- **Unsaved changes** are guarded on sign-out (confirmation) and on closing the tab (`beforeunload`), since there is no local persistence yet. Both count only changes that can still be saved.
- **Pending changes survive in-app navigation** (security review): leaving a page fires no `beforeunload`, and destroying its session would drop unconfirmed changes silently. The editor calls `CollabSession.release()` on unmount: with nothing pending the session is destroyed at once; otherwise it stays connected in the background (its presence cleared) until the server confirms the changes or they become unsaveable, and the sign-out and leave-page guards still count it. Background sessions live only in the tab's memory.
- **Honest save status** (security review): changes that will never be saved (refused as too large, or made just before a downgrade to view only) show "Not saved" with the reason and "won't be" (status `cannot-save`), never "still retrying"; the lost-access page states how many changes were not saved.
- **Hung handshakes:** a connection that hasn't authenticated and synced within 15 s is dropped and retried (found by the restart e2e test).
- **Restart test:** the e2e test runs its own collab server on port 1235 (same backend, Postgres and Redis), routes the page's socket to it, and stops and starts it mid-session.

### M7 — Attachments (images and PDF)

1. **Objective:** images in documents and file attachments, stored privately.
2. **Features:** upload by toolbar, paste or drop; inline images (node stores the `attachmentId`, the URL is resolved per view); PDF attachment blocks with download; upload progress; size and type errors; workspace storage usage on the settings page.
3. **Backend:**
   - `file` module extended:
     - `AttachmentService` reuses the `storage_uploads` presign → confirm pipeline (PUT with signed type and length, like avatars);
     - confirmation re-reads the object and checks magic bytes for PNG/JPEG/WebP/GIF/PDF, plus a decode check for images (`ImageInspector`);
     - object key `ws/{workspaceId}/att/{uuid}`;
     - `GET /attachments/{id}/url` → presigned GET for 5 minutes (`inline` for images, `attachment` for PDF);
   - access = the parent document's VIEW;
   - document trash/purge → attachment soft delete/purge, objects deleted by the sweep;
   - per-workspace quota (proposed 1 GB) and per-file limit (10 MB);
   - audit `attachment.uploaded / deleted`.
4. **Frontend:** image node and attachment block (custom TipTap nodes in shared), upload hook with progress, alt text editing.
5. **Database:** `V9__attachments.sql` (or V10 if `document_visits` takes V9):
   - `attachments(id, workspace_id, document_id, uploader_id, object_key, filename, mime_type, size_bytes, sha256, status, created_at, deleted_at)`;
   - `ALTER` of the `storage_uploads` purpose and type CHECKs to add `DOCUMENT_ATTACHMENT` and `application/pdf`, `image/gif` (new migration; V5 untouched);
   - a quota usage view or counter.
6. **API contracts:**

   | Method | Path | Notes |
   |---|---|---|
   | POST | `/documents/{docId}/attachments/uploads` | `{filename, contentType, size}` → `{uploadId, url, method, headers, expiresAt}`; 413 `QUOTA_EXCEEDED` / `FILE_TOO_LARGE` |
   | POST | `/documents/{docId}/attachments/uploads/{uploadId}/confirm` | → `Attachment`; 400 `INVALID_FILE` |
   | GET | `/attachments/{attId}/url` | → `{url, expiresAt}` |
   | DELETE | `/attachments/{attId}` | EDIT on the document |

7. **Security:**
   - private bucket;
   - content type from bytes, not from the declaration;
   - SVG and HTML **not** allowed;
   - `Content-Disposition` forced for non-images;
   - filenames sanitised and never used in keys;
   - URLs short-lived and fetched only after an access check;
   - an attachment id from another document or workspace → 404;
   - sweep of unconfirmed uploads (existing job);
   - accepted risk: a presigned GET works for whoever holds it for 5 minutes (as with avatars).
8. **Unit and integration tests:** magic-byte table (spoofed types rejected: an HTML file renamed `.png`, a polyglot); quota and limits; access matrix; cross-document id; purge deletes objects (MinIO Testcontainer, as for avatars).
9. **E2E:** paste an image → visible after reload and to a second user; viewer can view but not upload; spoofed file rejected with a clear message; trash the document → the attachment URL stops resolving.
10. **Definition of done:** suites green; storage usage shown; DATABASE and API docs updated.

**M7 as built (2026-12-12).** Where the M7 request differed from this plan, the request was followed. Each difference is listed here:
- **No GIF.** The request allows PNG, JPEG/JPG, WebP and PDF only, so GIF is refused like SVG and HTML.
- **Links last 60 s, not 5 min.** Every link is issued only after a fresh access check. Revocation, trash and deletion stop new links at once; a link already issued keeps working until it expires (at most 60 s). Closing that gap completely would need the backend to stream every file, which was not done.
- **PDF preview.** "Open" shows the PDF in a new tab on the storage origin; it is never embedded in the app. Download forces `Content-Disposition: attachment`. In production, storage needs its own origin (documented in API_DOCUMENTATION).
- **Schema.** V10 (V9 is `document_visits`). Rows are hard-deleted, with a trigger-fed `storage_deletions` queue, instead of a `status`/`deleted_at` soft delete. Every path that removes rows (deleting a file, a page purge, a workspace purge, FK cascades) queues its objects in the same transaction. Usage is computed by a query under an advisory lock (no counter), and pending uploads count toward it.
- **Code location and URLs.** The service lives in `document.attachment`, next to the access policy it depends on. File checks (`AttachmentInspector`, `FileNames`) are in `file.attachment`. URLs are scoped to the page (`/documents/{docId}/attachments/{attId}/url`), not global `/attachments/{id}`, so a page's access is checked on every call. As a result, an image copied into another page shows as unavailable there; M8 duplication will copy attachments.
- **Additions.**
  - A Files section on each page: list, open, download, delete with confirmation, upload and drop.
  - Image width (25/50/75/100%) and alignment.
  - 413 `QUOTA_EXCEEDED` and 409 `TOO_MANY_ATTACHMENTS` (500 per page).
  - Large images (up to 8192 px a side) are decoded with subsampling, so memory use stays bounded.
  - File names are kept out of the audit log: on private pages they are content, and admins can read the log.
- **Not done.** No malware scanning, no PDF content inspection, no EXIF stripping or re-encoding, no thumbnails. Server-side Yjs schema validation remains M8.

**M7 review (2026-12-12).** Two High findings fixed, no plan change: confirm now stores the validated bytes under a new server-written key (the presigned PUT could replace the checked object until it expired), and decoding is limited to a few uploads at once per server (`CheckGate`). Upload keys are queued for deletion once their URL has expired. For M8: duplication must copy attachment objects to new keys and rows (keys are never shared, so deleting one page's file can't delete another's); the server-side schema should accept `image` (`attachmentId` UUID, `alt` ≤ 500 plain characters, `width` ∈ 25/50/75/100, `align` ∈ left/center/right) and `fileAttachment` (`attachmentId` UUID) with exactly these attributes, matching `packages/shared/src/editor/attachments.ts`.

### M8 — Templates, duplication and server-side schema validation

1. **Objective:** start documents from structure, not a blank page; and make the collab server, not the clients, the guarantee that stored and relayed content fits the shared editor schema (added to M8's scope 2026-12-12, after the M6 security review).
2. **Features:** built-in templates (Meeting notes, Project brief, Decision record, Weekly plan) defined as ProseMirror JSON in `packages/shared`; "Save as template" (workspace templates, `is_template`); "New from template"; "Duplicate" (title "Copy of …").
3. **Backend:**
   - create with `templateId` or `duplicateOf` records the `content_source` on the new document;
   - template management (list, rename, delete; EDITOR+ create, ADMIN+ delete others');
   - audit `document.created` with its source.
4. **Collab:** on the first load of a document with **no snapshot** and a `content_source`:
   - a built-in template's JSON is converted to Yjs with `y-prosemirror` and the shared schema;
   - a workspace template or duplicate has its source snapshot and updates merged into a new state;
   - this happens **once, server-side, under the document's advisory lock**, so two first openers cannot both initialise it.

   **Server-side schema validation** (owner-approved 2026-12-12). Today the server checks size and access but not content, so a modified client can write anything into the Yjs document; honest editors then drop what they don't know, and the web editor re-checks attributes only when rendering. In M8:
   - the collaboration server validates every incoming document update against the shared editor schema (`documentExtensions()` from `@syncspace/shared/editor`, the same list the web editor uses) **before** it is applied to the room's document, persisted or broadcast;
   - unknown or unsupported node types and marks are rejected safely: the update is not applied, nothing is stored or relayed, and the server stays up;
   - invalid attributes (outside the schema's allowed values: link `href` failing `safeHref`, colours outside the palettes, alignment, heading level, code block language, list `start`, task `checked`) and malformed content (text in the wrong places, elements under the wrong parent, other Yjs types in the page fragment) cannot be persisted or broadcast to other collaborators;
   - validation must not break legitimate concurrent Yjs updates: it checks what an update introduces (element names, marks, attributes, where elements are placed) rather than requiring every intermediate merged state to satisfy ProseMirror's content expressions, which concurrent valid edits can temporarily violate and which the editor already normalises;
   - an invalid update never receives a successful persistence acknowledgement (`persisted` must not cover it); the connection is closed with a dedicated reason (proposed `invalid-content`), which the web client treats as terminal and reports as "Not saved", never as still retrying;
   - rejections are counted in metrics and logged without document content.
5. **Database:** `ALTER TABLE documents ADD content_source_type, content_source_id` (new migration).
6. **API contracts:** `GET /templates` (built-in + workspace); `POST /documents` with `templateId` or `duplicateOf`; `POST /documents/{docId}/template` (save as template) and `DELETE` (unmark).
7. **Security:** duplicating needs VIEW on the source and create rights in the target parent; a private document's template is visible only to those with access; built-in template JSON validated against the schema at build time; every client update validated against the schema on the server (item 4).
8. **Unit and integration tests:** shared template validation; collab first-load initialisation (idempotent under concurrency, source with attachments keeps references, a private source refused); backend access matrix. For schema validation, with raw Yjs clients that bypass the web editor's client-side checks:
   - malicious updates: unknown node types (`script`, `iframe`, `img` before M7's image node), unknown marks, `javascript:` and other unsafe link targets, CSS or class injection through any attribute, oversized or non-string attribute values, extra Yjs types in the page fragment;
   - malformed updates: text directly under the fragment, nodes under the wrong parent, truncated or corrupt update bytes;
   - for each: the update is not applied, not persisted (database checked) and not relayed (a second client checked), and no `persisted` acknowledgement covers it;
   - legitimate concurrent edits from two or more clients (including concurrent edits in the same list and same paragraph, and offline edits merged on reconnect) are all accepted, stored once and converge;
   - unit tests for the validator against every node, mark and attribute in the schema, so a new extension without validation rules fails the suite.
9. **E2E:** create from a built-in template → the structure appears for two users; save as template → it appears in the picker for another member; duplicate preserves formatting and images; a raw client's invalid update leaves the page unchanged for a browser user and the raw client is told it was not saved.
10. **Definition of done:** suites green; schema validation active for every write path (client updates, templates, duplicates); docs updated (API_DOCUMENTATION close reasons, ARCHITECTURE collab section).

**M8 as built (2026-12-13).** Owner decisions taken before implementation: (1) "Save as template" makes a separate template copy and leaves the page unchanged; (2) built-in templates are identified by stable keys (`content_source_key`); (3) files are copied when the page is created, content is written at first open; (4) a copy of a PRIVATE source is PRIVATE; (5) pre-M8 content is not rewritten or revalidated automatically; (6) duplicate copies one page, without sub-pages; (7) `@tiptap/y-tiptap` 3.3.2 in collab (the binding the web editor already uses), not `y-prosemirror`. Differences from the plan above:
- **API:** save as template is `POST /documents/{docId}/save-as-template` (a new template, so no "unmark"); templates are renamed with `PATCH /documents/{id}` and deleted through the trash like pages; `GET /templates` lists built-ins and readable workspace templates. Create takes `templateKey` (built-in), `templateId` or `duplicateOf`.
- **Database:** V11 also adds `content_source_key`, `attachments.source_attachment_id` (unique per page) and `document_content_backups` (legacy pages, below).
- **Content of copies** is rebuilt, not merged: the source's state is read as ProseMirror JSON, cleaned with the content rules, its file ids pointed at the copies, and written as a new Yjs state. A raw merge would have carried over anything a pre-M8 client wrote, and the original's file ids.
- **Access at first open:** the collab server re-asks the backend (`/internal/collab/initial-content`), which re-checks the opener and whether the page's creator can still read each source. Not allowed → the page starts empty.
- **Validation** checks what each update adds (place, node, mark, attribute, value), with explicit rules for every attribute of every node and mark, including the two attachment nodes; deletions are always allowed. Close reason `invalid-content` (4422).
- **Legacy pages** are served unchanged; the first non-conforming state is kept once in `document_content_backups`, counted and logged without content; editors may delete what doesn't fit; adding to it is refused.
- **Web:** "From template" on the Pages index and "Add sub-page from template…" in the page menu (a picker with Blank, the four built-ins and readable workspace templates); "Duplicate" and "Save as template…" in the page menu; a Templates page (use, rename, trash, empty state); templates open like pages, with a Template badge and no tree actions.


**M8 review (2026-12-13).** An independent review before M9 found that the validator's idea of where a struct lands could differ from Yjs's, and fixed it without relaxing any rule (details in PROGRESS.md, "M8 — security and reliability review", and ARCHITECTURE.md §4c):
- references to clocks the server already has resolve to the server's items; a struct overlapping them must continue in the place the server's item is in; a client listed twice in one update is refused; clocks after a gap are held by Yjs and can only be superseded by checked content;
- an update is checked and applied in one synchronous step (access control applies it; Hocuspocus's own apply is then a no-op), with persistence's size limit checked just before;
- the web session removes top-level content the editor binding can't show (pre-M8 pages only) before the editor binds, so such a page can still be opened.

### M9 — Integration, end-to-end, CI and phase QA

1. **Objective:** prove Phase 4 end to end and close the gate.
2. **Features:** none new; fixes only.
3. **Work:**
   - collab added to CI e2e;
   - Playwright fixtures extended (`createDocument`, `grantAccess`, two-user editor helpers, WebSocket interruption helper);
   - full regression (Phase 2–3 specs);
   - security review: authorization matrix, collab trust boundary, sanitisation, upload validation, revocation latency;
   - performance smoke: a 5 MB document loads in under 2 s locally, compaction is bounded;
   - docs: README, PROGRESS, ARCHITECTURE §§3–5, DATABASE, API;
   - CI green on the PR.
4. **Definition of done (Phase 4 gate):**
   - every milestone verified and committed separately;
   - backend, collab, web unit/integration and Playwright suites green locally and in CI;
   - no critical or high findings open;
   - migrations V8+ upgrade cleanly from Phase 3 data;
   - Phase 2–3 behaviour unchanged (existing tests untouched and green);
   - working tree clean;
   - merged only with owner approval.

**M9 as built (2026-12-13).** Owner decisions: C1 correct the docs, no `Idempotency-Key`; C5 add `DOCUMENT` as an audit target filter; accessibility with `@axe-core/playwright` (e2e dev dependency only). No migration was needed (no V12).
- **Plan discrepancies resolved:**
  - C1: the `Idempotency-Key` header was never built; API_DOCUMENTATION.md "Retries and idempotency" now describes each endpoint's own mechanism, and `IdempotencyIntegrationTest` checks every row;
  - C2: collab was already built and its integration suite already run in the CI e2e job, so that work item was done before M9;
  - C3: presence and cursors were built in M6, not Phase 5 (decision F annotated);
  - C4: ARCHITECTURE.md marks IndexedDB/Dexie and the service worker as not built yet;
  - C5: audit `targetType=DOCUMENT` (with `targetId`: one page's history), labels and a "Files" category for `attachment.*`, and `document.created` described by its source;
  - C6: the 5 MB target equals the 5 MiB document limit, so the smoke test measures a 4.5 MB page;
  - C7: README Phase 4 section (routes, documents, collab settings, how to run collab integration and e2e, `PW_CHANNEL`).
- **Tests added:** shared e2e helpers (`support/documents.ts`, `support/storage.ts` listing MinIO with SigV4 and no new dependency); `lifecycle` (a page's whole life across backend, Postgres, MinIO and collab), `revocation` (7 access changes against open editors), `accessibility` (axe WCAG 2.1 A/AA on every Phase 4 screen and keyboard use), Phase 4 screens in `responsive`; collab `consistency` and `performance`; backend authorization matrix (18 endpoints × 6 actors on a private page), idempotency, tree performance (1,000 pages), audit DOCUMENT filter.
- **Bugs found and fixed:**
  - after "sign out other sessions" or a password change, an open editor stayed "Reconnecting" forever: the provider doesn't reconnect a document the server closed; the session now re-sends a refreshed token on the same socket and signs out if that fails;
  - a client whose acknowledgement was lost kept showing unsaved changes until it typed again: the server now sends the latest acknowledgement on connect;
  - accessibility: the workspace switcher's and account menu's names didn't contain their visible text (WCAG 2.5.3), menus hid focusable content with `aria-hidden` (now non-modal), dialogs opened from state returned focus to `<body>` (now to the opener, or the menu's button), and the visibility radios dropped keyboard focus while saving;
  - on phones, the Pages index's "Recently opened" grid (and the template grids) grew wider than the screen with a long title.
- **Not done:** the D12 CI action bumps and a Firefox project (D8) are left for a later change: neither can be verified without a CI run.
- **Phase 4 gate (2026-12-13):** suites green locally (see PROGRESS.md) and in CI on PR #5; no critical or high finding open; merged with the owner's approval (`b3d0979`).

---

## 4. Cross-cutting engineering standards

- **Conventions kept:**
  - package-by-feature (`api` → `service` → `repository` → `domain`);
  - RFC 9457 errors with `code`;
  - UUIDv7 ids;
  - optimistic `version`;
  - keyset pagination;
  - audit through `AuditService` with redaction;
  - outbox for email;
  - ShedLock jobs;
  - OpenAPI → `api-types`;
  - TanStack Query, Radix, react-hook-form + Zod.
- **Migrations:** new files only (V8+); V1–V7 never edited; each new migration is covered by the upgrade test.
- **Backward compatibility:** no existing endpoint changes. New error codes only on new endpoints. Workspace deletion and purge gain cascades without changing their contracts.
- **Workspace authorization:** every document endpoint goes through `WorkspaceAccess` and then `DocumentAccessPolicy` in the same transaction. Queries are scoped by `workspace_id`. Non-members get 404.
- **Offline-first readiness:** client-suppliable UUIDv7 and idempotent create; Yjs-only content; the editor status machine already models the offline states; a REST outbox is deferred to Phase 6.
- **Tests:** every milestone adds unit and integration tests. Playwright runs against the real stack; mocks are used only to drop or delay a real response.

## 5. Risks

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Decision A pulls collab work forward; M4 is the largest milestone | Medium | Schedule | M4 has no UI; strong collab integration tests; Phase 5 scope shrinks accordingly |
| TipTap/Yjs/Hocuspocus version mismatch | Medium | Broken sync | Pin versions; round-trip and two-client tests in CI |
| Schema drift between web and collab | Low (shared package) | Silent content loss | Single extension list; round-trip test (M6/M8) |
| Revocation gap on open sockets | Medium | Data exposure | Redis revocation channel, e2e test, latency asserted |
| WebSocket tests flaky in CI | Medium | Slow feedback | Assertions on `persisted` events instead of timing; one worker |
| Tree performance with large workspaces | Low now | UX | Lazy per-parent loading, keyset paging, indexes |
| Attachment abuse (storage cost, malware) | Medium | Cost/security | Quota, type allow-list, no SVG/HTML, short-lived URLs; malware scanning noted for Phase 10 |
| Open decisions not taken | — | Blocks M1/M3 | Decisions A–F below |

## 6. Decisions (approved 2026-12-11)

0. **Precondition:** `main` CI green again (D11).

1. **A** Yjs content from Phase 4.
2. **B** One page tree without a separate folders table.
3. **C** Private documents: admins see titles, can transfer/delete, can never read content (API or collab).
4. **D** Service token + Redis revocation channel for collab trust.
5. **E** The dependency list above.
6. **F** Scope: share links → Phase 7; recent via `document_visits`; VIEWER members can be granted at most COMMENT.
