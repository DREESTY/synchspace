# SyncSpace

Real-time collaborative workspace — documents (Yjs/TipTap), projects and tasks, offline-first.

Design docs: [Architecture](docs/ARCHITECTURE.md) · [Database](docs/DATABASE.md) · [API](docs/API_DOCUMENTATION.md) · [Progress](PROGRESS.md)

## Layout

| Path | What |
|---|---|
| `backend/` | Spring Boot 3.5 / Java 21 API — owns all DB migrations (Flyway) |
| `apps/collab/` | Hocuspocus (Yjs) collaboration server, TypeScript |
| `apps/web/` | Next.js 15 App Router frontend |
| `packages/shared/` | Zod schemas and types shared by web + collab |
| `packages/api-types/` | TypeScript types generated from the backend OpenAPI spec |
| `e2e/` | Playwright end-to-end tests against the full local stack |
| `infra/` | Docker Compose for Postgres 16, Redis 7, Mailpit and MinIO; DB role setup |

## Prerequisites

- JDK 21 (`JAVA_HOME` pointing at it) — Maven comes from the wrapper (`backend/mvnw`)
- Node.js ≥ 22.12 and pnpm 10 (`corepack enable` or `npm i -g pnpm`)
- Docker Desktop (running)

## Run locally

```powershell
pnpm install
pnpm infra:up                        # Postgres :5433, Redis :6379, Mailpit :1025 / UI :8025, MinIO :9000 / console :9001
cd backend; .\mvnw.cmd spring-boot:run   # API on :8080 (runs Flyway on start)
pnpm --filter @syncspace/shared build
pnpm dev:collab                      # collab server on :1234
pnpm dev:web                         # web on http://localhost:3000
```

Postgres is published on **5433**, not 5432, so it never collides with a natively installed Postgres.
Override ports and passwords via a root `.env` (see `.env.example`).

### Health endpoints

| Service | URL |
|---|---|
| Backend | http://localhost:8080/api/v1/health · http://localhost:8080/actuator/health |
| Collab | http://localhost:1234/health |
| Web | http://localhost:3000 (sign-in at `/login`; service status at `/status`) |
| Mailpit (dev email inbox) | http://localhost:8025 |
| MinIO console (object storage) | http://localhost:9001 (user `syncspace`, password from `STORAGE_SECRET_KEY`) |
| API docs | http://localhost:8080/swagger-ui |

The API docs (Swagger UI and `/v3/api-docs`) are served in development only. The `prod` profile turns them off unless `SPRINGDOC_API_DOCS_ENABLED=true`.

## Web app

Sign in at http://localhost:3000/login. `/app` opens your last-used workspace, or lists the invitations waiting for you and offers to create one.

| Route | Page |
|---|---|
| `/app/new` | Create a workspace (name, address, description, color, image) |
| `/app/deleted` | Workspaces you deleted; restore within 30 days |
| `/w/{slug}` | Workspace overview: members, pending invitations, your role, recent activity |
| `/w/{slug}/members` | Member directory: search, role filter, sort; change roles, remove, leave |
| `/w/{slug}/invitations` | Invite, resend, revoke; invitations by status (owners and admins) |
| `/w/{slug}/activity` | Audit history with filters and details (owners and admins) |
| `/w/{slug}/settings` | General (including file storage used against the quota), members and invitation policy, security (ownership transfer), danger zone (leave, delete) |
| `/invite#token=…` | Accept or decline an emailed invitation |
| `/w/{slug}/documents` | Pages: the top-level pages you can see; the sidebar holds the full nested tree |
| `/w/{slug}/d/{id}` | A page: live collaborative editor (Yjs), sub-pages, files, sharing, page menu |
| `/w/{slug}/documents/templates` | Built-in and workspace templates; start a page from one |
| `/w/{slug}/documents/trash` | Trashed pages; restore within 30 days or delete for good |
| `/w/{slug}/documents/private` | Private pages' titles and owners, never their content (owners and admins) |

What a page shows follows the permissions the API returns for your role. The API re-checks every request, so a hidden action is a convenience, not the protection. Server state is cached with TanStack Query and dropped on sign-out.

