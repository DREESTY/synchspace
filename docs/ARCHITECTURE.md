# SyncSpace — Architecture & Implementation Plan (Phase 0)

> Status: **Phase 0 plan, approved by the project owner; kept up to date as phases are built.** Phases 1–4 are merged; Phase 5 is built and merged with its gate still open (Scenarios B, F, G blocked); Phase 6 has not started. Current status: [PROGRESS.md](../PROGRESS.md). *(This line said "Proposed — awaiting approval; no application code written yet" until 2026-12-21.)*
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

Target design for the whole product. **Built so far (end of Phase 4, plus Phase 5's fan-out between collaboration servers, §4d):** browser UI, TipTap editor and Y.Doc (in memory, per open tab), Next.js rewrite proxy, the Spring Boot API with its outbox and cleanup schedulers, the Hocuspocus server with Postgres persistence, Postgres, Redis (signed revocation channel and signed fan-out between collab instances) and S3-compatible storage (MinIO locally). **Not built yet:** IndexedDB (y-indexeddb, Dexie) and the service worker (Phase 6), SSE (later phases). Dashed boxes in later revisions of this diagram will mark what is still to come.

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
    RX[Fan-out ext.<br/>signed, between instances]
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
- `document_updates(doc_id, seq bigserial, update bytea, created_at)` — append-only incremental log. *(Phase 0 design; as built, §4d: the receiving instance stores at once, and an instance that got the update from a peer stores it after a delay as a backstop.)* Duplicate persistence is harmless anyway: Yjs updates are idempotent.
- `document_snapshots(doc_id PK, state bytea, state_vector bytea, last_seq, updated_at)` — compacted state.
- **Load:** snapshot + all updates with `seq > last_seq`, applied in order.
- **Compaction:** in one transaction under `pg_advisory_xact_lock(doc)`: merge → upsert snapshot → delete merged updates. Bounded log growth. Crash mid-compaction rolls back cleanly.
- **Durability signal:** Hocuspocus's built-in "synced" means *the server's memory* has the update, not the database. We add a stateless `persisted` message carrying the state vector after each DB commit, so the client never shows "Saved" prematurely.
- **Presence:** Yjs awareness (ephemeral, never persisted), fanned out across instances by a first-party signed fan-out (§4d; `@hocuspocus/extension-redis` was evaluated and not used). Awareness has a built-in 30s timeout; plus heartbeat and stale cleanup on disconnect.
- **Room security:** `onAuthenticate` rejects without a valid JWT + `authorize` result ≠ NONE. VIEW/COMMENT ⇒ `connection.readOnly = true` (server drops their document updates). Permission changes publish `perm-changed` on Redis → affected connections are re-checked/closed.
- **Document deletion:** soft delete closes rooms; hard purge job after 30 days deletes snapshots/updates/revision blobs.

### 4a. Collaboration server as built (Phase 4 M4)

`apps/collab`: Hocuspocus 4 on Node. Phase 4 built it as one instance; Phase 5 adds the fan-out between instances (§4d). How many instances run in production is decided with deployment in Phase 11 (§11). Extensions, in order: **AccessControl** (priority 1000), then **Persistence** (500).

**Rooms.** One room per page, named `ws:{workspaceId}:doc:{documentId}` with canonical lowercase UUIDs. Any other name is refused as `not-found` before anything else is asked.

**Connecting.**
1. The client sends its access token (the same short-lived RS256 JWT as the API).
2. The server verifies it locally against the backend's JWKS: RS256 only, `kid` required, issuer, audience, `exp`/`nbf` (30 s leeway), UUID `sub` and `sid`. The JWKS is cached and refetched for an unknown `kid` at most every 10 s.
   - A bad token is refused without reaching the backend.
   - If the JWKS cannot be fetched, the server answers `unavailable` (never `unauthenticated` for its own outage).
3. The server asks the backend over its private channel, `POST /internal/collab/authorize` (§ API "Collaboration server"). The backend:
   - decodes the token again;
   - checks the session is live and the token version current, exactly like the API;
   - checks workspace membership and status;
   - looks up the page, refusing a trashed one;
   - applies `DocumentAccessPolicy`.

   It answers `{access, readOnly, tokenExpiresAt}`, or 401 or 404. A refusal is identical for "no such page" and "not yours" (decision C: a workspace admin gets 404 for someone else's private page, and the refusal is audited as `document.action_denied {action: collab.open}`).
4. VIEW and COMMENT connections are opened read-only: Hocuspocus drops their document updates and answers SyncStatus false. Awareness still flows.
5. The document is loaded only after authorization succeeds, so a refused client never receives any content, not even an empty state.

The channel is guarded by a separate Spring Security chain (`/internal/**`):
- It accepts only the shared service token in `X-Collab-Service-Token`, compared on digests.
- It never accepts user JWTs and has no anonymous access.
- It is not in the OpenAPI document and is not proxied by the web app (`next.config.ts` rewrites `/api/*` only).
- Production refuses a missing, development or short (< 32 characters) service token, in both the backend and collab.

**Close reasons.** The server sends a CLOSE message whose reason is one of these strings, then closes the socket with the matching code:

| Reason | Code |
|---|---|
| `unauthenticated` | 4401 |
| `token-expired` | 4401 |
| `access-revoked` | 4403 |
| `not-found` | 4404 |
| `document-deleted` | 4404 |
| `too-large` | 4413 |
| `invalid-content` | 4422 (M8, §4c) |
| `unavailable` | 4503 |

The provider must not reconnect silently after `access-revoked`, `not-found` or `document-deleted`, nor resend after `too-large` or `invalid-content`. After `unauthenticated` or `token-expired` it refreshes the token and reconnects.

**Staying authorized.** An open connection is re-checked:
- on every Redis event on `collab:revocations` that can affect it:
  - `DOCUMENT`, `GRANT`, `MEMBER`, `WORKSPACE` (M3);
  - `SESSION {userId, sessionId}` (logout, session revoked, refresh-token reuse);
  - `USER {userId}` (password changed or reset);
  - an event it cannot parse re-checks every connection;
- after the Redis subscription reconnects (events may have been lost) — every connection;
- every `COLLAB_RECHECK_INTERVAL_MS` (60 s) — every connection, as the backstop when Redis is down;
- when the client sends a refreshed token (the same user is required; otherwise `unauthenticated`).

A downgrade to VIEW or COMMENT switches the open connection to read-only. An upgrade switches it back. Either way the client is told with a stateless `{"type":"access","access","readOnly"}`. Losing read access closes the connection with `access-revoked`.

Shortly before the token expires (60 s), the server asks the client for a new one. At `exp` it closes the connection with `token-expired`. A document closed with `unauthenticated` or `token-expired` stays closed by the provider; the web session refreshes its token and re-sends it on the same socket, and ends as signed out if the refresh fails (revoked session, changed password). Before M9 such an editor kept showing "Reconnecting".

**The authorization race.** A user must not write after their access is revoked. Four rules enforce this:
1. **Messages wait for checks.** Every incoming message waits (`beforeHandleMessage`) for any check of its connection that is in flight. The check starts the moment a revocation event arrives. So an update sent after the event is applied only if the backend still allows it, and a refusal closes the connection and discards everything queued behind it. Closing is not enough on its own, because Hocuspocus would still process messages already queued. A closed session therefore refuses every further message.
2. **Answers that predate an event are discarded.** If an event arrives while a check is in flight, that answer may predate the revocation. It is discarded and the backend is asked again, also for the CONNECT check. So no connection is admitted on a stale "yes".
3. **Fail-closed on events and at connect.** An event-driven re-check or a CONNECT check that cannot reach the backend closes the connection (`unavailable`). Only the periodic sweep fails open, so a backend blip does not disconnect everyone; the next sweep or event retries.
4. **Residual window.** The time between the backend's COMMIT and the Redis delivery of the event (milliseconds) remains. When the channel cannot be trusted, the write lease below bounds it.

Mutation-tested: removing rule 1 lets the racing writes through, and removing rule 2 admits the stale connection. The tests fail in both cases (`test/integration/revocation.test.ts`).

**When revocation delivery can't be trusted (write lease).** Pub/sub keeps nothing, so a quiet channel and a broken one look the same. Redis may be down, or the connection half-open (still "ready", delivering nothing), or the backend may have failed to publish one event. Two parts handle this:

- **Heartbeat.** The backend's `RevocationHeartbeat` publishes `{"scope":"HEARTBEAT","instance","failures"}` on the same channel every second, from its own thread. `failures` counts events the instance could not publish.
  - A heartbeat proves every event published before it was delivered: one connection on each side, in order.
  - The first heartbeat seen opens a gap. So does a new `instance`, a changed `failures` count, or more than one lease since the previous heartbeat. The subscriber's connection closing opens a gap at once.
  - After a gap, earlier checks are no longer covered by heartbeats, and every connection is re-checked (fail-open).
- **Write lease** (`COLLAB_WRITE_LEASE_MS`, 3 s; must exceed the heartbeat interval).
  - A connection's access is *known good as of* the start of its last successful backend check. While the channel is trusted and no gap has opened since that check, it is known good as of the last heartbeat.
  - A document write (sync step 2 or update) is applied only if that time is at most one lease ago. Otherwise the write waits for a backend check, which **fails closed**: revoked → `access-revoked`; backend unreachable → `unavailable` (the client keeps the edit unacknowledged and sends it again on reconnect).
  - Read-only connections and non-write messages (sync step 1, awareness) never wait.
- **Readers** are not disconnected for an untrusted channel. While it lasts, every connection is re-checked every `COLLAB_DEGRADED_RECHECK_INTERVAL_MS` (10 s, fail-open), instead of every 60 s.

What it guarantees, and what it costs:

| Situation | Writes by a revoked user | Writes by authorized users | Readers |
|---|---|---|---|
| Channel healthy | refused from the event's arrival (milliseconds) | no extra backend call | unaffected |
| Redis down, half-open, or a lost publish | applied at most one lease (3 s) after the revocation; then refused, never stored or acknowledged | one backend check per lease per active writer (about 0.33 req/s each); writes in that period wait one backend round trip | re-checked every 10 s; a revoked reader may keep receiving updates until then |
| Redis and the backend both down | refused | the write is refused and the connection closed (`unavailable`); nothing is lost (the client resends on reconnect) | stay connected (fail-open) |

- **The trade-off:** while the channel is untrusted, availability for *writers* now depends on the backend being reachable. Before, writes continued without it. Readers keep the old fail-open behaviour.
- **Persistence and acknowledgement are unchanged:** an update is acknowledged only after COMMIT, and only updates that passed the gate are ever applied.
- **Tested** with a TCP proxy that cuts or blackholes the Redis connection on cue (`test/integration/redis-outage.test.ts`). Mutation-checked: without the lease gate, the half-open test sees the revoked write applied; without the failure-count rule, the lost-publish test never closes the revoked connections.
- **Limitation (Phase 11, several backend instances):** heartbeats from one healthy instance would mask a second instance that lost Redis. That needs per-instance heartbeats with a known instance set, or a durable event log.

**Persistence.** The `Persistence` extension uses its own `DocumentStore` (role `syncspace_collab`, which can touch only `document_snapshots`, `document_updates`, `document_content_backups` (M8: insert and read) and read `documents(id, workspace_id, deleted_at)`).

- **Load.** In one `REPEATABLE READ` read-only transaction: the snapshot, then updates with `seq > last_seq`, in order. If the load fails, the client is refused with `unavailable`. It never gets an empty document that it could then "merge" over the stored one. A page with no stored state gets its first content here (§4b); a stored page is checked against the content rules (§4c, legacy pages).
- **Store.**
  - Every update a client sends is queued in memory as it is applied.
  - Hocuspocus's debounced store (500 ms, at most 2 s) cuts the queue into a batch and records a Yjs snapshot of the document at that moment. It merges the batch into one update and appends it in its own transaction, holding a **shared** advisory lock (`0x53534443`, `hashtext(docId)`).
  - Stores of one document run one after another.
- **Acknowledgement.** Only after COMMIT is a stateless `{"type":"persisted","snapshot","stateVector"}` broadcast to the room. The client marks an update saved when `Y.snapshotContainsUpdate(snapshot, update)` is true. The snapshot is used instead of the state vector alone, because a deletion does not advance the state vector.
- **On connect**, the latest acknowledgement (as of the last COMMIT) is sent to the joining connection alone, so a client that missed one clears updates it re-sends that are already stored (M9).
- **A failed store sends no acknowledgement.** The batch goes back to the front of the queue, and the store is retried with backoff (1 s, doubling, at most 30 s) until the database is back, even if nobody edits again.
- **If the instance stops before that,** the updates it held are lost from the server. The client still holds them as unacknowledged and sends them again on reconnect (Yjs sync), so an acknowledged update is never lost and an unacknowledged one is never reported saved. Both cases are tested with injected database failures.
- **A purged page.** An append for a purged page fails on the foreign key. The room is then closed with `document-deleted` and nothing is retried.
- **Compaction.** It runs after a store once the log has more than 500 rows or 1 MB since the snapshot, and on load. In one transaction under the **exclusive** advisory lock:
  1. read the snapshot and log;
  2. merge them through a `Y.Doc`, which garbage-collects deleted content;
  3. upsert the snapshot;
  4. delete the merged rows.

  A crash rolls the whole thing back. Appends wait for it rather than interleave, so a row inserted during compaction is never deleted unmerged. This is tested with concurrent appends from separate connections.
- **Limits.** A single update over `COLLAB_MAX_UPDATE_BYTES` (1 MB), or growth past `COLLAB_MAX_DOCUMENT_BYTES` (5 MB), closes the connection with `too-large` before the update is applied.

**Redis down.** Editing and acknowledgements continue, since they need only Postgres, under the write lease above. The subscriber reconnects by itself and re-checks every connection when it does. Shutdown does not wait on a half-open Redis connection (QUIT is given 1 s).

**Presence (M6).** Awareness is rewritten by the server (`extensions/presence.ts`) before it is relayed: `user.id` is stamped with the connection's verified user, the colour must be `#rrggbb`, the cursor must be exactly `{anchor, head}` of well-formed Yjs relative positions (`isCaretCursor`, shared with the web client, which also nulls any cursor that fails it before the editor sees it), and anything else is dropped. A connection can neither overwrite nor remove another open connection's awareness entries, and may introduce at most 4 client ids per page. Clients show names from the member list, never from awareness, so one member cannot appear as another.

**Not yet (later milestones).** Revisions, including the collab server's capture of revision states (§6), come in Phase 7.

### 4b. First content of a page: templates and copies (Phase 4 M8)

A page made from a template or as a copy is created **empty** by the backend, which records where its content comes from (`content_source_type`, `content_source_id`, `content_source_key`; V11) and copies its files at once (§7a, "Copies"). The collaboration server writes the content the first time the page is opened, server-side, so content never passes through a browser on the way and the backend never touches Yjs (its role can't).

1. `Persistence.onLoadDocument` finds no stored state (no snapshot, no update) for the page.
2. It calls `POST /internal/collab/initial-content` with the **opener's** token. The backend re-checks the opener exactly as a RECHECK `authorize` would, then walks the page's source chain (at most 4 steps: a copy of a never-opened copy…). Each step is `allowed` only if the source is still live, is (or isn't) a template as recorded, and the page's **creator** is still an active member whose access, by `DocumentAccessPolicy` today, lets them read it. Access is decided now, at first open, not only when the copy was requested: a source made private, trashed or unshared since then is not copied.
3. The collab server builds the content (`content/initial-content.ts`):
   - a built-in template: its ProseMirror JSON from `@syncspace/shared/editor` (`BUILT_IN_TEMPLATES`, stable keys);
   - a workspace template or a page: the first step of the chain that has stored state, loaded from Postgres and read as ProseMirror JSON (`yXmlFragmentToProsemirrorJSON`).

   Either way the JSON goes through `sanitizeDocumentJSON` (the content rules of §4c: unknown or misplaced nodes, bad attributes and marks are dropped, never copied), then `remapAttachmentIds` points every image and file node at **this page's** copy of the file (a node without a copy loses its id and shows as unavailable; it never points at the original). `prosemirrorJSONToYDoc` (`@tiptap/y-tiptap` 3.3.2, the binding the web editor uses) makes the Yjs state, which must itself pass `validateUpdate` and the size limit.
4. `DocumentStore.initialize` writes it as the page's first update under the **exclusive** document lock, only if there is still no state: two servers opening the page at once write it once (tested), and the second loads what the first wrote.

If a step is not allowed, the chain has no content, or the result is invalid or too large, the page simply starts empty (the outcome is counted in metrics). If the backend can't answer, the connection is refused with `unavailable` and retried: a page is never started empty because the backend was down, since an empty state, once stored, would stay.

### 4c. Content rules on the server (Phase 4 M8)

Until M8 the server checked size and access but not content: a modified client could store anything in the page, which other editors would then drop or (worse) render. Now the collaboration server checks **every** document update from a writer before Hocuspocus applies it (`AccessControl.beforeHandleMessage` → `content/validate-update.ts`), against the same schema the web editor uses (`documentExtensions()`) and explicit rules for every attribute of every node and mark (`content-rules.ts` in `@syncspace/shared/editor`).

- **What is checked.** `Y.decodeUpdate` gives the structs an update adds. For each one the validator works out where it lands: a top-level type, an element (with its depth), the text of an element, or an attribute slot. Yjs infers an item's parent (and, for attributes, its key) from a neighbour when the update doesn't say; the validator follows the same rule through the room's document and the update's own structs. It refuses: any top-level type other than the `default` fragment; an element the schema doesn't know, or one in a place the schema doesn't allow (by node group, not by full content expressions); text where no text goes; an attribute an element doesn't have, or a value outside its rule; a mark not allowed there, or with bad attributes; embedded types, binary or JSON content in the page; nesting past 40; an item whose parent can't be found; malformed bytes.
- **Where Yjs really puts things (M8 review).** The checks are only as good as their idea of where a struct lands, so the validator mirrors Yjs's integration (`integrateStructs`, `getMissing`, `integrate`) rather than trusting what the update says about itself:
  - *Clocks the server already has* are skipped by Yjs, and references to them resolve to the server's items, never to the update's copy of them (which could claim, say, that they were collected: anything next to collected content is dropped, so it would pass unchecked and then land next to the real item).
  - *A struct that partly overlaps* the server's clocks is linked by Yjs after the server's item at the clock before, whatever its origin says; that item must be live and in the parent (and attribute key) the struct resolves to, or the update is refused.
  - *A client listed twice*: Yjs keeps only its last entry, while `decodeUpdate` runs them together; the entry headers are read like Yjs reads them, and such an update is refused (otherwise another client's struct could be checked against the ignored entry, wait in Yjs's pending queue, and land against different content later).
  - *Clocks after a gap* (a client typing while it reconnects, before its sync reply) pass the rules as `ok` + `held`: their content is not checked, so the server never keeps them. Yjs would set them aside as pending and include them in everything it encodes (sync replies to browsers, stored snapshots), and a browser could then integrate them once it got the gap's filler from elsewhere (another instance, Phase 5). `HeldContentGuard` (`src/extensions/held-content.ts`) discards a server document's pending structs and pending deletions at the end of every transaction, so held clocks are dropped. Pending deletions go too: they target clocks the server doesn't have yet, which could be another person's future text (independent review, R3). Nothing honest is lost: the client sends them again, whole and checked, with its next sync. The rules still say that an update filling a gap must cover everything held and that one adding to held clocks must start after them; with nothing held these rules no longer come into play. *(Changed in Phase 5 M2c, after the independent review; owner approval pending.)*
- **Checked and applied in one step.** Hocuspocus would apply an update only after the remaining message hooks, and other connections' writes can land in between and change what the update's references resolve to. So access control applies the update itself, synchronously, right after it passes (and after persistence's document size limit, `Persistence.admit`), with Hocuspocus's own transaction origin; Hocuspocus's apply that follows is a no-op, and it acknowledges as usual.
- **What is not checked.** ProseMirror content expressions on the merged result (e.g. "a list has at least one item"). Concurrent valid edits can briefly break those, and the editor repairs them on load; requiring them would refuse legitimate merges. Deletions are always allowed.
- **Attribute rules** (one per attribute, a test fails if an extension lacks one): links `safeHref` (`http`, `https`, `mailto`, relative), `target`/`rel` only as the editor writes them; colours from the palettes; text alignment, heading level 1–3, code languages from the list, list `start` a safe integer and `type` one of `1 a A i I`, task `checked` boolean; image `attachmentId` (UUID), `alt` (≤ 500, no control characters), `width` 25/50/75/100, `align`; file `attachmentId`. Nothing takes `style`, `class`, event handlers or HTML. The same rules guard ordered-list paste parsing in the browser (`SafeOrderedList`).
- **Refusal.** Nothing of the update is applied, stored or relayed, and no `persisted` acknowledgement can cover it. The connection is closed with `invalid-content` (4422); the web app shows "Not saved" and asks for a reload, never "retrying". Counted by rule (`invalidUpdates`) and logged with the rule and page, never content.
- **Pages stored before M8.** Their content is **not** rewritten or revalidated on load: changing it silently would lose data. When a stored page doesn't fit the rules, the server keeps its first non-conforming state once in `document_content_backups` (readable only by the collab role; the problems as counts by category, no content in logs), counts it (`nonConformingLoads`) and serves the page as it is. Editors can delete anything, so the junk can be removed; adding to it is refused like any new invalid content. The editor (y-tiptap) drops what it can't show further down the page by itself, but throws on anything other than an element at the top level, which would make such a page impossible to open for everyone; the web session therefore removes top-level non-elements before the editor binds (`lib/collab/root-guard.ts`, a type observer that runs before the binding's deep observer). An editor's removal is an ordinary deletion, sent and saved; a viewer's stays local. Strict validation of new updates is never relaxed for old pages. Restoring from the backup is an operator task (none was needed: the web editor only ever wrote conforming content).
- **Tests.** Raw protocol clients that bypass the browser: every hostile case in `test/content.test.ts` (unit) and `test/integration/content.test.ts` (against Postgres and Redis: not applied, not stored, not relayed, no acknowledgement, metric), honest y-tiptap edits (concurrent, offline and merged, attribute changes with inferred keys; eight editors at once editing text, lists and tasks, online and offline, with resends, in random orders), raw structs crafted against Yjs's integration rules (re-sent clocks, overlaps, duplicate entries, held clocks), a write racing a slow hook, legacy pages opened in the real editor binding (`legacy-content.test.ts` in the web app), and the e2e suite (`templates.spec.ts`).

### 4d. Several collaboration instances as built (Phase 5)

Several collab instances serve one document. Full design: `docs/PHASE_5_FANOUT_SPEC_DRAFT.md`
(DRAFT); plan: `docs/PHASE_5_PLAN_DRAFT.md`. Off by default (`COLLAB_FANOUT=off`): one instance
behaves exactly as in Phase 4.

- **Fan-out** (`apps/collab/src/fanout/`, first party; no new runtime dependency). Each instance
  publishes its clients' updates and presence on a Redis channel per document, and applies its
  peers'.
  - **Envelopes:** HMAC-SHA256 with a shared key, bound to the channel; a sender id plus `seq`
    refuse replays; `sentAt` is checked against a skew window. Refusals are counted by reason.
  - **Re-validation:** remote content goes through the same content rules as a client's, and
    breaking them quarantines the sender.
  - **Keys:** the active key plus up to two accepted keys, for rolling rotation. A mismatch
    shows as `key-mismatch`: degraded, not fatal, and nothing is lost.
- **Persistence:** the receiving instance stores and acknowledges as in §4a. Peers store
  changes they received only by fan-out after `COLLAB_FANOUT_REMOTE_STORE_DELAY_MS` (2 s,
  provisional) as a backstop. Rows per change stay at most the number of instances, and
  compaction folds them. "Saved" still comes only from the client's own instance, after its own
  COMMIT.
- **Recovery:**
  - catch-up from peers before the first sync;
  - anti-entropy every 60 s;
  - a watchdog that detects a silently lost subscription (echo waits, probes);
  - jittered reconnect and resubscribe;
  - read-back of a silent or departed peer's stored state;
  - catch-up replies over their budget are held over to the next second, not dropped.
- **Health:** `/health` adds `fanout: {state, peers}`, with `state` one of `ok`, `catching-up`,
  `bus-down`, `key-mismatch` or `stopped`. Degraded states keep the instance serving, and load
  balancers must not kill it for them. `/metrics` adds the fan-out counters and key ids, never
  key material.
- **Authorization across instances:**
  - revocation is a separate channel signed by the backend (Ed25519), with heartbeats; an
    untrusted channel falls back to per-lease backend checks;
  - presence is stamped per instance;
  - a client id another instance's user holds can be reclaimed only by that same user.
- **Clients:** reconnects are jittered (shared `reconnectDelayMs`); the handshake deadline
  restarts on authentication; `unavailable` is retried on the same socket.
- **Production requirements** (not provisioned or tested in this repository):
  - **Redis ACLs:** only the backend may publish on `collab:revocations`, and only collab
    instances on `syncspace:collab:fanout:v1:*`;
  - **NTP on every host:** the skew windows are 30 s for fan-out, and 1.5 s back / 1 s forward
    for revocation heartbeats;
  - **production keys:** `COLLAB_FANOUT_SECRET` and the revocation key pair; startup refuses
    the development values;
  - **Redis TLS** where the network is not private.
- **Tested:** unit, integration against real Redis and Postgres with processes killed, a 100 %
  coverage gate on the fan-out modules, a load harness (`apps/collab/load/`), and browser e2e
  across instances (`e2e/tests/multi-instance.spec.ts`).

---

## 5. Offline-first synchronization

> **Status:** the diagram and decisions below are the **target** for Phase 6 (Decision F of the Phase 4 plan), amended by the Phase 6 decisions in `docs/PHASE_6_PLAN_DRAFT.md` §9 (provisional, approved for M0–M5). Phase 6 is in progress: see "As built in Phase 6" at the end of this section. There is no service worker yet.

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
- **Yjs state:** ~~`y-indexeddb`~~ replaced by our own IndexedDB store (Phase 6 decision 6.1, validated in M0). y-indexeddb does not report write failures or confirm writes, and its compaction can lose updates when two tabs are open. It stores incremental updates and compacts in one transaction.
- **Dexie:** not used for now (decision 6.3). The page metadata and the last acknowledgement live in the same store. A tree cache and an outbox come later, if at all.
- IndexedDB databases are namespaced by user id; logout checks for unsynced docs and warns before clearing.
- **Service worker (Serwist)** caches the app shell and editor route so a refresh while offline loads the app.
- **Offline-capable:** opening previously-opened documents, editing, formatting, page refresh/browser restart, viewing cached tree. **Stretch:** creating new docs offline (client-generated UUIDv7 + idempotent create in outbox).
- **Server-dependent (disabled with explanation offline):** invitations, members/roles, sharing, account changes, search, notifications, comments, file uploads, version restore, tasks writes.
- Statuses: `Online · Connecting · Reconnecting · Offline · Saving locally · Sync pending · Synchronizing · Synced · Sync failed`.
- Reconnect: exponential backoff with full jitter (base 1s, cap 30s), immediate retry on `online` event.

**As built in Phase 4 M6 (online subset; local persistence comes with the offline phase).** No y-indexeddb or service worker yet: unacknowledged changes live in the open tab only, which is why the client warns on sign-out and on closing the tab while any are pending. The web client (`apps/web/src/lib/collab`) shows:

| Status | Shown when |
|---|---|
| Connecting | first connection, page not loaded yet |
| Saving | connected; some local changes not yet covered by a `persisted` acknowledgement |
| Saved | connected; every local change covered by a `persisted` snapshot (`Y.snapshotContainsUpdate`) |
| Offline | the browser reports no network (changes are kept and sent on reconnect) |
| Reconnecting | the connection dropped; retrying with backoff (1 s to 30 s, jitter), at once on `online` |
| Not saved | changes waiting over 15 s while connected, or refused as too large |
| Lost access / deleted | the server closed the room (`access-revoked`, `not-found`, `document-deleted`); no reconnect, content hidden |
| Signed out | the session could not be refreshed; changes stay in the tab until sign-in |

**As built in Phase 6 M1 (local store).**

`apps/web/src/lib/local`:

- one IndexedDB database per user, `syncspace-local:<userId>`, schema v1, with stores:
  - `meta`: the owner record (checked on every open) and the store's state (last opened, deletion in progress);
  - `docs`: per page, the workspace, the last `persisted` acknowledgement and whether some change made on this device is not in it (`unsynced`);
  - `updates`: Yjs updates, keyed per page;
- opened only for the signed-in user, whom the auth layer sets synchronously when the session changes (any other user is refused), and created only while the session cookie exists (checked inside the creating step);
- writes resolve only after a strict transaction commits;
- sign-out deletes the store (unsynced changes only after the user confirms);
- a session that ends otherwise closes the store and keeps it for its owner;
- other users' stores are deleted after 30 days unopened, but never while they hold unsynced changes (M3).

No server change: content still reaches the server only through the collaboration protocol's checks. A client's sync step 2 is validated like an update (`apps/collab/src/extensions/wire.ts`).

**As built in Phase 6 M2 (the editor stores and recovers; no offline start yet).** `lib/local/doc-persistence.ts`, used by `CollabSession`:

- **Storing.** Every update of the page is queued and appended in order, in one strict transaction with the page record. A change counts as stored only after that transaction completes. A failed write keeps the change in memory, shows "Storage failed" and retries.
- **Recovering.**
  - Before the provider attaches, the stored copy is applied with its own origin, so it is not counted or sent as new.
  - Stored changes not covered by the stored acknowledgement are pending again.
  - The sync exchange then sends the server only what it lacks.
  - A copy that takes over 5 s to read is skipped for this load and kept.
  - A copy with an unreadable row is not applied: it is set aside whole, and the page loads from the server.
  - Restored content shows read-only until the server's copy arrives.
- **Acknowledgements.** `persisted` acknowledgements are recorded with the page.
- **Terminal closes and refusals:**
  - lost access deletes the copy, or sets it aside if it holds unacknowledged changes;
  - `too-large` and `invalid-content` set it aside.

  A page set aside is never restored or re-sent. It counts as unsynced for the sign-out warning. M4 (below) keeps only the user's own edits and shows them.
- **Leaving the page.** The leave-page prompt appears only while a waiting change is not stored on this device.

The indicator now has two dimensions: `data-status` (the server, values above) and `data-local` (`off`, `none`, `saving`, `stored`, `failed`). The labels changed as follows:

| Label | Shown when |
|---|---|
| Syncing… | was "Saving…" |
| Sync failed | was "Not saved" |
| Offline / Reconnecting / Connecting · saving on this device… | |
| Offline / Reconnecting / Connecting · stored on this device | |
| Storage failed | a waiting change could not be written to this device |

"Saved" still means only the server's acknowledgement.

**As built in Phase 6 M3 (offline while the app is open; identity).**

- **Connectivity** (`lib/net/connectivity.ts`): the app counts as online only while the server answers and has confirmed the session. Otherwise it shows "Offline: not verified", server actions are disabled with an explanation, and the API client refuses authenticated calls. The only request made offline is an unauthenticated health probe.
- **Identity.** The access token is bound to its user. Cookies are shared by all tabs, so a refresh answering for another account ends this tab's session. API answers, multi-step uploads, the query cache and each `CollabSession` are bound to the session they began in.
- **Session end.** The app locks, the store closes after starting its last write, and unsynced edits are kept for their user: on the device, or in the tab's memory if they could not be stored. They sync after that user signs in again.
- **Not yet:** starting or reloading the app offline (M7).

**As built in Phase 6 M4 (revoked access, refused edits).**

- **Lost access** is a terminal close from the collaboration server, or a 404 with `DOCUMENT_NOT_FOUND` or `WORKSPACE_NOT_FOUND` from the API. Nothing else deletes a copy. The client asks about every page it holds a copy of at start and whenever it is back online (`lib/local/revalidate.ts`).
- **Refused edits** are those unsaved when access is lost, and those the server refuses (`too-large`, `invalid-content`, or a write dropped on a view-only connection, which Hocuspocus answers with `SyncStatus(false)`). In one transaction the page's copy is deleted and only the user's own unsaved edits are kept, for that user alone.
- **They are never sent again.** The session holding them stops for good. The ids of refused changes stay recorded (`meta`, key `refused:<docId>`), and every session checks its unsaved edits against them before each handshake. If the record can't be read, the page stays disconnected and nothing is sent.
- **Recovery.** A panel lists them as plain text, apart from any page, to copy or delete. They are never deleted by age; only their owner deletes them, there or by confirming a sign-out.

**As built in Phase 6 M5 (several tabs).** `lib/local/tab-sync.ts`, one per open page:

- **Through the store.** A tab commits an edit, then says "changed" on a `BroadcastChannel` per user and page; no content is on it. The other tabs read the new rows, the acknowledgement and the refusals in one transaction, so they never take an edit that isn't stored, or that was refused.
- **Who sends.** Every tab showing an unsaved edit owes it to the server. A connected tab takes an offline tab's edit at once, and one that another connected tab is sending only if it is still unconfirmed after 5 s (that tab crashed or stalled).
- **Copies that are gone.** `meta` holds a number per page (`copy:<docId>`), raised when its copy is deleted or set aside; writes for an older one are refused. Cleanup skips a page open elsewhere: each open page holds a shared Web Lock.
- **Sending.** The provider's document (`CollabSession.remote`) holds only what the server sent or confirmed; the editor's holds everything shown. Unconfirmed edits leave only through `Submissions`: those of one session at a time (`UpdateRow.by`), the next after the server confirmed the last, under a Web Lock and after checking the record of refusals.
- **Refusals.** Exactly what was sent is set aside, never split or sent again. Other sessions' edits weren't in it and are sent later. A tab holding another's refused edit starts over without it.

Tokens are refreshed through `refreshSession()` before the provider sends one that expires within 90 s, and after an `unauthenticated` / `token-expired` refusal (counted once per socket; three in a row mean signed out). A connection whose handshake (authenticated and synced) hasn't finished within 15 s is dropped and retried: the provider would otherwise wait forever on a socket that opened but never answers.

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
- **Files (implemented in Phase 4 M7, see §7a).**

### 7a. Attachments as built (Phase 4 M7)
- **Where things live.** Bytes in a private MinIO/S3 bucket; metadata in `attachments` (V10). The page's Yjs content stores only the attachment id (image nodes: `attachmentId`, `alt`, `width` 25/50/75/100, `align`; file cards: `attachmentId`), never a URL, so links can't outlive access and stored content can't point anywhere else. The nodes render no `src` or `style`; pasted `<img>` tags from elsewhere are dropped by the schema.
- **Upload** (reuses the avatar pipeline): `POST …/uploads` checks EDIT, type, size, the page's file count and the workspace quota (advisory lock), then returns a presigned PUT with the type and length signed; the browser PUTs directly to storage with progress; `POST …/confirm` re-reads the object, decides the type from its bytes (`AttachmentInspector`: PNG/JPEG/WebP signature and full decode via `ImageInspector`; PDF header and trailer), computes SHA-256, writes those exact bytes to a new key only the server writes (queued for deletion first, as a crash backstop), then, in one transaction holding the page's row lock (the lock sharing changes take), re-checks EDIT, inserts the row pointing at the new key and un-queues it. The served object is therefore never the one the presigned PUT can still overwrite (M7 review). The upload key is deleted, and queued for deletion again at the time its URL has expired, so bytes re-sent through the URL after a confirm, a refusal or a revocation can't stay behind untracked. A rejected file is deleted at once; abandoned uploads are swept with the avatar uploads. Confirm is idempotent (`unique(upload_id)`); a confirm that loses a race deletes its own copy. At most `max-concurrent-checks` (default 2) uploads are read and decoded at once per server (`CheckGate`): a ~400 KB progressive 8192×8192 JPEG needs ~400 MB of native memory to decode, so parallel confirms could otherwise exhaust memory; the others wait up to 20 s, then get 503 `UPLOAD_BUSY`.
- **Download.** Every view asks the backend for a link (`…/url`), which checks VIEW on the live page and returns a presigned GET valid 60 s with the stored type and a forced `Content-Disposition` (images inline; PDFs as attachment, or inline for "Open" in a new tab on the storage origin). The web app caches a link for 40 s and asks again when an image fails to load. Revocation, trash and deletion stop new links at once; a link already handed out keeps working until it expires (≤ 60 s after issue), a download started in time completes, and the browser may reuse its cached copy for up to 30 s (`private, max-age=30`). Streaming through the backend would close that gap at the cost of proxying every byte; not done.
- **Lifecycle.** Page trash keeps the rows but refuses access; restore brings them back; purge (page or workspace) deletes the rows by FK cascade or statement. An `AFTER DELETE` trigger queues each object key in `storage_deletions` in the same transaction; deletions run after commit and `AttachmentMaintenance` retries failures with backoff, so storage outages don't leave orphans or fail user actions.
- **Editor.** Uploads from the toolbar (file picker), paste and drop; the Files section on the page lists every file (thumbnail or PDF icon, name, size, date), with Open, Download, Delete (confirmation) and an upload drop zone for editors. Nodes are inserted only after the server accepted the file, at a position tracked as a Yjs relative position (it stays put while others edit), and only if the editor is still open and writable; a failed or cancelled upload never writes to the Yjs document. VIEW and COMMENT see files but get no upload or delete controls (and the API refuses them anyway).
- **Not done:** malware scanning (none; PDF internals are not inspected), image re-encoding or EXIF stripping (images are served as uploaded), thumbnails (the list scales the original), Images pasted into another page by copy-and-paste show as unavailable there (links are page-scoped); duplicates and templates copy their files (below).
- **Copies (M8).** Duplicating a page, saving it as a template or using a workspace template copies each file to a new key (`ObjectStorage.copy`, server-side) with its own row (`source_attachment_id` → the original). Count and quota are checked first, nothing copied otherwise; each new key is queued in `storage_deletions` (1 h grace) **before** it is written, so a crash leaves nothing untracked; the rows are inserted in the page's creating transaction after re-checking the quota under the quota lock, which also un-queues the keys. Anything copied but not recorded (refused, rolled back, failed part-way) is deleted at once. Original and copy never share a key: purging one never touches the other. The page content is rewritten to the copies' ids at first open (§4b).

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
| 4 Documents ✅ *(merged, PR #5)* | *As built (decision A):* page tree, private pages and sharing, collaborative TipTap editor on Yjs/Hocuspocus (single collab instance), Postgres persistence with compaction and commit acknowledgements, backend-authoritative collab authorization and live revocation, presence and cursors, attachments (MinIO), templates and duplicates, server-side Yjs content validation, document audit. *Originally planned:* tree, editor (non-collab), templates, attachments | access tests; editor features working. *Met:* see PROGRESS.md, Phase 4 |
| 5 **Collaboration** 🔄 *(built and merged, PRs #6–#11; gate open)* | *Revised by decision A:* multi-instance fan-out, convergence and chaos testing, collaboration load testing, Scenarios B, F, G (see "Phase 5 scope" below). *Originally planned:* Yjs/Hocuspocus, cursors, presence, persistence, authz, all built in Phase 4 | CRDT convergence tests (concurrent insert/delete, duplicates, restart); Scenario B, F, G in two real browser sessions. *Status:* convergence across instances met locally and in CI; **Scenarios B, F, G blocked** (undefined in the repository) |
| 6 **Offline** | IndexedDB, SW, statuses, reconnect | Playwright offline/refresh/reconnect; Scenario C |
| 7 History & comments | revisions, compare, restore, anchored comments | Scenario D; anchor-survives-edit tests |
| 8 Projects | projects, tasks, Kanban/list/table/calendar | Scenario E (without notification) |
| 9 Notifications & search | outbox, SSE, email, FTS | Scenario E complete; dedupe tests |
| 10 Hardening | authz audit, k6, a11y, query tuning | real benchmark numbers recorded |
| 11 Deploy | images, CI/CD, hosting, monitoring, backups | live URL; health checks |
| 12 QA | Scenarios A–G end-to-end | all pass; README screenshots |

### Sequencing decisions reconciled after Phase 4

The original table above (Phase 0) and the Phase 4 plan (owner-approved 2026-12-11) are the decisions. Two later notes written during implementation disagreed with them; they are corrected, not followed.

- **Multi-instance collab fan-out: Phase 5.**
  - Phase 0 put it in Phase 5 ("Collaboration", with the multi-instance design in §4).
  - Decision A, approved, keeps "Redis fan-out across instances" in Phase 5; Decision F lists "multi-instance fan-out (Phase 5)".
  - The "Phase 11" wording in §4a was written while building M4, with no decision behind it. It mixed up *building* fan-out with *deploying* several instances. Phase 11 still decides how many collab containers run in production (§8). The per-instance heartbeat for several **backend** instances (§4a) remains Phase 11.
- **Revisions: Phase 7.**
  - Phase 0 put them in Phase 7 ("History & comments"), and the dependency graph in the Phase 4 plan (§1.6) agrees.
  - Decision F, approved, says "revisions and comments (7)"; DATABASE.md places `document_revisions` grants in Phase 7.
  - "Revision snapshots come in Phase 5" was written in M6 with no decision behind it. The collab server's capture of revision states (§6) is part of Phase 7.
- **Load testing: split between Phase 5 and Phase 10.** Both sources hold, for different scopes:
  - Decision A keeps "load testing" in Phase 5 for collaboration;
  - Phase 0 puts k6 and "real benchmark numbers recorded" in Phase 10 (hardening) for the whole system.
  - So Phase 5 load-tests the collaboration path it changes, and Phase 10 the whole product. The Phase 5 plan should confirm this split with the owner.

### Phase 5 scope (from the approved decisions)

*Status, 2026-12-21:* planned in `docs/PHASE_5_PLAN_DRAFT.md` (owner decisions 2026-12-14/15)
and built in milestones M0–M8, merged to `main` (PRs #6, #7, #9, #10; post-merge fixes in
PR #11). As built: §4d. The scope below is kept as written before planning; the answers to its
open questions follow it. Phase 5's gate is **not closed**.

What it is meant to cover:

**Already built in Phase 4, so not Phase 5 work:**
- Yjs/Hocuspocus editor and rooms;
- persistence (update log, snapshots, compaction, `persisted` acknowledgement after COMMIT, latest acknowledgement on connect);
- authorization: JWT/JWKS, backend authorize channel, read-only access, Redis revocation with write lease and re-checks;
- presence and cursors (M6, server-stamped);
- server-side content validation (M8).

Convergence is already tested in part:
- concurrent editors over randomized seeds against the validator (M8);
- duplicate delivery, offline edits after compaction and after a restart (M9 collab `consistency`);
- two real browsers editing at once (`editor.spec.ts`);
- 20 concurrent writers as a smoke test (M9 `performance`).

**New in Phase 5:**
1. **Multi-instance collaboration fan-out.** Several collab instances serve one document. Updates and awareness pass between instances through Redis; only the receiving instance persists an update (§4). Revocation, the write lease and the on-connect acknowledgement must hold across instances.
   - §4 names `@hocuspocus/extension-redis`, but it is not in decision E and not installed. Adding it, or another mechanism, is a Phase 5 dependency decision.
   - *As built:* a first-party fan-out with HMAC-signed messages (Option B, approved 2026-12-14); no dependency added. Every instance persists what it holds, with a 2 s delay for peers' changes, which departs from "only the receiving instance persists"; that is plan decision 1b, still **[Proposed]**, awaiting the owner (§4d).
2. **Convergence and chaos testing across instances.**
   - The Phase 0 gate: concurrent insert and delete, duplicates, restart.
   - Extended to several instances with faults: an instance killed mid-store, Redis lost or partitioned between instances, database failures, dropped and reordered messages.
   - The invariants to hold: every client converges; no acknowledged update is lost; nothing is acknowledged before COMMIT.
3. **Load and scalability testing of collaboration:** connections and documents per instance, many writers on one document, fan-out latency between instances, memory per open document, with measured numbers. System-wide k6 benchmarks stay in Phase 10.
4. **Browser-session scenarios B, F and G,** in two real browser sessions (the Phase 0 gate).
   - **They are referenced here but defined nowhere in the repository.** Their requirements must be recovered from the original project brief before Phase 5 is planned, and are not to be inferred.
   - For comparison: Scenario A is described only in part (steps 1–4 in PROGRESS.md, Phase 2, and `e2e/tests/scenario-a.spec.ts`). Scenarios C (Phase 6), D (Phase 7) and E (Phases 8–9) are, like B, F and G, only named.

**Open questions for the Phase 5 plan** (answers as of 2026-12-21):
- the text of Scenarios B, F and G: **still open**; the scenarios stay blocked;
- load targets: starting targets proposed (plan §5.2) and measured locally in M5; **confirmation open** (D-M5-4);
- whether Phase 5 also runs the e2e suite against several collab instances: **yes**, `e2e/tests/multi-instance.spec.ts` (M7), green in CI;
- confirming the load-testing split above: **still open** (plan decision 2b).
