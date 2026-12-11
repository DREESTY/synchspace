# SyncSpace — Architecture & Implementation Plan (Phase 0)

> Status: **Proposed — awaiting project-owner approval.** No application code has been written yet.
> Companion docs: [DATABASE.md](./DATABASE.md) · [API_DOCUMENTATION.md](./API_DOCUMENTATION.md) · [PROGRESS.md](../PROGRESS.md)

---

## 0. Repository & environment inspection

| Item | Finding |
|---|---|
| Existing repository | None — fresh monorepo created at `syncspace/` |
| Java / Maven | OpenJDK 21.0.13, Maven 3.9.11 ✅ |
| Node / pnpm | Node 22.23, pnpm 10.28 ✅ |
| PostgreSQL / Redis (native) | PG 16, Redis 7 installed ✅ |
| Docker / Compose | CLI + dockerd installed; daemon not running |
| npm registry | reachable ✅ |
| **Maven Central** | **blocked (proxy 403)** ❌ → Spring Boot cannot be compiled/tested in this cloud workspace |
| **Docker Hub** | **blocked** ❌ → images cannot be pulled/built here |
| GitHub push | no valid token in this workspace |
| k6 | not installed (installable via npm-free binary only → likely blocked) |

> **Update 2026-12-10 (Phase 1):** Development moved to the owner's Windows 11 machine, where Maven Central and Docker Hub are reachable: Temurin JDK 21.0.13, Maven 3.9.16 via the wrapper, Node 22.17, pnpm 10.32, Docker Desktop 4.101. Postgres 16 and Redis 7 run in Docker Compose (Postgres on host port **5433** to avoid a native Postgres on 5432). Spring Boot is pinned to **3.5.x** per this document; moving to Spring Boot 4 is a candidate ADR, since 3.5 is past its open-source support window. The table above records the original cloud workspace.

**Consequence:** The Node collaboration server and Next.js frontend can be built and tested here against native Postgres/Redis. The Java backend, Docker Compose stack, Playwright multi-browser runs and deployment must be verified on the owner's machine (or here, if Maven Central / Docker Hub are added to this environment's network allowlist). Per rule 10, nothing will be reported as verified unless it actually ran.

---

## 1. System architecture

```mermaid
flowchart LR
  subgraph Client["Browser (Next.js app)"]
    UI[React UI<br/>shadcn/ui + Tailwind]
    ED[TipTap editor]
    YD[(Y.Doc)]
    IDB[(IndexedDB<br/>y-indexeddb + Dexie)]
    SW[Service worker<br/>Serwist]
    ED <--> YD <--> IDB
  end

  subgraph Edge["Edge / reverse proxy"]
    NX[Next.js server<br/>/api/* rewrite → backend]
  end

  subgraph Core["Application backend (Spring Boot 3, Java 21)"]
    API[REST API + SSE]
    OUT[Outbox processor]
    SCH[Schedulers<br/>reminders, cleanup]
  end

  subgraph Collab["Collaboration server (Node + Hocuspocus)"]
    HP[Hocuspocus]
    PERS[Persistence ext.<br/>snapshot + update log]
    RX[Redis ext.<br/>multi-instance fan-out]
  end

  PG[(PostgreSQL)]
  RD[(Redis)]
  S3[(S3-compatible<br/>object storage)]
  MAIL[Transactional email]
  OBS[Prometheus · Grafana · OTel collector]

  UI -- HTTPS --> NX --> API
  YD -- WSS (JWT in auth msg) --> HP
  UI -- presigned PUT/GET --> S3
  HP -- internal authz + indexing<br/>(service token) --> API
  API --> PG
  PERS --> PG
  API --> RD
  HP --> RX --> RD
  API --> S3
  OUT --> MAIL
  API -. metrics/traces .-> OBS
  HP -. metrics/traces .-> OBS
```

### Service boundaries

| Service | Owns | Does **not** own |
|---|---|---|
| **Spring Boot backend** | Identity, sessions, workspaces, membership, RBAC + resource permissions (single source of truth), document *metadata* (one nested page tree), projects, tasks, comments, notifications, files, revisions metadata, search indexes, audit/activity, **all DB migrations (Flyway)** | Yjs protocol, live document content |
| **Hocuspocus collab server** | WebSocket rooms, Yjs sync, awareness/presence, binary doc persistence (`document_snapshots`, `document_updates`, revision state blobs), plaintext extraction | Users, permissions decisions, schema |
| **Next.js** | UI, SSR of public pages, same-origin `/api/*` proxy (so refresh cookie is first-party), service worker | Business logic |