## Documents (Phase 4)

Pages form one nested tree per workspace. A page is **Workspace** (every member, at their role's
level) or **Private** (its owner and the members they grant VIEW, COMMENT or EDIT to). Workspace
owners and admins can see that a private page exists, transfer it and delete it, but never read
its content, not through the API and not through the collaboration server.

- **Content** is a Yjs document, edited live in TipTap and stored by the collab server in
  Postgres (`document_updates` log, compacted into `document_snapshots`). The server checks every
  update against the shared content rules (`packages/shared/src/editor`) before applying it.
- **Save status** is acknowledgement-based: "Saved" means the server has committed your edits.
- **Access changes take effect on open editors** within seconds: the backend publishes revocation
  events on Redis, and the collab server re-checks and closes or narrows the session.
- **Files** (PNG, JPEG, WebP, PDF) are uploaded straight to object storage (MinIO locally) with a
  presigned URL, checked byte by byte on confirm, and served through 60-second links.
- **Templates and copies:** built-in templates, pages saved as workspace templates, and
  duplicates. Files are copied, grants never; copies of private pages are private.

### Collab server settings

Set in the root `.env` (defaults in `apps/collab/src/config.ts`):

| Variable | Default | What |
|---|---|---|
| `COLLAB_PORT` / `COLLAB_HOST` | `1234` / `0.0.0.0` | Where the WebSocket server listens |
| `COLLAB_DATABASE_URL` | the local `syncspace_collab` role on :5433 | Its own least-privilege role |
| `REDIS_URL` | `redis://localhost:6379` | Revocation events |
| `BACKEND_URL` | `http://localhost:8080` | JWKS for tokens and the private authorization channel |
| `COLLAB_SERVICE_TOKEN` | a dev-only value | Shared with the backend's `COLLAB_SERVICE_TOKEN`; must be a 32+ character secret in production |
| `COLLAB_REVOCATION_VERIFY_KEYS` | the development key | The backend's Ed25519 public key(s) for signed revocation messages: base64 SPKI DER, at most 2, comma separated (two only during a rotation). Required in production, where the development key and the published test-vector keys are refused. Production also requires Redis ACLs (only the backend may publish revocations) and NTP on every host (spec §14.4). The backend signs with `SYNCSPACE_REVOCATION_SIGNING_KEY` (base64 PKCS#8 Ed25519 private key, provisioned outside the app; required in production) |
| `COLLAB_MAX_UPDATE_BYTES` / `COLLAB_MAX_DOCUMENT_BYTES` | 1 MiB / 5 MiB | Size limits |
| `COLLAB_PERSIST_DEBOUNCE_MS` / `COLLAB_PERSIST_MAX_DEBOUNCE_MS` | 500 / 2000 | Write batching |
| `COLLAB_COMPACT_AFTER_UPDATES` / `COLLAB_COMPACT_AFTER_BYTES` | 500 / 1 MiB | Compaction thresholds |
| `COLLAB_RECHECK_INTERVAL_MS` | 60000 | Periodic access re-check of open sessions |
| `COLLAB_FANOUT` | `off` | `on` runs several collab instances against one Redis (Phase 5; `docs/ARCHITECTURE.md` §4d). Off: one instance, as in Phase 4 |
| `COLLAB_FANOUT_SECRET` / `COLLAB_FANOUT_SECRETS_ACCEPTED` | the development secret outside production | Shared fan-out key (base64, at least 32 bytes) / up to 2 more keys accepted during a rotation. Required in production, where the development secret and the service token are refused. Never logged |
| `COLLAB_FANOUT_REDIS_URL` | `REDIS_URL` | Redis for the fan-out, if separate |
| `COLLAB_FANOUT_REMOTE_STORE_DELAY_MS` | 2000 | When an instance stores changes it got only from peers (provisional, D4) |
| `COLLAB_FANOUT_MAX_SKEW_MS` / `COLLAB_FANOUT_ANTI_ENTROPY_MS` / `COLLAB_FANOUT_WATCHDOG_MS` / `COLLAB_FANOUT_INITIAL_SYNC_MS` | 30000 / 60000 / 3000 / 1000 | Clock window, repair round, lost-subscription watchdog, catch-up wait before the first sync |
| `COLLAB_INSTANCE_NAME` | none | A label for logs only |
| `NEXT_PUBLIC_COLLAB_URL` (web) | `ws(s)://<page host>:1234` | Browser-facing URL, fixed at build time |

