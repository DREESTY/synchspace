# SyncSpace — Project Progress

_Last updated: 2026-12-10 (Phase 2 M4)_

## Milestones
| Phase | Status |
|---|---|
| 0 Architecture & planning | ✅ Approved (owner continued to Phase 1) |
| 1 Foundation | ✅ Merged (PR #1), CI green |
| 2 Authentication | 🟡 In progress on `phase-2-auth` (see below) |
| 3 Workspaces | ⏳ Pending |
| 4 Documents | ⏳ Pending |
| 5 Real-time collaboration | ⏳ Pending |
| 6 Offline-first | ⏳ Pending |
| 7 History & comments | ⏳ Pending |
| 8 Project management | ⏳ Pending |
| 9 Notifications & search | ⏳ Pending |
| 10 Security & optimisation | ⏳ Pending |
| 11 Production deployment | ⏳ Pending |
| 12 Final QA | ⏳ Pending |

## Implemented features (Phase 1)
- **Monorepo:** pnpm workspaces (`apps/*`, `packages/*`), strict shared tsconfig, ESLint 9 flat config (incl. Next plugin), Prettier, `.editorconfig`, `.gitattributes` (LF for `mvnw`/`*.sh`), `.env.example`, README.
- **Backend** (Spring Boot 3.5.16, Java 21, Maven Wrapper 3.3.4 / Maven 3.9.16):
  - `GET /api/v1/health` (200 UP / 503 DOWN), Actuator `/actuator/health` with db + redis components and liveness/readiness probes, `/actuator/prometheus`.
  - RFC 9457 problem+json for all errors with `code` and `traceId`; no stack traces or messages leaked.
  - `X-Request-Id` trace id filter → logging MDC → response header; JSON (ECS) logs under the `prod` profile.
  - Flyway V1 baseline: `citext`, `pg_trgm`, `shedlock`. `ddl-auto=validate`. Flyway runs as `syncspace_migrator`, app as `syncspace_app` (DML only).
  - springdoc OpenAPI at `/v3/api-docs`, Swagger UI at `/swagger-ui`.
- **Collab server** (Hocuspocus 4.10, TypeScript): Zod-validated env, pino logging, `GET /health` probing Postgres (as restricted `syncspace_collab` role) and Redis with timeouts; graceful shutdown. No auth or persistence yet (Phase 5).
- **Web** (Next.js 15.5, React 19, Tailwind 4): status page showing web/backend/collab health; `/api/*` same-origin rewrite proxy to the backend.
- **Packages:** `@syncspace/shared` (health schemas), `@syncspace/api-types` (generated from the live OpenAPI spec).
- **Infra:** `infra/docker-compose.yml` (postgres:16-alpine on 5433, redis:7-alpine on 6379, healthchecks, volumes); init script creating the three DB roles from DATABASE.md with default privileges.
- **CI:** `.github/workflows/ci.yml` — backend `mvnw verify` (Testcontainers) and TS format/lint/typecheck/test/build.

## Test results (run locally 2026-12-10, Windows 11)
| Check | Result |
|---|---|
| Backend `mvnw verify` — `FoundationIntegrationTest` (Testcontainers PG16 + Redis 7) | ✅ 3/3: Flyway baseline applied, health UP with db+redis, 404 is problem+json with traceId |
| `pnpm format:check`, `lint`, `typecheck`, `build` | ✅ all pass |
| `pnpm test` | ✅ 10/10 (shared 3, collab 4, web 3) |
| Manual: all three services against Compose | ✅ backend `/api/v1/health` 200, collab `/health` 200 (postgres UP, redis UP), web status page shows all UP in a browser, `/api/v1/health` via web proxy 200 |
| Manual: Redis stopped | ✅ backend 503 DOWN, collab 503 (redis DOWN); both recover to 200 after restart |
| Manual: DB roles | ✅ `flyway_schema_history.installed_by = syncspace_migrator`; `syncspace_app` has SELECT/INSERT/UPDATE/DELETE only on `shedlock` |
| GitHub Actions CI | ✅ green on PR #1 (after the Maven-wrapper bootstrap fix) |

## Phase 2 — Authentication (in progress)
Decisions (owner-approved 2026-12-10): RS256 JWTs; Google OAuth deferred (schema ready); auth emails via the transactional outbox (V3); Scenario A steps 1–4 = register → verify email → log in → session survives reload; duplicate-email registration returns the same 202, sends **no** email, is audit-logged and IP rate-limited.

| Milestone | Status | Verified by |
|---|---|---|
| M1 Schema: V2 identity, V3 audit_logs + outbox_events, entities, Testcontainers with real DB roles | ✅ | `mvnw verify` 10/10 (2026-12-10) |
| M2 Security core: RS256/JWKS, session-bound access tokens, Argon2id, password policy, rate limiter, CSRF filter, audit, outbox, SMTP/Mailpit | ✅ | `mvnw verify` 41/41 (2026-12-10); Mailpit healthy in Compose |
| M3 Auth endpoints: register, verify-email, resend-verification, login, refresh (rotation + reuse detection), logout, forgot/reset password; auth email templates | ✅ | `mvnw verify` 69/69 (2026-12-10); manual register → Mailpit → verify → login against Compose |
| M4 Account endpoints: `GET/PATCH /me`, `POST /me/password`, `POST /me/email`, `GET /me/sessions`, `DELETE /me/sessions/{id}`, `DELETE /me/sessions?others=true` | ✅ | `mvnw verify` 79/79 (2026-12-10) |
| M5 Frontend | ⏳ | |
| M6 E2E + CI | ⏳ | |

M1 test evidence (`SchemaIntegrationTest`, `FoundationIntegrationTest`): Flyway V1–V3 installed by `syncspace_migrator`; app connects as `syncspace_app`; Hibernate `validate` passes; email unique + case-insensitive (lookup by lower/upper case); username format enforced by DB; app role gets *permission denied* on UPDATE/DELETE of `audit_logs`; trigger blocks UPDATE/DELETE even for the owner role; refresh-token hash must be 32 bytes; collab role denied on `users`. Anonymous request to an unknown route now returns 401 (was 404 in Phase 1) — no route-existence leak.

Found and fixed in M1: JDBC binds strings as varchar, so `citext = varchar` compared case-sensitively; email/username lookups now cast to citext.

M2 test evidence:
- `JwtTokenTest`: RS256 + `kid` (RFC 7638 thumbprint) + `sub`/`sid`/`ver`/`aud`/15-min lifetime; rejects foreign-key, expired, wrong issuer/audience tokens; previous key still verifies (rotation); JWKS has no private members.
- `SecurityChainIntegrationTest`: JWKS public with `max-age=300`; valid token on a live session → 200; missing/garbage token → 401 problem+json with `WWW-Authenticate: Bearer`; **revoked session and `token_version` bump invalidate existing access tokens immediately**; token claiming another user's session or a DISABLED user → 401; `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`; `/actuator/prometheus` no longer public (closes Phase 1 issue #6).
- `CsrfProtectionFilterTest`: refresh/logout need an exact allow-listed `Origin` (rejects missing, foreign, and `localhost:3000.evil.example`) **and** matching `X-CSRF-Token`/`ss_csrf`; other paths untouched.
- `SecurityPrimitivesTest`: Argon2id `m=19456,t=2,p=1`, salted; password policy (length by code points, common/trivial, personal info); 256-bit base64url tokens → 32-byte SHA-256; `X-Forwarded-For` ignored from untrusted peers and walked right-to-left from trusted ones; AES-GCM seal/open with tamper detection.
- `RateLimiterIntegrationTest` (real Redis): limit then 429 with `Retry-After`; independent subjects/policies; keys expire with the window.
- `OutboxIntegrationTest` (real Postgres): secret encrypted at rest, delivered exactly once, secret field scrubbed after delivery; rolled-back transaction writes no event; SMTP failure backs off and retries without duplicates; enqueue outside a transaction is refused.

M3 test evidence (all over real HTTP against Testcontainers Postgres + Redis, each test with its own client IP):
- `RegistrationIntegrationTest` (9): verification email links use `#token=` fragments and only the token hash is stored; sealed token scrubbed from the outbox after delivery. **Duplicate email (any case) → byte-identical 202 body, no email to anyone, no second user, `auth.register.duplicate_email` audit row with hashed email + IP hash, raw email never in the audit log.** Taken username → 409 (checked before the email). Weak password → 422 `WEAK_PASSWORD`; invalid fields → 400 with per-field errors. 11th registration from one IP → 429 with `Retry-After`. Verification token single-use; expired/unknown → 400 `INVALID_TOKEN`; unverified login → 403 `EMAIL_NOT_VERIFIED` (only after a correct password). Resend: same 202 for known/unknown emails, invalidates the previous link, sends nothing to verified accounts, 4th per account per hour → 429.
- `SessionLifecycleIntegrationTest` (13): login returns access token + user, `Cache-Control: no-store`, no refresh token in the body; `ss_rt` is `HttpOnly; Secure; SameSite=Lax; Path=/api/v1/auth`, session-scoped unless "remember me" (`Max-Age=2592000`); `ss_csrf` readable by JS. Wrong password vs unknown email → identical 401. 10 failures lock the account for the window even from new IPs; 31st attempt per IP → 429. **Refresh using cookies only (page reload) works and rotates the token within one family.** Refresh/logout without Origin+CSRF or with a header that doesn't match the cookie → 403, and the refresh token is not consumed. **Replaying a rotated refresh token → 401, cookies cleared, family + session revoked (`REFRESH_TOKEN_REUSE`), the legitimate holder's newer refresh token and all access tokens of that session stop working, audit row written.** Expired/missing refresh token → 401. Logout revokes only the current session (another device keeps working). Disabled account → refresh 401, login 403 `ACCOUNT_DISABLED`.
- `PasswordResetIntegrationTest` (6): forgot-password gives the same 202 for known/unknown emails and emails only real accounts (30-minute link). A weak new password → 422 without consuming the token. **Reset revokes every session on every device (access + refresh), old password stops working, new one works, link is single-use, "password changed" notice sent, audited.** A newer link invalidates older ones; expired link → 400. A reset link also verifies a pending account. Limits: 3 per account per hour across IPs, 10 per IP per hour.
- Manual (Compose + Mailpit v1.27.11, backend jar on :8089): register 202 → email from `SyncSpace <no-reply@syncspace.local>` in Mailpit → token from the link → verify-email 200 → login 200. Dev JWT key written to the gitignored `backend/.local/`.

M4 test evidence (`AccountIntegrationTest`, 10):
- `/me` needs a bearer token (401 otherwise) and never exposes `passwordHash`/`tokenVersion`.
- PATCH: trims names, validates the time zone (IANA) and username format, returns 409 `USERNAME_TAKEN` case-insensitively, and returns 409 `VERSION_CONFLICT` for a stale `version`. Every successful edit, including profile-only ones, advances `version` exactly once.
- Password change:
  - Wrong current password → 400. Weak or unchanged new password → 422.
  - On success, the old access token dies and a new one for this session is returned (`no-store`). This session can still refresh. **Every other session is revoked (access + refresh).** A notice email is sent.
  - Limited to 10 per user per hour.
- Email change:
  - Needs the current password; the same address → 400.
  - **An address that's already in use gets the identical 202 and no email is sent.**
  - Otherwise a link goes to the new address and nothing changes until it's clicked. Then login works with the new address only and the old address is notified.
  - If someone registers the address in the meantime, the link fails with 409 `EMAIL_UNAVAILABLE`.
- Sessions: listed with a `current` flag and no IP data. Revoking one kills its access and refresh tokens immediately while other devices keep working. "Sign out others" keeps only the caller. Revoking another user's session → 404.

Found and fixed in M4: forcing a version bump with `OPTIMISTIC_FORCE_INCREMENT` incremented again at commit, so the client got a stale `version`. The update now takes a row lock (`FOR UPDATE`), checks the version, and marks the entity modified so `@Version` advances once. This also removes the check-then-update race.

Deferred from the documented `/me` surface, as each depends on later phases: `POST /me/avatar` (attachments, Phase 4) and `DELETE /me` (sole-OWNER check, Phase 3).

Known limits (by design, to revisit): rate-limit windows are fixed, not sliding; the duplicate-email path does the same Argon2 work as the new-account path, but its response timing isn't measured by a test. Concurrent refreshes from two tabs of one browser are treated as reuse by the server, so the client must serialise them (Web Locks, M5).

## Outstanding issues / blockers
1. ~~No GitHub remote, so the Phase 1 gate "CI green" is unverified.~~ — resolved: remote `origin` added, CI green on PR #1, merged.
2. ~~Local PATH selects JDK 20~~ — resolved (corrected 2026-12-10). Temurin JDK 21.0.13 is installed and is first in the machine PATH, ahead of Oracle's `javapath`; `JAVA_HOME` (machine) points to it. Verified in a fresh environment: `java -version` and `javac -version` report 21.0.13.1, and plain `java -jar` starts the backend. Oracle JDK 20 remains installed but is no longer selected by new terminals. (The earlier report came from a shell session that predated the JDK 21 install.)
3. Docker Hub pulls from this network stall intermittently; Testcontainers aborts after 30 s. Pre-pulling `postgres:16-alpine` / `redis:7-alpine` with `docker pull` works around it.
4. Repo lives in Dropbox — `node_modules`/`target`/`.next` should be excluded from sync.
5. Next.js `output: 'standalone'` needs symlink rights on Windows, so it's opt-in (`NEXT_OUTPUT_STANDALONE=true`) for the Phase 11 image build.
6. `/actuator/prometheus` is unauthenticated; restrict in Phase 2/10 when security lands.

## Architecture decisions
See `docs/ARCHITECTURE.md` §9. Deviations from the original brief:
- y-indexeddb (not Dexie) for Yjs document state; Dexie for metadata/outbox.
- SSE (not Spring WebSocket/STOMP) for notification push.
- Next.js `/api` rewrite proxy so refresh cookies are first-party.
- Revisions stored as full state + ProseMirror JSON; diffs computed on JSON, not Yjs snapshots.

Phase 1 implementation notes:
- Flyway V1 is a minimal baseline; each feature's tables arrive with its phase (V2 = auth).
- Postgres published on host port 5433 to avoid native installs on 5432.
- Candidate ADR: Spring Boot 3.5 → 4.x (3.5 is past OSS support).

## Open questions for the owner
1. Private-doc visibility for workspace OWNER/ADMIN (proposed: no read access; may delete/transfer, audited) — needed by Phase 4.
2. Hosting budget for Phase 11.
3. Spring Boot 3.5 vs 4.x.

## Next steps
- Add a GitHub remote, push, confirm CI green → close Phase 1.
- Phase 2 — Authentication (V2 identity tables, register/verify/login/refresh/logout/reset, JWKS).