The collab server connects to Postgres with a **restricted DB role** that can only read/write the collab tables and read `documents(id, workspace_id, deleted_at)`.

### Backend module layout (package-by-feature)

```
com.syncspace
├── common        # error handling (RFC 9457), security config, outbox, pagination, ids
├── auth          # register, verify, login, refresh, logout, reset, OAuth
├── user          # profile, avatar, sessions, account deletion
├── workspace     # workspaces, members, roles, invitations
├── project       # projects, project members
├── document      # documents (page tree), permissions, templates; share links in Phase 7
├── collab        # internal API for Hocuspocus (authorize, index, revision hooks)
├── revision      # version history, compare, restore orchestration
├── comment       # comments, threads, reactions, mentions
├── task          # tasks, labels, subtasks, saved filters
├── notification  # notifications, preferences, SSE stream, email dispatch
├── file          # attachments, presigned URLs, validation
├── activity      # activity feed + audit log
├── search        # Postgres FTS queries (behind SearchService interface)
└── admin         # workspace admin operations
```
Each module: `api` (controllers + DTOs) → `service` (transactions, authz) → `repository` (Spring Data JPA) → `domain` (entities). Cross-module calls go through service interfaces or domain events, never through another module's repository.

### Monorepo layout

```
syncspace/
├── apps/
│   ├── web/            # Next.js 15 App Router, TS strict
│   └── collab/         # Hocuspocus server, TS strict
├── packages/
│   ├── shared/         # shared Zod schemas, collab stateless-message types, TipTap extension list
│   └── api-types/      # TS types generated from backend OpenAPI (openapi-typescript)
├── backend/            # Spring Boot 3 / Maven
├── infra/              # docker-compose, nginx, prometheus, grafana, otel collector
├── load-tests/         # k6 scripts
├── e2e/                # Playwright scenarios A–G
├── docs/               # ARCHITECTURE, DATABASE, API, COLLABORATION, OFFLINE_SYNC, SECURITY, DEPLOYMENT, adr/
└── .github/workflows/
```
pnpm workspaces for JS; Maven standalone for Java. The TipTap extension list lives in `packages/shared` so the frontend and the collab server (which renders Yjs → ProseMirror JSON/plaintext for revisions and search) use **the same schema** — a schema mismatch would silently drop content.

---

## 2. Authentication strategy

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser
  participant N as Next.js (/api proxy)
  participant S as Spring Boot
  participant H as Hocuspocus
  participant DB as Postgres

  B->>N: POST /api/auth/login {email, password}
  N->>S: forward
  S->>DB: load user, verify Argon2id hash, check status=ACTIVE
  S->>DB: create user_session + refresh_token(family F, hash)
  S-->>B: 200 {accessToken (JWT, 15m)} + Set-Cookie: ss_rt (HttpOnly, Secure, SameSite=Lax, Path=/api/v1/auth)
  Note over B: access token kept in memory only (never localStorage)
  B->>H: WSS connect, auth message {token: accessToken, documentName}
  H->>H: verify JWT signature via cached JWKS (EdDSA/RS256)
  H->>S: POST /internal/collab/authorize {userId, docId} (service token)
  S-->>H: {permission: EDIT|COMMENT|VIEW|NONE, workspaceId}
  H-->>B: synced (readOnly if VIEW/COMMENT)
  B->>N: POST /api/v1/auth/refresh (cookie + X-CSRF header)
  N->>S: forward
  S->>DB: lookup hash — if already rotated → REUSE → revoke family F + session
  S-->>B: new access token + rotated cookie
