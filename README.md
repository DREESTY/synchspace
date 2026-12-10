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

## Checks

```powershell
pnpm lint; pnpm typecheck; pnpm test; pnpm build
cd backend; .\mvnw.cmd verify        # needs Docker (Testcontainers)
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

Emails are read from Mailpit's API. The run clears rate-limit counters in the local Redis first.

Regenerate API types while the backend is running: `pnpm --filter @syncspace/api-types generate`.