## Checks

```powershell
pnpm lint; pnpm typecheck; pnpm test; pnpm build
cd backend; .\mvnw.cmd verify        # needs Docker (Testcontainers)
```

Collab integration tests run the real server against the local Postgres and Redis (with a fake
backend), including injected database and Redis failures, consistency and performance smoke tests
(the latter print `PERF` lines):

```powershell
pnpm infra:up
pnpm --filter @syncspace/collab test:integration
```

### End-to-end tests (Playwright)

Needs Docker running and both apps built; Playwright starts the backend jar and `next start` itself
(or reuses ones already running on :8080 / :3000).

```powershell
pnpm infra:up
cd backend; .\mvnw.cmd -DskipTests package; cd ..
pnpm --filter "@syncspace/web..." build   # web + the workspace packages it depends on
cd e2e; pnpm exec playwright install chromium   # first time only
pnpm test:e2e
```

Playwright also starts the collab server. To use an installed Edge or Chrome instead of
Playwright's Chromium, set `PW_CHANNEL` (for example `$env:PW_CHANNEL='msedge'; pnpm test:e2e`).

The suite runs against the real stack (Postgres, Redis, Mailpit, MinIO, backend, `next start`),
one worker, no retries. Each test creates its own verified accounts and workspaces through the
public API (`e2e/support/api.ts`, `fixtures.ts`), reads emails (verification, invitations) from
Mailpit's API, and drives the behaviour under test in the browser. Rate-limit counters in the local
Redis are cleared before each test. Direct SQL (`support/services.ts`) is used only to age state
the product can't reach quickly: an expired invitation or session. Document specs also read the
database and list MinIO objects (`support/storage.ts`) to check that stores agree.

| Spec | Covers |
|---|---|
| `scenario-a` | register, verify, sign in, stay signed in, protected pages |
| `sessions`, `password-reset`, `refresh-resilience` | tabs, device revocation, password change/reset, lost or cancelled refresh responses, concurrent refreshes |
| `workspaces` | create, switch, delete (name + password), restore, rename with version conflict |
| `invitations` | invite from the UI, sign in from the email link and accept, decline (home and link), expired, revoked, wrong account, invalid link |
| `members` | role changes and their effect, admin escalation attempts, removal, leaving, ownership transfer |
| `audit` | paging, sort, category/action/person filters, details, access by role, refused attempts recorded |
| `access` | signed-out deep links, open-redirect guard, cross-workspace access, malformed ids, API error recovery, session expiry |
| `responsive` | desktop 1280, tablet 768, mobile 375: navigation (sidebar or drawer), no sideways scrolling, dialogs fit; pages, editor, files, templates, trash |
| `rate-limit` | spoofed `X-Forwarded-For` does not escape per-IP limits |
| `documents`, `collab` | page tree, trash, sharing UI; collab connection, access refusal, server restart |
| `editor` | live editing by two people, save status, read-only access, lost access, offline edits, content rules |
| `attachments`, `templates` | uploads, file links, quota; templates and duplicates with their files |
| `lifecycle` | a page's whole life across backend, Postgres, MinIO and collab, through to purge |
| `revocation` | role, visibility, ownership, session, password, workspace and member changes reach open editors |
| `accessibility` | axe-core WCAG 2.1 A/AA scans of every Phase 4 screen; keyboard use of menus, dialogs, files, templates |

On failure, `e2e/test-results/` holds a trace, a screenshot and the docker service logs for each
failed test (`pnpm exec playwright show-trace <trace.zip>`), and `e2e/logs/backend.log` holds the
backend log when Playwright started the backend. CI uploads both, plus the HTML report, as
`e2e-failure-artifacts`. Don't run `next dev` while running e2e: it overwrites the production build in `.next`.

Regenerate API types while the backend is running: `pnpm --filter @syncspace/api-types generate`.