```

Decisions:
- **Access token:** JWT, 15 min, signed with an **asymmetric key** (EdDSA or RS256). Backend exposes `/.well-known/jwks.json`; Hocuspocus verifies locally without sharing a secret. Claims: `sub`, `sid` (session id), `ver` (token version, bumped on password change), `exp`.
- **Refresh token:** 256-bit random opaque value, only its SHA-256 hash stored. Rotation on every use; each belongs to a `family_id`. Presenting an already-rotated token ⇒ **reuse detected** ⇒ revoke whole family + session + audit log entry.
- **Remember me:** controls refresh lifetime (session cookie / 1 day vs. persistent 30 days).
- **Concurrent tabs (implemented in Phase 2):** tabs share the refresh cookie, so the client serialises refreshes with the Web Locks API (and collapses concurrent refreshes within a tab); otherwise two tabs rotating at once would look like token reuse and end the session. Sign-in/out propagate between tabs via `BroadcastChannel`.
- **Lost refresh responses (Phase 3 M8):** if the server commits a rotation but the browser never stores the new cookie (the request was cancelled by a navigation, or the connection dropped), the browser's next refresh presents the rotated token. Client-side coordination cannot prevent this. A *retry of the same request* therefore receives the same successor rather than revoking the session. It must present the same token and the same CSRF value (`ss_csrf`, per browser) as the rotating request, arrive within `refresh-retry-window` (30 s; 0 disables), and the successor must still be unused, unrevoked and unexpired, with the session and user active. No token is minted, so a family never has two live tokens. Any other replay is reuse, as before. The successor is kept AES-GCM-sealed on the rotated row only for the window: it is cleared after the window, on revocation and on reuse detection, and by a sweep every minute (`RefreshTokenMaintenance`). The client retries a refresh twice (250 ms, 1 s) on network or 502/503/504 errors. Replay risk: a stolen *previous* token and CSRF value is only useful within 30 s of a rotation and before the legitimate client uses the successor. That is equivalent to stealing the current token for that window, and once the successor is used, any replay is detected. Retries are audited as `auth.refresh.retried`.
- **Client IP behind the proxy (implemented in Phase 2):** the backend derives the client IP (rate limits, audit hashes) from `X-Forwarded-For`, honoured only from `syncspace.security.trusted-proxies`. The Next.js middleware strips client-supplied `X-Forwarded-For`/`X-Real-IP`/`Forwarded` on `/api/*`, so the proxy forwards only the real peer address — otherwise any visitor could choose their own IP and escape per-IP limits. In production behind a load balancer that **overwrites** `X-Forwarded-For`, set `TRUST_UPSTREAM_FORWARDED_FOR=true` on the web tier and add the web tier to the backend's trusted proxies (Phase 11).
- **Same-origin cookie:** the browser talks to `/api/*` on the frontend origin, proxied by Next.js rewrites. This keeps the refresh cookie first-party even when frontend and backend live on different hosting domains (avoids Safari third-party-cookie breakage). WebSockets go direct to the collab host because the token travels in the Hocuspocus auth message, not a cookie.
- **CSRF:** only cookie-authenticated endpoints (`/api/v1/auth/refresh`, `/api/v1/auth/logout`) are CSRF-exposed. They require a double-submit token (`ss_csrf` cookie echoed in `X-CSRF-Token`) **and** an `Origin` allow-list check. All other endpoints use `Authorization: Bearer`, which isn't sent automatically.
- **Email verification gate:** status `PENDING_VERIFICATION` users get `403 EMAIL_NOT_VERIFIED` after a *correct* password (so no enumeration), with a resend action. Unknown email and wrong password return the identical `401 INVALID_CREDENTIALS` with comparable timing (dummy hash verification).
- **Hashing:** Argon2id (Spring Security `Argon2PasswordEncoder`, m=19 MiB, t=2, p=1 — OWASP baseline).
- **Tokens for email verify / reset / invites:** random 256-bit, hash stored, single-use, expiry (verify 24h, reset 30m, invite 7d).
- **Session revocation:** `user_sessions` row per device; revocation deletes refresh family. Access tokens are short-lived; Hocuspocus additionally receives a Redis `session-revoked` event and closes that session's sockets immediately.
- **Google OAuth:** Spring Security OAuth2 client, enabled only when `GOOGLE_CLIENT_ID` is set; links to an existing verified account by verified email only.

---

## 3. Authorization model

Effective access to a document is computed in one place, `DocumentAccessPolicy` (implemented in Phase 4 M1, pure and exhaustively unit-tested), and used by REST **and** by the collab server's authorize call. Levels, lowest first: `NONE < VIEW < COMMENT < EDIT < MANAGE` (MANAGE = share, change visibility, trash).

```
not a member of the document's workspace   → NONE   (404 to the caller, never 403: no existence leaks)
document in the trash                      → NONE   (restore first; see "trash" below)
base level:
  the document's owner                     → MANAGE
  WORKSPACE visibility: OWNER/ADMIN role   → MANAGE, EDITOR → EDIT, VIEWER → VIEW
  PRIVATE visibility: anyone else          → NONE   (workspace OWNER/ADMIN included)
explicit grant (VIEW/COMMENT/EDIT)         → raises the base level, never lowers it, never gives MANAGE
workspace VIEWER                           → capped at COMMENT, whatever the ownership or grant
```

**Private documents and workspace admins (decision C, approved 2026-12-11; enforced since Phase 4 M2–M3).** A workspace OWNER or ADMIN can **never** read a private document's content by virtue of their role. That holds through the API now and through the collab server, templates, duplicates and attachments as those arrive; each path has a test that asserts the refusal. On every read and sharing endpoint, someone else's private page answers 404 with the same body as a page that doesn't exist. What admins can do with private pages:
- see that they exist, in `GET /documents/private` (title, owner and dates, never content), including pages left behind by former members (`ownerIsMember: false`);
- **transfer** them to another member who can edit; never to themselves, which would be reading by another route (M3 finding);
- **trash and delete** them.

All three are audited and return no content. If the owner explicitly shares a page with an admin, that grant applies like any other.

**Sharing (implemented in Phase 4 M3, `DocumentSharingService`).**
- **Who may share.** Sharing means granting, changing or revoking member access and changing visibility. It is exactly MANAGE (`DocumentAccessPolicy.canShare`): the owner, unless capped as a VIEWER, and workspace OWNER/ADMIN on WORKSPACE pages only. A grantee never re-shares (a grant stops at EDIT), and nobody grants themselves.
- **Who may be granted.**
  - Only current members of the page's workspace. The service checks it, and the database enforces it with an FK from the grant to the membership, ON DELETE CASCADE.
  - Never the page's owner.
  - A workspace VIEWER at most COMMENT. That cap also applies to pages they own, to grants given while they were an editor, and immediately on demotion.
- **Restricting.** Grants only add access. To restrict a page, make it PRIVATE. Making a page PRIVATE keeps only the grants its owner gave; grants last set by someone else, such as an admin while the page was open, are removed. Since only managers share, "private" then means the owner plus the people the owner chose.
- **Ownership transfer.**
  - The owner, or a workspace OWNER/ADMIN, can hand a page to a current member who isn't a VIEWER, with the page's version. The admin limit above applies to private pages.
  - The new owner's grant is dropped, since it's superseded by MANAGE.
  - The previous owner keeps nothing unless `previousOwnerAccess` is given.
- **Concurrency.** Every sharing change locks the document row (`SELECT … FOR UPDATE`), so changes to one page run one at a time. Tests show that without this lock, a page going private while an admin shares it could keep the admin's grant.
- **Departures.** When a member leaves or is removed, their grants go with the membership (FK cascade, counted in `member.left` / `member.removed`). Pages they own are kept as they are: private ones stay unreadable and are listed for admins; WORKSPACE ones stay in the tree. If the same person is later invited back, they own their pages again.
- **Trash.** Trash, restore and purge are allowed for whoever has MANAGE (ignoring the trash state), plus OWNER/ADMIN for PRIVATE documents.

**Revocation.**
- **REST.** Requests need nothing extra: membership and grants are re-read on every request, so a revocation applies to the very next request, even one with the same access token (tested).
- **Long-lived connections.** The collab rooms in M4 learn about changes from `RevocationPublisher`. It publishes on Redis `collab:revocations`, after commit only (tested with a rolled-back transaction). Events are re-check hints, not decisions:

  | Scope | Published when |
  |---|---|
  | `GRANT` | a grant is given, changed or revoked |
  | `DOCUMENT` | visibility changes, ownership is transferred, a page is trashed or purged |
  | `MEMBER` | a member leaves, is removed or changes role, including both sides of a workspace ownership transfer |
  | `WORKSPACE` | a workspace is archived or deleted |

  Session and token-version events arrive with M4.

**One tree (decision B).** Pages nest inside pages, and a page with children is the folder; there is no separate folders table. Each document is authorized on its own: having access to a parent gives nothing on a child.

**Share links** (public links) are planned for Phase 7.

Every repository query that loads a resource by id also filters by `workspace_id` derived from the authenticated membership, so IDOR protection is structural rather than per-controller (`DocumentRepository.findInWorkspace`). Integration tests cover each endpoint's cross-workspace case (Scenario F).

---

### 3a. Workspace authorization (implemented in Phase 3)

All rules live in `WorkspacePolicy` (pure, exhaustively unit-tested); `WorkspaceAccess` applies them. Every workspace-scoped request is checked twice:

1. **At the controller**, by Spring Security method security: `@PreAuthorize("@workspaceAccess.check(#id, 'PERMISSION')")`.
2. **Inside the service transaction**, by `WorkspaceAccess.require…`, which reads the caller's membership again. Writes also lock the workspace row, so the role a decision uses is the role the change commits against.

Memberships are read from the database on every request. Roles are never cached or put in the JWT, so removal or demotion takes effect on the very next request, even with the same access token. There is no server-side "current workspace": every request names its workspace, and `switch` only records the last-used one for the UI.

| | OWNER | ADMIN | EDITOR | VIEWER |
|---|---|---|---|---|
| View workspace, members, member-visible activity | ✓ | ✓ | ✓ | ✓ |
| See member email addresses | ✓ | ✓ | – | – |
| Edit name, slug, description, icon, avatar, workspace preferences | ✓ | ✓ | – | – |
| Invite / resend / revoke as EDITOR or VIEWER | ✓ | ✓ (unless the owner turned off "admins can invite") | – | – |
| Invite as ADMIN; promote to or demote from ADMIN; remove an admin | ✓ | – | – | – |
| Change EDITOR ⇄ VIEWER; remove editors and viewers | ✓ | ✓ | – | – |
| View the audit log | ✓ | ✓ | – | – |
| Archive / restore / delete; transfer ownership | ✓ | – | – | – |
| Leave | transfer first | ✓ | ✓ | ✓ |

Further rules:
- Nobody changes their own role or removes themselves; leaving is a separate action.
- OWNER is never assigned by a role change or an invitation, only by ownership transfer, after which the previous owner becomes ADMIN.
- The database enforces exactly one owner (a partial unique index plus deferred triggers; DATABASE.md).

**Membership changes** (role change, removal, leave, ownership transfer, accepting an invitation) each run in one transaction:
- It locks the workspace row first. `WorkspaceAccess.requireLocked` re-reads the caller's role after the lock is held, so concurrent changes in one workspace run one after another and each sees the previous one's result.
- It then locks the affected membership rows.
- Optimistic versions reject requests made from a stale screen: the member's version for role changes, the workspace's version for transfers.
- The audit row and any notification email (an outbox row) are written in the same transaction, so they exist exactly when the change commits. The one exception is a failed password check, which is audited in its own transaction so the attempt is kept.

An ownership transfer demotes the current owner to ADMIN and flushes before promoting the new owner, because the one-owner unique index is checked per statement. It then updates `workspaces.owner_id`. The deferred owner-consistency triggers verify the result at commit.

**Responses.** Not a member, or an archived, deleted or unknown workspace → **404** with an identical body, so a workspace's existence never leaks across tenants. A member without the permission → **403**. Archived and deleted workspaces remain visible only to their owner, and only through the list, restore and delete endpoints.

### 3b. Audit log (implemented in Phase 3)

`audit_logs` is append-only, enforced at three layers:
1. **Privileges:** the application role `syncspace_app` has SELECT and INSERT only; UPDATE, DELETE and TRUNCATE are revoked. It doesn't own the table, so it can't alter, drop or disable triggers, and it can't set `session_replication_role`. A self-grant does nothing.
2. **Triggers:** these refuse UPDATE, DELETE and TRUNCATE even for the table owner, the migration role.
3. **No API:** the history endpoint is GET-only.

Integration tests cover each of these.

**What a row holds:**
- actor (null for scheduled jobs)
- action
- target (`resource_type`, `resource_id`)
- workspace
- `trace_id`: the request's `X-Request-Id`, so a row can be matched to server logs
- a hashed IP
- `metadata`: `{from, to}` pairs for changes

**Redaction.** `AuditRedactor` runs on every write and again when the API returns metadata:
- Values under credential-like keys (password, token, secret, cookie, authorization, private/api key, credential, otp, signature) are replaced with `[REDACTED]`.
- JWT-, PEM- and bearer-looking values are replaced with `[REDACTED]` under any key; raw email addresses become `[EMAIL]`.
- Sizes are capped.

Call sites additionally record only hashes of emails and IDs of invitations, never tokens.

**Consistency.** Business changes record their audit row in the same transaction (`AuditService.record`), so the history matches what committed. Refused security-sensitive attempts are written in their own transaction (`recordIndependently`) so they survive the error response:
- wrong password on delete or transfer;
- a member lacking a permission (`workspace.permission_denied`, recorded by `WorkspaceAccess.check`);
- role escalation (`member.role_change_denied`);
- forbidden removal (`member.remove_denied`).

Refused attempts are capped at 60 per user per hour so a member can't flood the log. Non-members get a 404 and are not written into a workspace's log, because they could otherwise write into any workspace's history.

**Querying.** Every query is pinned to the path's workspace in SQL. Composite indexes start with `workspace_id` and end with `(created_at, id)`: unfiltered, by actor, by action, by target (V6). Keyset pages therefore stay index scans at any depth, in both directions; a test checks the query plans over 20 000 rows.

## 4. Real-time collaboration & Yjs persistence

```mermaid
sequenceDiagram
  autonumber
  participant A as Client A
  participant B as Client B
  participant H1 as Hocuspocus #1
  participant H2 as Hocuspocus #2
  participant R as Redis
  participant DB as Postgres

  A->>H1: connect + auth (doc D)
  H1->>DB: load snapshot(D) + updates where seq > snapshot.seq
  H1-->>A: sync step 1/2 (state vector diff)
  B->>H2: connect + auth (doc D)
  A->>H1: Yjs update u1
  H1->>R: publish u1 (doc D)
  R->>H2: u1
  H2-->>B: u1
  H1->>DB: append u1 to document_updates (batched ~500ms)
  H1-->>A: stateless "persisted" {stateVector}
  Note over A: UI shows "Synced" only when persisted SV ≥ local SV
  H1->>DB: compaction when updates > 500 or > 1 MB<br/>(advisory lock, mergeUpdates → new snapshot, delete merged rows)
```

**Persistence design (custom Hocuspocus extension):**
- `document_updates(doc_id, seq bigserial, update bytea, created_at)` — append-only incremental log. Only the instance that *received* an update from a client persists it (Redis-origin updates are skipped), so multi-instance doesn't multiply writes. Duplicate persistence is harmless anyway: Yjs updates are idempotent.
- `document_snapshots(doc_id PK, state bytea, state_vector bytea, last_seq, updated_at)` — compacted state.
- **Load:** snapshot + all updates with `seq > last_seq`, applied in order.
- **Compaction:** in one transaction under `pg_advisory_xact_lock(doc)`: merge → upsert snapshot → delete merged updates. Bounded log growth. Crash mid-compaction rolls back cleanly.
- **Durability signal:** Hocuspocus's built-in "synced" means *the server's memory* has the update, not the database. We add a stateless `persisted` message carrying the state vector after each DB commit, so the client never shows "Saved" prematurely.
- **Presence:** Yjs awareness (ephemeral, never persisted), fanned out across instances by `@hocuspocus/extension-redis`. Awareness has a built-in 30s timeout; plus heartbeat and stale cleanup on disconnect.
- **Room security:** `onAuthenticate` rejects without a valid JWT + `authorize` result ≠ NONE. VIEW/COMMENT ⇒ `connection.readOnly = true` (server drops their document updates). Permission changes publish `perm-changed` on Redis → affected connections are re-checked/closed.
- **Document deletion:** soft delete closes rooms; hard purge job after 30 days deletes snapshots/updates/revision blobs.

---

## 5. Offline-first synchronization

```mermaid
flowchart TD
  E[User edits in TipTap] --> Y[Y.Doc update]
  Y --> L[y-indexeddb persists locally]
  L --> Q{WebSocket connected?}
  Q -- yes --> S[Send update to Hocuspocus]
  S --> P[Server persists to Postgres]
  P --> ACK[persisted SV received → status Synced]
  Q -- no --> PEND[Status: Offline · N changes pending<br/>pending = local SV ahead of last persisted SV]
  PEND --> NET{online event / backoff retry}
  NET --> TOK{access token valid?}
  TOK -- no --> RF[refresh via cookie] --> RF2{ok?}
  RF2 -- no --> RELOG[Prompt re-login · local edits kept in IndexedDB]
  RF2 -- yes --> RC
  TOK -- yes --> RC[Reconnect: Yjs sync step 1/2<br/>exchange state vectors, send only missing updates]
  RC --> MERGE[CRDT merge — no overwrite]
  MERGE --> P
```

Decisions:
- **Yjs state:** `y-indexeddb` (the official Yjs IndexedDB provider) rather than hand-storing Yjs blobs in Dexie — it already handles incremental storage and compaction. **Deviation from spec, documented.**
- **Dexie** stores: workspace/document tree cache, recent docs, last-persisted state vectors per doc, an outbox for queued REST actions, and sync metadata.
- IndexedDB databases are namespaced by user id; logout checks for unsynced docs and warns before clearing.
- **Service worker (Serwist)** caches the app shell and editor route so a refresh while offline loads the app.
- **Offline-capable:** opening previously-opened documents, editing, formatting, page refresh/browser restart, viewing cached tree. **Stretch:** creating new docs offline (client-generated UUIDv7 + idempotent create in outbox).
- **Server-dependent (disabled with explanation offline):** invitations, members/roles, sharing, account changes, search, notifications, comments, file uploads, version restore, tasks writes.
- Statuses: `Online · Connecting · Reconnecting · Offline · Saving locally · Sync pending · Synchronizing · Synced · Sync failed`.
- Reconnect: exponential backoff with full jitter (base 1s, cap 30s), immediate retry on `online` event.

---

## 6. Version history

- `document_revisions`: `revision_number`, `kind` (AUTO/MANUAL/RESTORE), `yjs_state` (gzipped full encoded state), `content_json` (ProseMirror JSON for preview), `plaintext`, `created_by`, `contributors[]`, `description`.
- **Auto revisions** created by the collab server: after ≥ 5 min of edits once the doc is idle 60 s, or every 30 min of continuous editing. **Manual** via REST → backend asks collab server (internal endpoint) to capture current state.
- **Compare:** block-level diff of `content_json` in the frontend (Yjs-native snapshot diffing requires disabling GC, which conflicts with bounded storage — trade-off documented).
- **Restore:** the collab server applies one Yjs transaction that replaces the fragment with the revision's content. Because it's an ordinary CRDT transaction, connected clients and offline clients merge it normally; a `RESTORE` revision is recorded afterward. History is never deleted.
- Retention: keep all manual/restore revisions; thin auto revisions older than 30 days to one per day.

---

## 7. Comments, notifications, search, files (summary)

- **Comments** live in Postgres (permission-aware, searchable, notifiable). Text anchors stored as encoded `Y.RelativePosition` start/end + quoted text. If anchored text is deleted, positions collapse → comment shown as "detached" with its original quote. Real-time: backend publishes to Redis `doc:{id}:events` → collab server forwards as stateless message → clients invalidate the comment query.
- **Notifications:** transactional **outbox** written in the same transaction as the domain change; processor claims rows with `FOR UPDATE SKIP LOCKED`; notifications have a unique `dedupe_key` so retries never duplicate. Real-time delivery via **SSE** from Spring (Redis pub/sub across instances) — simpler and proxy-friendlier than STOMP for one-way pushes. Email per user preferences; due-date reminders via scheduled job guarded by ShedLock.
- **Search:** Postgres FTS (`tsvector` + GIN) on titles, document plaintext (pushed by collab server, debounced), tasks, projects, comments; `pg_trgm` for fuzzy titles; `ts_headline` highlights; results filtered by the same access policy. Behind a `SearchService` interface.
- **Files:** presigned **POST** (enforces `content-length-range` and content type) to S3/MinIO; attachment row starts `PENDING`, confirmed after server `HEAD` + magic-byte sniffing (Apache Tika) → `ACTIVE`. Object keys `ws/{workspaceId}/att/{uuid}` (never user filenames). Downloads via short-lived presigned GET with `Content-Disposition: attachment` except safe image types.

---

## 8. Deployment architecture (proposed, decided in Phase 11)

```mermaid
flowchart LR
  U[Users] --> V[Vercel: Next.js<br/>/api rewrite]
  V --> B[Backend container<br/>Railway / Render / Fly]
  U -- WSS --> C["Collab container(s)<br/>same host"]
  B --> PG[(Managed Postgres<br/>Neon / provider PG)]
  C --> PG
  B --> R[(Managed Redis<br/>Upstash / provider)]
  C --> R
  B --> S3[(Cloudflare R2)]
  B --> M[Resend]
  B & C --> G[Grafana Cloud free tier<br/>metrics + traces + logs]
```
Likely cost: ~US$5–20/month for container hosting; Vercel, Neon, Upstash, R2, Resend and Grafana Cloud have free tiers. Resend requires a domain you own (~US$10/yr) to email arbitrary recipients.

---

## 9. Key technical decisions (ADR summary)

| # | Decision | Alternative rejected | Why |
|---|---|---|---|
| 1 | Hocuspocus for Yjs; Spring is permission authority via internal API | Yjs in Java | Prompt requirement; y-protocol in Java is unmaintained |
| 2 | Asymmetric JWT + JWKS | Shared HMAC secret | Collab server can verify without holding a signing secret |
| 3 | Next.js `/api` proxy for first-party cookies | Cross-site cookies (SameSite=None) | Safari ITP blocks third-party cookies |
| 4 | Snapshot + incremental log with advisory-locked compaction | Store full state on every change | Bounded storage, cheap writes, crash-safe |
| 5 | Explicit `persisted` ack | Trust provider "synced" | Prevents false "Saved" |
| 6 | y-indexeddb for Yjs, Dexie for metadata/outbox | Dexie for everything | Use the maintained provider for the hard part |
| 7 | SSE for notifications | STOMP WebSocket | One-way push; simpler; works through proxies |
| 8 | Comments in Postgres with Yjs relative positions | Comments inside the Y.Doc | Authz, search, notifications need server-side data |
| 9 | Revisions as full state + PM JSON | Yjs snapshots with GC off | GC off = unbounded doc growth |
| 10 | Transactional outbox + dedupe keys | Fire events after commit | No lost / duplicate notifications |
| 11 | UUIDv7 primary keys | bigserial | Non-enumerable, index-friendly, client-generatable for offline |
| 12 | Flyway owned by backend only; collab uses restricted DB role | Both services migrate | One schema owner |

---

## 10. Technical risks

| Risk | Impact | Mitigation |
|---|---|---|
| **Build environment: Maven Central & Docker Hub blocked here** | Java & Docker can't be verified in this workspace | Run on owner's machine or allowlist hosts (see PROGRESS.md) |
| TipTap schema drift between web & collab | Silent content loss in revisions/search | Single shared extension list package + round-trip test |
| Restore while others edit offline | Surprising merged result | It's CRDT-correct by design; documented; RESTORE revision lets users undo |
| Permission revoked while user is connected | Continued access | Redis `perm-changed` → force re-auth/close; tests |
| Offline user's session expires | Can't sync | Edits stay in IndexedDB; re-login then sync; never cleared silently |
| Large docs / hot docs | Memory, slow loads | Compaction, Hocuspocus unload on idle, load tests with real numbers |
| Scope size (≈12 phases) | Long timeline | Strict milestone gating; Phase 5 & 6 prioritised over breadth |
| Free-tier hosting limits (WebSocket idle timeouts, sleeping containers) | Dropped sockets | Heartbeats, choose host with persistent containers |

---

## 11. Milestone plan & acceptance gates

| Phase | Deliverable | Gate (must pass to close) |
|---|---|---|
| 1 Foundation | monorepo, 3 services, compose, health, Flyway V1, logging, CI | all services start; `/health` green; CI green |
| 2 Auth | register/verify/login/refresh/logout/reset/sessions/settings | JUnit + integration tests incl. reuse detection; Scenario A steps 1–4 |
| 3 Workspaces | CRUD, roles, invites, members | isolation tests; Scenario A complete |
| 4 Documents | tree, editor (non-collab), templates, attachments | access tests; editor features working |
| 5 **Collaboration** | Yjs/Hocuspocus, cursors, presence, persistence, authz | CRDT convergence tests (concurrent insert/delete, duplicates, restart); Scenario B, F, G in two real browser sessions |
| 6 **Offline** | IndexedDB, SW, statuses, reconnect | Playwright offline/refresh/reconnect; Scenario C |
| 7 History & comments | revisions, compare, restore, anchored comments | Scenario D; anchor-survives-edit tests |
| 8 Projects | projects, tasks, Kanban/list/table/calendar | Scenario E (without notification) |
| 9 Notifications & search | outbox, SSE, email, FTS | Scenario E complete; dedupe tests |
| 10 Hardening | authz audit, k6, a11y, query tuning | real benchmark numbers recorded |
| 11 Deploy | images, CI/CD, hosting, monitoring, backups | live URL; health checks |
| 12 QA | Scenarios A–G end-to-end | all pass; README screenshots |
