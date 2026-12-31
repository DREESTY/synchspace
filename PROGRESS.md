# SyncSpace — Project Progress

_Last updated: 2026-12-31 (Phase 6 M0–M2 merged in PR #13, a Phase 5 fan-out fix in PR #14; M3 merged in PR #15; M4 merged in PR #16, its fail-closed follow-up in PR #17; M5 implemented, awaiting review; Phase 5 status unchanged)_

## Milestones
| Phase | Status |
|---|---|
| 0 Architecture & planning | ✅ Approved (owner continued to Phase 1) |
| 1 Foundation | ✅ Merged (PR #1), CI green |
| 2 Authentication | ✅ Merged (PR #2), CI green |
| 3 Workspaces | ✅ Merged (PR #3), CI green; post-merge flaky e2e and a leave-flow cache bug fixed in PR #4 |
| 4 Documents | ✅ Merged (PR #5, merge commit `b3d0979`, 2026-12-13), CI green; plan: `docs/PHASE_4_PLAN.md` (approved 2026-12-11) |
| 5 Real-time collaboration | 🔄 Built, gate open: distributed collaboration (scope: `docs/ARCHITECTURE.md` §11). M0 merged (PR #6); M1 spike done; M2–M5 merged (PRs #7, #9); M6–M8 merged (PR #10); post-merge e2e fixes merged (PR #11); `main` CI #26 green. The gate stays open: Scenarios B, F, G blocked; Phase 5 decisions open. Plan and specification are DRAFTs: `docs/PHASE_5_PLAN_DRAFT.md`, `docs/PHASE_5_FANOUT_SPEC_DRAFT.md` |
| 6 Offline-first | 🔄 In progress: M0 spike, M1 local store and M2 editor persistence merged (PR #13, merge commit `4375f96`, 2026-12-23); `main` CI #35 green after PR #14. M3 merged (PR #15, merge commit `1d18dbc`), `main` CI #37 green. M4 merged (PR #16, `adb7fd3`), then its fail-closed follow-up (PR #17, `610da0f`); `main` CI #42 green. M5 implemented on `phase-6-m0-m2`, not merged. Plan: `docs/PHASE_6_PLAN_DRAFT.md` (DRAFT; decisions 6.1–6.12 approved as provisional constraints). Scenario C blocked |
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
- **Collab server** (Hocuspocus 4.10, TypeScript): Zod-validated env, pino logging, `GET /health` probing Postgres (as restricted `syncspace_collab` role) and Redis with timeouts; graceful shutdown. No auth or persistence yet (Phase 5 at the time; built in Phase 4 under decision A).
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

## Phase 2 — Authentication (merged, PR #2)
Decisions (owner-approved 2026-12-10): RS256 JWTs; Google OAuth deferred (schema ready); auth emails via the transactional outbox (V3); Scenario A steps 1–4 = register → verify email → log in → session survives reload; duplicate-email registration returns the same 202, sends **no** email, is audit-logged and IP rate-limited.

| Milestone | Status | Verified by |
|---|---|---|
| M1 Schema: V2 identity, V3 audit_logs + outbox_events, entities, Testcontainers with real DB roles | ✅ | `mvnw verify` 10/10 (2026-12-10) |
| M2 Security core: RS256/JWKS, session-bound access tokens, Argon2id, password policy, rate limiter, CSRF filter, audit, outbox, SMTP/Mailpit | ✅ | `mvnw verify` 41/41 (2026-12-10); Mailpit healthy in Compose |
| M3 Auth endpoints: register, verify-email, resend-verification, login, refresh (rotation + reuse detection), logout, forgot/reset password; auth email templates | ✅ | `mvnw verify` 69/69 (2026-12-10); manual register → Mailpit → verify → login against Compose |
| M4 Account endpoints: `GET/PATCH /me`, `POST /me/password`, `POST /me/email`, `GET /me/sessions`, `DELETE /me/sessions/{id}`, `DELETE /me/sessions?others=true` | ✅ | `mvnw verify` 79/79 (2026-12-10) |
| M5 Frontend: register, check-email, verify-email, login, forgot/reset password, `/app`, settings (profile, security: password, email, sessions); in-memory access token, cross-tab refresh | ✅ | JS tests 72/72 (shared 10, collab 4, web 58), stable over 5 consecutive full-workspace runs; lint/typecheck/build clean; manual browser run of Scenario A 1–4 against Compose + Mailpit (2026-12-10) |
| M6 Playwright e2e (Scenario A 1–4, password reset, two tabs, session revocation, password change, rate-limit spoofing) + CI `e2e` job | ✅ locally · ⏳ CI | `pnpm test:e2e` 7/7 in 3 consecutive runs with Edge and 1 run with Playwright Chromium 1255 (2026-12-10); JS unit tests 74/74; CI job not yet run (CI triggers on PRs and `main` only) |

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

M5 — what the frontend does:
- **Token handling.** The access token lives only in module memory (`lib/auth/token-store.ts`), never in localStorage, sessionStorage or a JS-readable cookie. On a page load the session is restored through the HttpOnly `ss_rt` cookie.
- **Refreshing.**
  - In one tab, concurrent callers share a single refresh request.
  - Across tabs, refreshes are serialised with the Web Locks API, so each tab sends the cookie its predecessor just rotated.
  - Tokens are refreshed 60 s before expiry, and any 401 triggers one retry after a refresh, with no loop.
  - Sign-in and sign-out propagate to other tabs via BroadcastChannel.
- **Failures.** A network or 5xx error during session restore shows "We couldn't reach SyncSpace" with a Retry button; the user is not logged out.
- **Emailed links.** Tokens are read from `#token=` and immediately removed from the address bar and history. Verification is submitted once, even under React StrictMode.
- **Redirects.** `next` only accepts same-origin paths.
- **Forms and accessibility.** Forms use react-hook-form with the shared zod schemas from `@syncspace/shared/auth`, which mirror the server rules (code-point length, username pattern). Server field errors such as `WEAK_PASSWORD` and `USERNAME_TAKEN` are mapped onto the right input and focused. Every input has a label and is wired with `aria-invalid` and `aria-describedby`. Errors use `role=alert` and notices `role=status`. There's a skip link, visible focus rings and a reduced-motion setting. The password visibility toggle is labelled and uses `aria-pressed`.
- **Theme.** Light/dark tokens follow the OS, and the user's saved theme overrides them. The preference is kept on the device and applied before first paint.
- **Moved page.** The Phase 1 status page moved from `/` to `/status`; `/` is now a landing page.

M5 test evidence:
- `session.test.ts` (7):
  - single-flight within a tab, and no network call when there is no session cookie;
  - the CSRF header is sent and the token is never persisted;
  - **two "tabs" refreshing at once against a server double with real rotation and reuse detection: with Web Locks both succeed and there are 0 reuse events. The control run without locks trips reuse detection, which shows the lock is what prevents it**;
  - 401 or 403 means signed out, while 5xx or a network error keeps the session;
  - logout clears memory and notifies the other tabs.
- `client.test.ts` (6): bearer attached, never sent to public auth endpoints, one refresh-and-retry on 401 with no loop, proactive refresh, 204 and network handling.
- Component tests:
  - login (6): accessible validation and focus, safe `next` (`//evil.example` → `/app`), credential and rate-limit banners, resend for unverified accounts, password toggle.
  - register (4): client errors, server field mapping, no email in the URL.
  - reset (4): missing token, fragment removed, mismatched confirmation caught locally, weak password mapped to the field, expired-link recovery.
  - route guard (5): restore on load, redirect with `next`, no logout when offline plus Retry, "signed out" vs "session ended" redirects.
- Utilities: safe redirect, CSRF cookie parsing, fragment token, user-agent labels, error mapping, theme boot script.
- Manual run (Chromium in the app's browser pane; backend jar on :8080, `next start` on :3000, Compose Postgres, Redis and Mailpit):
  - **Scenario A.** Register → `/check-email` → link taken from Mailpit's API → `/verify-email` shows "Your email is verified" and the token is gone from the URL → sign in → `/app` → **reload: still signed in (one refresh call)**. JS can read only `ss_csrf`, and there's no JWT in either storage.
  - **Two tabs.** A second tab restored the same session. Reloading both tabs at the same moment rotated the token without a single `auth.refresh.reuse_detected`, and the session stayed live. Signing out in one tab sent both tabs to sign-in.
  - **Mobile (375 px).** No horizontal overflow, and the settings nav collapses to tabs. The profile theme change was saved, applied and announced.
  - The console showed no errors.

Found and fixed in M5:
1. After an intentional sign-out the route guard's redirect beat the "signed out" notice. The auth context now records why a session ended (`logout` vs `expired`).
2. A flaky test (failed 1 time in 6 under full-workspace load) turned out to be a real race: a ref updated in an effect lagged a render, so a session lost right after sign-in was misreported. It's now set synchronously, and the suite passed 5/5 consecutive full runs afterwards.
3. The theme was applied only on the settings page; it's now persisted on the device and applied before first paint.
4. jsdom 31 needs Node ≥ 22.22.2 (local Node is 22.17.1), so jsdom is pinned to 27.4.

M6 — end-to-end tests (`e2e/`, Playwright 1.65), against the real stack: backend jar, `next start`, and Compose Postgres, Redis and Mailpit. Emails are read from Mailpit's API.
- `scenario-a.spec.ts`:
  - **Scenario A 1–4** through the UI: register, check-email, sign-in blocked until verified, verify via the Mailpit link (token removed from the URL), sign in.
  - Cookie attributes: `ss_rt` is HttpOnly, Secure, SameSite=Lax, `Path=/api/v1/auth`. No JWT is readable by JS.
  - **The reload restores the session (refresh returns 200)**, and a deep link opened in a new tab works too.
  - Protected pages redirect to sign-in and come back afterwards.
- `password-reset.spec.ts`: forgot → email → reset.
  - A weak password is rejected without consuming the link.
  - Another device's session ends.
  - The old password fails and the new one works.
  - The link is single-use, and a "password changed" email is sent.
- `sessions.spec.ts`:
  - Two tabs reload simultaneously 3 times and stay signed in, so rotation never trips reuse detection. Signing out in one tab signs out the other.
  - Revoking another device from Security settings ends that device's session.
  - A password change keeps this session and signs out the others.
- `rate-limit.spec.ts`: 21 requests, each with a different spoofed `X-Forwarded-For`/`X-Real-IP`/`Forwarded`, still hit the per-IP limit (the 21st → 429).
- CI job `e2e`: Compose up, backend jar (`-DskipTests`; the backend job runs the tests), web build, `playwright install --with-deps chromium`, run. On failure it uploads the HTML report and dumps the service logs.

**Security bug found and fixed in M6:** per-IP rate limits could be bypassed through the web proxy.
- The Next.js rewrite proxy *appends* to a client-supplied `X-Forwarded-For`. The backend trusts the proxy hop, so it took the client-chosen value as the client IP.
- Reproduced: 12 registrations with spoofed headers all got 202 and created 12 limiter buckets.
- Fix: `apps/web/src/middleware.ts` strips client forwarding headers on `/api/*`. After the fix, the same attack produced 1 bucket and requests 11–12 got 429.
- Covered by a middleware unit test and the e2e regression test above. ARCHITECTURE.md now documents the production setting (`TRUST_UPSTREAM_FORWARDED_FOR`).
- M2's backend tests only covered the backend in isolation, which is why this wasn't caught earlier.

Other M6 notes:
- Local runs can use an installed Chromium-based browser (`PW_CHANNEL=msedge`), because Playwright's 172 MB Chromium download took over 30 minutes on this network. CI always uses the pinned Chromium.
- Next.js's route announcer also has `role="alert"`, so e2e alert locators are scoped to `main`.
- First CI run on PR #2 (run 48427989372): backend ✅, TypeScript ✅, e2e ❌. The e2e job built only `@syncspace/web`, and `@syncspace/shared` resolves at runtime to its `dist/`, which hadn't been built ("Module not found: Can't resolve '@syncspace/shared'"; reproduced locally by removing `dist/`). Fixed with `pnpm --filter "@syncspace/web..." build`, which builds workspace dependencies first. README had the same command and was corrected too.
- Each run clears the rate-limit keys in the local Redis (global setup), because all browser traffic arrives from the same local proxy address.

Known limits (by design, to revisit): rate-limit windows are fixed, not sliding; the duplicate-email path does the same Argon2 work as the new-account path, but its response timing isn't measured by a test. Concurrent refreshes from two tabs of one browser are treated as reuse by the server, so the client serialises them (Web Locks, verified in M5). Browsers without Web Locks (very old ones) fall back to per-tab single-flight only. If a refresh response is lost in transit after the server rotated the token, the next refresh looks like reuse and ends the session, so the user signs in again; a short reuse grace window could soften this later. The theme boot script is inline, so the Phase 10 CSP will need its hash.

## Phase 3 — Workspaces (merged, PR #3)
Decisions (owner-approved 2026-12-10): extend the append-only `audit_logs` (no second audit table); workspace avatars via MinIO and an S3-compatible storage abstraction (PNG/JPEG/WebP, ≤ 1 MB, contents validated, private, short-lived presigned URLs); only the owner grants or revokes ADMIN, admins manage editors and viewers; deleted workspaces restorable for 30 days, then purged to a tombstone; Radix UI primitives for dialogs, menus and popovers.

| Milestone | Status | Verified by |
|---|---|---|
| M1 Schema + domain: V4 (workspaces, memberships, invitations, `audit_logs` FK + `trace_id`, `user_profiles.last_workspace_id`), entities, repositories, permission policy, slug rules | ✅ | `mvnw verify` 142/142 (63 new) (2026-12-10); V4 applied to the existing local Phase 2 database (54 users, 170 audit rows kept) |
| M2 Workspace APIs (create, list, resolve, get, update, archive, restore, delete, switch) + avatar storage (MinIO, presigned URLs, content validation) + purge job | ✅ | `mvnw verify` 175/175 (2026-12-10; 33 new: API 17, avatar 6, image 10); backend started against Compose: V5 applied, bucket created, anonymous bucket read 403 |
| M3 Member directory (search, role filter, 3 sorts, keyset pagination, role counts), member lookup, leave; authorization documented (ARCHITECTURE §3a) | ✅ | `mvnw verify` 182/182 (2026-12-10; 7 new) |
| M4 Invitations: create, list, resend (token rotation), revoke; anonymous preview; accept/reject by token or from `/me/invitations`; emails via the outbox; expiry sweeper; rate limits | ✅ | `mvnw verify` 200/200 (2026-12-10; 18 new) |
| M5 Role changes, member removal, ownership transfer (password, workspace version, row locks), notification emails to the affected people | ✅ | `mvnw verify` 214/214 (2026-12-10; 14 new: 12 integration, 2 unit) |
| M6 Audit history API (filters, keyset paging both directions, V6 indexes), before/after values, metadata redaction, refused-attempt auditing, security hardening (body size cap, prod API docs off, SQL hygiene) | ✅ | `mvnw verify` 256/256 (2026-12-10; 42 new); JS lint, format, typecheck, 74 tests and builds pass; V6 applied to the local DB (170 audit rows kept) |
| M7 Workspace frontend: shell (sidebar, switcher, breadcrumbs, notifications, theme, mobile drawer), dashboard, creation with image upload, members, invitations, invite acceptance, settings (general, members and invitation policy, security and ownership transfer, danger zone), deleted workspaces, audit history | ✅ | JS tests 147/147 (web 133: 60 existing + 73 new in 12 files; shared 10; collab 4), stable over 2 consecutive runs; format, lint, typecheck and builds pass; backend `mvnw test` 256/256 (no backend changes); every flow exercised in a browser against the real backend with four test accounts (2026-12-10) |
| M8 Full-stack integration + Playwright: reusable fixtures, 25 new browser scenarios (workspaces, invitations, members and roles, audit, access and errors, session expiry, responsive, refresh resilience), refresh-token retry window (V7), CI failure artifacts | ✅ | Playwright 32/32 against the real stack (Postgres, Redis, Mailpit, MinIO, backend jar, `next start`); backend `mvnw verify` 264/264 (8 new in `RefreshRetryIntegrationTest`); JS 149/149 (web 135); format, lint, typecheck and builds pass (2026-12-10) |
| M9 Review follow-ups: V7 upgrade coverage (`MigrationUpgradeIntegrationTest`), production-only security settings listed in `.env.example` | ✅ | Commit `f590528`, merged with Phase 3 in PR #3 (`fde7f22`), CI green on PR #3; test counts for this commit were not recorded here |

M1 details:
- **Database invariants** (`WorkspaceSchemaIntegrationTest`, 14 tests, raw SQL as the app role so no service code masks a gap):
  - at most one OWNER per workspace, and `owner_id` must match it at commit. A workspace without an owner membership, a mismatched owner, and deleting or demoting the owner's membership are all rejected; a transfer done in one transaction (demote, promote, move `owner_id`) is accepted;
  - one membership per user per workspace, and only the four roles;
  - status columns must agree with their timestamps, and only purged rows lose their slug;
  - slug format and uniqueness;
  - one pending invitation per email (case-insensitive) per workspace, allowed again once answered; OWNER can't be invited; token hashes must be 32 bytes and unique;
  - audit rows must reference a real workspace and record the trace ID; UPDATE/DELETE stay blocked for the app role and the migrator;
  - the app role can't alter or drop constraints and indexes.
- **Upgrade path** (`MigrationUpgradeIntegrationTest`): a fresh database migrated to V3, seeded with Phase 2 data, then migrated to V4. Data is kept, the old user can own a workspace, and the audit protections still hold.
- **Policy** (`WorkspacePolicyTest`): the permission matrix and every actor × target × new-role combination for role changes and removals, against an explicit allow-list. Nobody changes their own role; OWNER is only reachable by transfer; admins can't touch admins or the owner; the owner can't leave.
- **Slugs and state machines** (`SlugsTest`, `WorkspaceDomainTest`): slug derivation, including accents, reserved words, non-Latin names and length limits; archive, delete, restore and purge transitions; invitations are single-use, expire at `expires_at`, and a resend rotates the token.
- **Security review:** invariants are enforced in the database as well as the service. Tokens are stored only as hashes. The audit table's append-only protections are unchanged (ALTER TABLE ADD COLUMN and ADD CONSTRAINT don't fire its row triggers). Workspace rows are never hard-deleted, so the audit FK never forces an audit change.
- **Deviation from the plan:** no separate `target_type`/`target_id` columns. The existing `resource_type`/`resource_id` columns already name the target, so adding new ones would duplicate them.

M2 details:
- **Authorization** goes through `WorkspaceAccess` twice: Spring method security (`@PreAuthorize("@workspaceAccess.check(#id, …)")`) at the controller, then again inside the service transaction, locking the workspace row for writes. Non-members, and archived or deleted workspaces, get the same 404 as an unknown id, with an identical body. Members without the permission get 403. Archive, restore and delete see archived or deleted workspaces only for their owner.
- **Tested:**
  - every workspace endpoint returns 404 to a non-member;
  - editors and viewers get 403 on every write; admins can edit settings but can't archive or delete;
  - preferences are hidden from editors and viewers;
  - slug derivation and collisions, including 8 parallel creates with the same name, which got 8 distinct slugs;
  - reserved and invalid slugs; input validation;
  - the create rate limit (10/h) and the 20-owned-workspaces quota;
  - version conflicts (409); audit metadata, including that no-op updates aren't audited;
  - archive hides the workspace from everyone, including the owner, until restored;
  - delete requires the password (failed attempts are audited) and the exact name; the deleted workspace is restorable; the purge leaves a tombstone, frees the slug, keeps the audit trail, and blocks restore afterwards.
- **Avatars:** the server hands out a presigned PUT for a server-generated key, with Content-Type and Content-Length signed. The browser uploads directly. On confirm, the server re-reads the object and fully decodes it: JDK ImageIO for PNG/JPEG, TwelveMonkeys for WebP, after a RIFF header check. The format must match the declared type, and dimensions must be 16–4096 px with the size checked before decoding. Downloads are 10-minute presigned GETs; the bucket is private.
  - Tested against real MinIO: all three formats round-trip; unsigned access is refused (403); the previous avatar object is deleted; SVG/HTML declared as PNG, JPEG declared as PNG, truncated WebP and too-small images are all rejected (422) and their objects deleted; GIF/SVG types and oversize declarations are refused before upload.
  - The storage itself rejects a different Content-Type or extra bytes (403). Uploads are tied to their workspace and uploader and work once. URLs expire. Abandoned uploads are swept.
- **Storage abstraction:** `ObjectStorage` (interface) with `S3ObjectStorage` (AWS SDK v2, path-style for MinIO). Production points `STORAGE_*` at AWS S3, R2 or any S3-compatible provider. The prod profile refuses `dev-only` storage secrets and auto-creating buckets.
- **Infra findings:**
  - MinIO no longer publishes official images (Docker Hub and Quay removed them in 2025). Compose and Testcontainers use Chainguard's free, maintained build `cgr.dev/chainguard/minio` (the release tested here is 2026-12-07).
  - The AWS SDK's default Apache HttpClient 5 changed Spring's client auto-detection, so `TestRestTemplate` silently retried 429 responses after `Retry-After` (an hour). The test run hung until I spotted it. The SDK now uses its URLConnection client and the Apache clients are excluded.
- **Bugs found by the new tests and fixed:** double-hyphen slugs passed request validation and were then reported as "reserved"; mixed-case allowed email domains were rejected before being normalised.
- **Known limits:** a presigned avatar URL works for anyone who has it until it expires (10 minutes). The purge job runs hourly, so deletion happens up to an hour after `purge_after`.

M3 details (`MembershipIntegrationTest`, 7 tests):
- **Directory:** search, role filter, name/role sorts; keyset pages of 2 with no gaps or duplicates; a cursor is bound to its sort; forged or garbage cursors return 400; `limit` is clamped to 1–100; `%` in a search is escaped, not a wildcard; role counts are returned.
- **Email privacy:** only the owner and admins see member emails or can search by email. Editors and viewers see names and usernames.
- **Tenant isolation:** asking workspace A about a member of workspace B returns 404 `MEMBER_NOT_FOUND`; B's member list returns 404 `WORKSPACE_NOT_FOUND`.
- **Several workspaces:** one user is OWNER, ADMIN and VIEWER in three workspaces, and admin rights in one grant nothing in another.
- **Leaving:** access ends immediately, the last-workspace pointer is cleared, and the event is audited. The owner gets 403 `OWNER_CANNOT_LEAVE`. Four parallel leaves give exactly one 204 and three 404s, with one audit row.
- **Immediate revocation:** after the membership row is deleted, the same access token gets 404 on the next request; after a demotion, it gets 403.
- **Security review:**
  - authorization runs at the method-security layer and again inside the transaction, against the locked row for writes;
  - the directory is filtered by the path's workspace ID in SQL (no IDOR);
  - search input is length-capped and its LIKE wildcards escaped;
  - cursors are validated and only feed bound parameters;
  - the admin/owner rules for role changes and removal are already in `WorkspacePolicy`, and their endpoints arrive in M5.

M4 details (`InvitationIntegrationTest`, 18 tests):
- **Lifecycle:** create, email (link in the URL fragment), anonymous preview, accept → membership with the invited role and `invited_by`, audit `invitation.created` / `invitation.accepted` / `member.joined`. Using a link a second time gives 410. Only the token's SHA-256 is stored; the sealed token is removed from the outbox after delivery. The audit log holds the invitation id, not the email address.
- **No account enumeration:** inviting an address with or without an account returns the same status, fields and email. Someone who signs up later with the invited address can accept.
- **Recipient checks:** the signed-in user's verified email must match the invitation. A different user gets 403 `INVITATION_EMAIL_MISMATCH` with a masked hint; an unverified email gets 403; anonymous gets 401. Unknown tokens get one uniform 404; malformed tokens get 400.
- **Who may invite:** editors and viewers get 403 and outsiders 404. Admins invite editors and viewers only, and can't resend or revoke the owner's ADMIN invitation (`canManage` is false). The owner can turn admin invitations off. Inviting as OWNER is a 400.
- **Address rules:** invalid addresses are rejected; existing members get 409 `ALREADY_MEMBER`; a second pending invitation (case-insensitive) gets 409 with the existing id. The workspace's default role and allowed email domains apply.
- **Resend** rotates the token (the old link returns 404), with a 1-minute cooldown and at most 5 sends. **Revoke** kills the link (410); an id from another workspace gets 404.
- **Expiry:** expired invitations show as EXPIRED in preview and lists and are refused (410). The sweeper marks them and audits it. Re-inviting before the sweeper runs retires the stale row.
- **Archived workspaces:** their invitations can't be accepted, and preview hides the workspace name and inviter. `/me/invitations` lists only active workspaces; accepting or rejecting by id works only for invitations addressed to the caller.
- **Rate limits:** 30 invitations/h per user (429 with `Retry-After`); preview and accept are throttled per IP against token guessing.
- **Concurrency:** 6 parallel accepts of one token give exactly one 200 and one `member.joined`. In 5 rounds of accept racing revoke, each round ends either accepted with a member or revoked with none. Lock order is always workspace row, then invitation row.
- **Emails:** user-controlled workspace and inviter names are HTML-escaped.
- **Known limits:**
  - An invitation stays valid if the person who sent it later loses their admin role; the workspace still controls it.
  - If the expiry sweeper conflicts with a concurrent change, that batch is rolled back and retried on the next run.

M5 details (`MemberManagementIntegrationTest` 12, `WorkspacePolicyTest` +2):
- **Policy (unit):** every (actor, target, new role) combination is checked against the allow-list. Each refusal names its rule: self, OWNER only through transfer, ADMIN only by the owner, not permitted, or unchanged (a no-op only where the actor could make the change). Transfer is allowed for the owner alone.
- **Role changes:** the owner promotes and demotes freely; admins switch editors and viewers only (403 `ADMIN_IS_OWNER_ONLY`). Nobody changes their own role. OWNER can't be assigned (400). Editors and viewers get 403 and outsiders 404. A member of another workspace gets 404. A stale member version gets 409, and setting the current role is a non-audited no-op. Promotion and demotion take effect on the member's next request with the same token. Changes are audited with from→to and emailed to the member. Five parallel changes with one version give exactly one 200 and four 409s.
- **Removal:** admins can't remove admins; nobody removes the owner or themselves (use leave). Access ends on the next request, the last-workspace pointer is cleared, removal is audited and emailed, and the person can be re-invited.
- **Leave:** the owner gets `OWNER_CANNOT_LEAVE`, and can leave after transferring.
- **Ownership transfer:**
  - The target becomes OWNER and the previous owner ADMIN; `owner_id` matches and there is exactly one OWNER row.
  - It is audited with both roles, and both people are emailed.
  - Immediately afterwards the old owner can't archive or transfer but can still edit settings, and the new owner can archive or restore and demote the old owner.
  - Failures change nothing: wrong password (400, and the attempt is audited even though the request rolls back), non-member or unknown target (404), self (400), stale version (409), admin, editor or outsider (403/404), missing password (400), disabled target account (409). Attempts are limited to 5/h.
- **Concurrency:** in 3 rounds of 4 parallel transfers to different members, exactly one succeeds each time and the rest get 409/403, always leaving one consistent owner. In 3 rounds of a transfer racing removal of its target, the result is always either transferred (and the removal refused because the target is now owner) or removed (and the transfer gets 404).
- **Atomicity:** a role change inside a transaction that then fails leaves no role change, no audit row and no outbox email. The same change committed leaves exactly one of each.
- **Security review:**
  - authorization is checked by method security and again after the workspace row lock, in SQL scoped to the path's workspace (no IDOR);
  - all role rules live in one pure, exhaustively tested function;
  - the transfer password check is rate-limited before verification, length-capped (1024), and failed attempts are audited independently;
  - roles are never cached, so changes apply immediately;
  - the one-owner invariant is enforced by row locks, versions, a unique index and deferred triggers;
  - notification emails hold names only (HTML-escaped) and no tokens.
- **Known limit:** invitations a removed admin had sent stay valid; the workspace can still revoke them (see M4).

M6 details (`AuditLogIntegrationTest` 10, `AuthorizationRegressionIntegrationTest` 5, `AuditRedactorTest` 27):
- **Access:** owners and admins read the history; editors and viewers get 403 (and the attempt is itself logged); outsiders, other workspaces' owners and unknown ids get 404; anonymous and invalid tokens get 401. POST/PUT/PATCH/DELETE return 405. Archived workspaces return 404.
- **Isolation:** a workspace's pages contain exactly its own rows. A target id from another workspace finds nothing.
- **Filters:**
  - Covered: actor, single and multiple actions, category, target type, target id, date range (from inclusive, to exclusive), combined filters, and both sort orders.
  - Rejected with 400: invalid actions and categories (including `%` wildcards), invalid target types, a reversed range, malformed dates or UUIDs, an unknown order, more than 20 actions, and garbage cursors.
- **Paging:** 65 rows, 40 of them sharing a timestamp, paged 7 at a time newest-first and oldest-first, match the SQL order exactly with no gaps or duplicates. A cursor is bound to its order; `limit` is clamped to 1–200 (default 50).
- **Efficiency:** with 20 000 rows (analyzed), the action-filtered and unfiltered queries use `audit_logs_ws_action_idx` and `audit_logs_workspace_idx` with no Sort or Seq Scan, and ascending order scans the same index backwards. 15 pages of a filtered query finish within the test's time limit.
- **Details:**
  - Each event carries the actor's name, a target label (member name, invitation address, workspace name) and a trace id equal to the causing request's `X-Request-Id`.
  - Changes record `{from, to}` for description, icon, every setting, and roles.
  - No IP hashes or actor emails are returned.
- **Redaction:** credentials passed to `AuditService.record` are stored redacted. Rows inserted around the service are redacted on read. A scan of every real event finds no unredacted password, token or secret value.
- **Immutability:** the app role cannot UPDATE, DELETE, TRUNCATE, disable or drop the trigger, drop the FK or table, or set `session_replication_role`. A self-grant is a no-op. The migration role is stopped by the trigger.
- **Concurrency:** 16 threads × 25 events plus 8 parallel invitation API calls give exactly 400 + 8 rows, all pageable without duplicates.
- **Refused attempts:** a missing permission, role escalation (with the reason), forbidden removal and a wrong delete password are each recorded. The cap holds at 60 per user per hour, and requests beyond it are still refused.
- **Authorization regression:** 14 workspace endpoints × 5 roles (70 probes) match the permission matrix, and outsiders always get `WORKSPACE_NOT_FOUND`. 13 endpoints require authentication. Ids swapped across workspaces in members, invitations, transfer and `/me/invitations` get 404 and change nothing.
- **Hardening:**
  - Bodies over 64 KiB get 413, before authentication too.
  - Malformed JSON, type confusion, NUL bytes and bad UUIDs get 400 with no stack traces, class names or SQL.
  - SQL-looking search input is treated as data.

**M6 security review findings:**

| Area | Finding | Result |
|---|---|---|
| Request bodies | No size cap on JSON bodies (memory and CPU abuse) | **Fixed:** `RequestSizeLimitFilter`, 64 KiB, tested |
| API docs | Swagger UI and `/v3/api-docs` public in production (they map the attack surface) | **Fixed:** off in the `prod` profile unless `SPRINGDOC_API_DOCS_ENABLED=true`. This is configuration only, not exercised by a test (the prod profile needs real secrets to start) |
| SQL construction | Two places built SQL text from strings: a private where-clause helper and an enum literal. Neither took user input | **Hardened:** both now use fixed SQL with bound parameters. Every other query binds its values; dynamic SQL is assembled only from constant fragments |
| Audit metadata | No central safeguard against a call site logging a credential | **Fixed:** `AuditRedactor` on write and read |
| Audit history | Description, icon and settings changes recorded only "changed" or the new value | **Fixed:** `{from, to}` |
| Failed attempts | Permission denials, role escalation and forbidden removals were not recorded | **Fixed:** recorded independently, capped per user |
| Authentication and sessions | Phase 2 tests (bearer JWT plus a live session check, refresh rotation with reuse detection, CSRF on cookie endpoints) all still pass | No change needed |
| Password reset | Generic responses, single-use hashed tokens, a newer link invalidates older ones, expiry, rate limits per account and IP, sessions revoked on reset; all covered by Phase 2 tests | No change needed |
| Tenant isolation and IDOR | Every workspace-scoped query is filtered by the path's workspace in SQL after the access check; the regression matrix and swap tests pass | No issues found |
| Role escalation | One pure policy function, exhaustive unit tests, specific refusals, attempts audited | No issues found |
| Invitation tokens | 256-bit, hash-only storage, sealed in the outbox, sent in the URL fragment and in request bodies only, single use, rotated on resend, verified-email match, throttled per IP | No issues found |
| Avatars | Private bucket, presigned 5-minute PUT with signed type and length, server-side decode, 10-minute GET | No issues found |
| Rate limits | Present on auth, workspace create/delete/avatar/transfer, invitations (user, workspace, IP) and denial auditing | No issues found |
| Accepted risks | A presigned avatar URL works for anyone holding it until it expires (10 min). Non-member 404 probes are not audited (to keep outsiders out of workspace logs). Invitations sent by a removed admin stay valid until revoked | Documented |

M7 details:
- **Stack:** Next 15 App Router, TanStack Query 5 (server state, cache dropped on sign-out or account change), Radix Dialog, Dropdown Menu and Popover, react-hook-form + Zod, types generated from the live OpenAPI spec (`packages/api-types`, regenerated). No other dependencies.
- **Permissions:** pages follow the `permissions`, `invitableRoles` and `role` the API returns. Actions a role lacks are absent or read-only, and the API still decides: every refusal is shown as returned. Admins get no actions for the owner, other admins or themselves.
- **Data:** every number and event shown comes from the API (member and role counts, pending invitations, audit events). Documents is an honest "coming later" page.
- **Conflicts:** workspace saves, policy saves, role changes and ownership transfer send the version; on `VERSION_CONFLICT` the UI keeps the user's edits, reloads, and the next attempt uses the fresh version.
- **Invitation links:** see API_DOCUMENTATION (Invitations). The token leaves the address bar on load and is kept only in the tab's `sessionStorage` across sign-in.
- **Browser verification (real backend, Compose, Mailpit, MinIO):**
  - create a workspace with an image;
  - invite as admin, editor and viewer; duplicate invite; resend cooldown; revoke;
  - accept from the link after "sign in with another account", and from the notifications bell; a used link;
  - viewer's restricted navigation, members and settings;
  - role change with a stale version;
  - ownership transfer: wrong password, then success, with the old owner shown as admin;
  - audit history: paging over 45 events, category, sort and date filters, before/after details, trace id;
  - general settings with an address change (redirect); invitation policy, enforced on the next invite;
  - remove a member; leave; delete with name and password; restore;
  - phone layout and drawer; light theme kept across sign-in; keyboard sign-out.
- **Tests (73 new):** pure helpers (slugs, role rules, audit text and changes, retry policy, breadcrumbs, date filters, token handling, domains) and component tests against a mocked API with the real providers: switcher, creation, invite dialog, members by role, stale role change, removal, invite acceptance (all end states, mismatch), ownership transfer (wrong password, conflict), general settings (read-only, discard, conflict, address change), audit history (permission, paging, details, filters, inverted range, retry), workspace gate (not found, retry), shell navigation by role and the mobile drawer, cache behaviour on sign-out.

**Bugs found and fixed during M7 verification:**

| Found by | Bug | Fix |
|---|---|---|
| Browser | A malformed or unknown invite link showed "already used" from a token kept by an earlier link | A link token always wins; finished tokens are cleared |
| Browser | After a role-change conflict every retry conflicted again (dialog kept the old version) | The dialog reads the refreshed member |
| Browser | Viewers saw disabled image buttons in settings | Read-only image area |
| Browser | Stray scrollbar on the invitation tabs; a stray breadcrumb separator and an overlapping close button on phones; one stat card per row on phones | Layout fixes |
| Test | After a server error (taken address, duplicate invitation) focus could not reach the field, which was still disabled | Focus moves once the form is idle (`useFocusWhenIdle`) |
| Test | Restoring the session on page load cleared the query cache, refetching and remounting the invitation page (a click could be lost) | The cache is cleared only on sign-out or an account change; covered by a test |

**Observed, not changed (Phase 2 behaviour):** a page load aborted while its refresh call is in flight can leave the browser with a rotated-away refresh cookie; the next refresh is then treated as token reuse and the session is revoked (`auth.refresh.reuse_detected`). Seen once while navigating during a slow dev-server compile. → Confirmed and fixed in M8 (below).

**Not covered in the browser:** an expired session mid-use (covered by the existing `RequireAuth` tests) and removing a workspace image from settings (the removal call is the same one creation and replacement use).

M8 details:
- **E2E architecture** (`e2e/support`):
  - `fixtures.ts`: an auto fixture that clears rate-limit counters before each test and attaches the docker service logs when a test fails; `newPerson()` gives a fresh verified account with its own API context, i.e. a separate device.
  - `api.ts`: a bearer client for the real public API (through the same Next proxy as the browser), browser sign-in through the real login endpoint, and builders for workspaces, invitations (token taken from the email in Mailpit) and memberships (invite, then accept as the invitee).
  - `services.ts`: Redis reset, service logs, and SQL only to age state (an expired invitation or session).
  - Existing specs moved onto the fixtures. No sleeps: every wait is a Playwright assertion, `expect.poll` or a response wait. One worker, no retries.
- **Scenarios added (25):** see the README table. They cover workspaces (create, switch, delete with name and password, restore, version conflict), invitations (UI invite, then sign in from the link and accept; decline on home and by link; expired; revoked; wrong account; invalid link; single use), members (role change and its effect, 7 escalation attempts refused, removal with immediate loss of access, leaving, ownership transfer with a wrong password first), audit (25-row paging, sort, 3 filters, details, 403 for editors, 404 for outsiders, invalid cursor, refused attempts recorded), access (signed-out deep link and return, open-redirect guard, 9 cross-workspace routes, 12 malformed or unknown inputs, recovery after a 503, session expiry), responsive layouts at 1280, 768 and 375 px, and refresh resilience (4).
- **Mocking:** only two places replace a backend response. In refresh resilience, Playwright drops a response *after* the real backend handled it. In the API-recovery test, one members request returns a 503 to exercise the error and retry UI. Everything else is real.
- **CI:** the e2e job starts Postgres, Redis, Mailpit and MinIO (the backend creates the bucket), and on failure uploads `e2e-failure-artifacts`: the HTML report, per-test traces, screenshots and service logs, the backend log (`LOGGING_FILE_NAME`) and the full compose logs.

**Security investigation: refresh token lost during navigation (M7 observation), confirmed and fixed**
- **Reproduced** (`refresh-resilience.spec.ts`, real backend): let the refresh reach the backend, then drop the response so the browser keeps its old cookies. Before the fix all 3 scenarios ended the session, and the audit log showed `auth.refresh.reuse_detected`:
  - a lost response followed by a retry;
  - a navigation that cancels an in-flight refresh;
  - 3 uncoordinated simultaneous refreshes with the same cookie.
- **Root cause:** the server treated *any* second presentation of a rotated token as theft, including the harmless case where it rotated but the client never received the result. Web Locks only help when the client knows a refresh is in flight; they cannot recover a lost response.
- **Evaluated:**
  - A plain grace period (accept the previous token for N seconds) was rejected. It would accept a stolen previous token from anywhere, and it mints a new token each time, so the family branches.
  - **Chosen:** idempotent retry. Only a retry of the *same request* gets the *same* successor. It must present the same token and the same CSRF value (`ss_csrf`, random per browser sign-in, hashed on the rotated row). It must arrive within 30 s (`REFRESH_RETRY_WINDOW`; 0 disables; maximum 2 minutes). The successor must be unused, unrevoked and unexpired, with the session and user active, and the sealed value must decrypt and match the successor's hash. No new token is minted, so a family never has two live tokens. Anything else falls through to the unchanged reuse detection: the family and session are revoked and the event audited.
- **Replay analysis:**
  - An attacker needs the rotated token *and* that browser's CSRF value, inside 30 s, and before the real client uses the successor. That is no more than stealing the current token for that window.
  - Once either party uses the successor, any replay is reuse and revokes the session.
  - A stolen token presented without the CSRF value is reuse even inside the window (tested).
  - The successor is stored only as AES-256-GCM (the app payload key, as for outbox tokens) on the rotated row. It is cleared after the window, on every session revocation (logout, password reset or change, device revocation), on reuse detection, and by a minute sweep (`RefreshTokenMaintenance`, ShedLock).
  - Retries are audited as `auth.refresh.retried`. The refresh rate limit is unchanged.
- **Client:** `refreshSession` retries twice (after 250 ms and 1 s) on a network error or a 502/503/504, well inside the window. A 401 or 403 is never retried.
- **Tests:**
  - `RefreshRetryIntegrationTest` (8 tests): a retry gets the same token and no extra row; replay after the successor was used is reuse; replay after the window is reuse; a stolen token without the CSRF value is reuse; no retry after logout, and the sealed values are cleared; 8 concurrent refreshes all get the same successor; the sealed value is encrypted and swept; reuse clears the family's sealed values.
  - The existing reuse-detection tests (`SessionLifecycleIntegrationTest`, 13) pass unchanged.
  - Web: 2 new unit tests. E2E: the 3 reproductions now pass, plus a manual retry after repeated failures.

**Bugs found and fixed during M8:**

| Found by | Bug | Fix |
|---|---|---|
| E2E (repro) | Refresh token lost during navigation, a dropped connection or a concurrent refresh revoked the session | Retry window (above) |
| E2E | After "We couldn't reach SyncSpace" → Try again, the app stayed on "Loading" forever: going from the error state to signed in counted as a user change and cleared the query cache, which stranded mounted queries | The provider ignores `error` status and resets queries (mounted ones refetch) instead of `clear()` |
| E2E | Leaving a workspace landed on "Workspace not available": `/app` reopened the last-used workspace from the stale cached list | The left workspace is removed from the cached list before going home |
| E2E | The two-tab sessions spec still clicked a "Sign out" button; since M7 it is a menu item | Selector updated |
| Unit | `RequireAuth` offline test timed out after the client's new automatic retries | Waits for the retries (behaviour unchanged) |

**Limitations:**
- E2E runs Chromium only, with one worker.
- The 30-day workspace purge, invitation expiry *by the sweeper* and the 30 s window are verified in backend integration tests; e2e ages rows instead of waiting.
- Avatar upload is covered by M7 browser checks and backend tests, not by a Playwright spec.
- Responsive checks cover layout and navigation, not visual regression.
- Hash-only `/invite` link changes (`#token=A` → `#token=B` without a reload) keep the first token. A new link opened from an email is a fresh load, so this does not affect users.

## Phase 4 — Documents (merged, PR #5)
Merged into `main` on 2026-12-13 as merge commit `b3d0979` (PR #5, 15 commits from `a1e7b51` to `7e03d8c`); all GitHub Actions checks passed on the PR. After the merge, local `main` passed format, lint, typecheck, JS unit tests (468/468) and a backend compile; its tree is identical to the branch on which the full regression below passed.

Decisions (owner-approved 2026-12-11, details in `docs/PHASE_4_PLAN.md`):
- **A.** Document content is Yjs, persisted by the collab server, from the start.
- **B.** One nested page tree, with no folders table.
- **C.** Private documents: workspace OWNER/ADMIN can never read their content; they may see titles, transfer and delete, audited.
- **D.** Authorization is backend-authoritative: a service token between collab and backend, and Redis revocation events.
- **E.** New dependencies: TipTap, Hocuspocus provider and y-prosemirror.
- **F.** Public share links move to Phase 7.

| Milestone | Status | Verified by |
|---|---|---|
| M1 Schema + domain: V8 (`documents`, `document_permissions`, `document_snapshots`, `document_updates`, role grants), entities, repositories, `DocumentAccessPolicy`, fractional positions, tree rules | ✅ | `mvnw verify` 299/299 (35 new) (2026-12-11) |
| M2 Document metadata API and tree: `DocumentService`/`DocumentController` (create with idempotent client ids, children, detail + path, rename/icon, move/reorder, trash/restore/permanent delete, trash list, recent), V9 `document_visits`, purge job, workspace purge cascade, web `lib/documents` | ✅ | `mvnw verify` 338/338 (39 new); JS 159/159 (9 new), lint/format/typecheck clean (2026-12-11); V8 + V9 applied to the local dev database |
| M3 Sharing: member grants (VIEW/COMMENT/EDIT), visibility, ownership transfer, admin list of private pages, departure cleanup, `RevocationPublisher` (Redis, after commit), web client | ✅ | `mvnw verify` 361/361 (23 new); JS 162/162 (3 new), lint/format/typecheck clean (2026-12-11); no migration |
| M4 Collaboration server: JWT (JWKS) auth, backend authorize channel (service token), Postgres Yjs persistence with commit acknowledgement, retry and compaction, Redis revocation subscriber (SESSION/USER events new), race guards, size limits, metrics | ✅ | `mvnw verify` 374/374 (13 new); collab integration 44/44 (real Postgres + Redis, injected DB and Redis failures) and unit 18/18; JS 177/177 (shared 10, collab 18, web 149; 1 new web test); Playwright e2e 35/35 (3 new, real backend + collab); lint/format/typecheck clean (2026-12-11); no migration |
| M5 Document tree, trash and sharing UI: lazy sidebar tree (ARIA tree, keyboard, drag and drop + "Move to…"/Move up/down, optimistic moves with rollback), Pages index, page view with path breadcrumbs, trash, share dialog, admin private-pages list | ✅ | `mvnw verify` 374/374 (no backend change); JS 202/202 (shared 10, collab 18, web 174; 25 new web tests); collab integration 44/44; Playwright e2e 41/41 (6 new documents scenarios, real backend + collab); format/lint/typecheck exit 0, builds OK (2026-12-12); no migration |
| M6 Collaborative editor: TipTap 3 on Yjs via `@hocuspocus/provider`, shared schema with link sanitising and palette colours, toolbar, selection toolbar and `/` menu, live carets and presence (server-stamped awareness), acknowledgement-based save status, read-only VIEW/COMMENT, lost-access state, inline title, unsaved-changes guards; security review fixes (presence validation and limits, `SafeCodeBlock`, pending changes kept across navigation, honest "Not saved" status) | ✅ | After the security review (commit `205b309`): `mvnw verify` 374/374 (no backend change); JS unit 292/292 (shared 58, collab 18, web 216; 90 new since M5); collab integration 51/51 (7 new); Playwright e2e 49/49 (8 new editor scenarios, real stack incl. a collab restart); format/lint/typecheck exit 0, builds OK (2026-12-12); no migration |
| M7 Attachments: PNG/JPEG/WebP/PDF via presigned PUT + byte validation on confirm, V10 (`attachments`, `storage_deletions` queue via trigger), page-scoped access, 60 s download links, quota and limits, image and PDF nodes (insert after upload, Yjs-relative position), Files section, storage settings | ✅ | `mvnw verify` 423/423 (49 new); JS unit 329/329 (shared 62, collab 18, web 249; 37 new); collab integration 51/51; Playwright e2e 54/54 (5 new); format/lint/typecheck exit 0, builds OK (2026-12-12); migration V10 |
| M8 Templates, duplication and server-side content rules: V11 content sources, built-in and workspace templates, duplicates with file copies, Yjs update validation against shared rules; security review fixes | ✅ | `mvnw clean verify` 442/442; JS unit 459/459; collab integration 67/67; Playwright e2e 58/58 (2026-12-13); migration V11 |
| M9 Integration and QA: lifecycle, revocation, accessibility and responsive e2e; authorization matrix, idempotency, consistency and performance tests; audit `DOCUMENT` filter; fixes for stuck revoked editors, lost acknowledgements and accessibility | ✅ | see "M9 — integration, end-to-end and phase QA" below (2026-12-13); no migration |

### M1 — schema, domain model, access policy
- **Policy** (`DocumentAccessPolicyTest`, 11 tests): every role × visibility × ownership × grant × trash combination (64 live + 64 trashed + non-members) against a hand-written table. A dedicated test asserts that workspace OWNER/ADMIN get NONE on someone else's private document, live or trashed, while still being able to list, transfer and delete it. Grants never lower access and never give MANAGE.
- **Database invariants** (`DocumentSchemaIntegrationTest`, 12 tests, raw SQL as each role):
  - a parent in another workspace is rejected (composite FK); so are self-parents, non-v7 ids, bad positions, templates with a parent and half-trashed rows;
  - grants only go to members of the document's workspace and are deleted with the membership;
  - SQL sibling order equals Java order;
  - ancestor and subtree queries are bounded even on a corrupted cycle;
  - optimistic locking works.
- **Role split** (same test): the app role has no access to Yjs state (read, write or sequence). The collab role reads only `documents(id, workspace_id, deleted_at)`, can't write documents or read grants, members or users, and fully manages the Yjs tables. Purging a subtree as the app role removes its Yjs state through the cascade.
- **Upgrade** (`MigrationUpgradeIntegrationTest`, new case): a Phase 3 database with a workspace and members migrates to V8; data is kept, documents and grants work, and the role split holds.
- **Domain** (`PositionsTest`, `DocumentDomainTest`, 11 tests): position keys stay ordered over 2,000 random inserts; 500 appends or prepends keep keys ≤ 20 characters; trash/restore are all-or-nothing; grant levels are VIEW/COMMENT/EDIT only; cycle and depth refusals.

### M2 — document metadata API and tree
- **Authorization** (`DocumentAuthorizationIntegrationTest`, 12 tests, through HTTP):
  - workspace OWNER and ADMIN get 404 on someone else's private page on every path (detail, children, rename, move, visit, create under it). The body is identical to a page that doesn't exist; the page is absent from their tree, `path`, `hasChildren` and recent list;
  - admins can still trash, restore and delete it with no content returned;
  - grants open a page (admins included) and stop at that page;
  - VIEWERs change nothing (403, each refusal audited);
  - EDITORs edit but only manage their own pages;
  - moving needs EDIT on both parents;
  - non-members get `WORKSPACE_NOT_FOUND` on all 11 endpoints, and so does a member as soon as they're removed;
  - ids from another workspace never resolve, even for the owner of both;
  - archived workspaces hide their pages.
- **Tree and lifecycle** (`DocumentApiIntegrationTest`, 17 tests):
  - nested creation with order, path and `hasChildren`;
  - visibility inheritance;
  - idempotent create (same user 200 with current state; another user or workspace 409; non-v7 400; trashed 409);
  - 10-level depth limit;
  - rename/icon with version conflicts;
  - reorder (before/after/between/end) and reparent;
  - cycle and depth refusals on move;
  - 120 inserts at one spot stay ordered across pages, plus a forced rebalance;
  - trash takes the subtree and restore brings back exactly that batch;
  - a separately trashed child stays trashed;
  - orphan restore goes to the top level;
  - permanent delete removes the subtree and its Yjs state;
  - the retention job purges only due batches;
  - a workspace purge deletes documents, visits and Yjs state;
  - recent is per user, access-checked and capped at 50;
  - audit metadata never contains titles.
- **Concurrency** (`DocumentTreeConcurrencyIntegrationTest`, 6 tests: parallel requests released from a barrier):
  - crossed moves (A→B ∥ B→A, 10 rounds) and depth races (two moves each valid alone, 12 levels together) always end with exactly one refusal;
  - a create under a page being moved deep stays within the limit;
  - 8 parallel creates get distinct positions;
  - 4 parallel retries of one create make one page and one audit row;
  - trash ∥ move-under leaves no live child of a trashed page.
  - With the advisory lock disabled, all 6 fail (a real A↔B cycle formed), so they test the lock.
- **Schema**: V9 installed by the migrator; visits only for members of the document's workspace, removed with the document or the membership; collab role can't read visits. The upgrade test now migrates Phase 3 → V9.
- **Web** (`lib/documents`): typed API client, TanStack hooks, error messages (missing and hidden pages share one message), dependency-free UUIDv7 ids. The create id is a mutation variable, so a retry re-sends the same id (tested). Document audit labels are added, with no titles.
- **Local dev database**: the backend started against Compose and applied V8 and V9 to the existing Phase 3 data; `api-types` was regenerated from it.

### M3 — sharing with members
- **Matrix through HTTP** (`DocumentSharingIntegrationTest`): every workspace role × visibility × ownership × grant level (64 combinations) answers as `DocumentAccessPolicy` says, on reading, the access summary, the grant list and renaming.
- **Grants:**
  - an owner shares a private page; access is raised, then revoked, and the very next request (same token) gets 404;
  - grantees can't re-share or see the grant list;
  - grants are idempotent;
  - refused: self, the owner, non-members (also members of another workspace), NONE/MANAGE, and above COMMENT for viewers.
- **Viewer cap:** a demoted editor drops to COMMENT on their own pages and on grants they hold, immediately; they can no longer share, change visibility or transfer.
- **Admins:**
  - they share WORKSPACE pages but get 404 on every sharing path of a private page;
  - the private list shows title, owner and dates only, and is for OWNER/ADMIN only.
- **Visibility:** going private keeps only the owner's grants; then 404 for the others. Version conflicts and no-ops are covered.
- **Transfer:**
  - the owner can hand a page on and stay on it via `previousOwnerAccess`;
  - the response carries identifiers only;
  - refusals: viewer, non-member, already owner, stale version, trashed page;
  - an admin taking someone else's private page for themselves gets 403 (audited).
- **Departures:** on removal or leave, grants go (also in the database), private pages are kept and listed with `ownerIsMember=false`, and the audit counts both. An admin then transfers or deletes those pages without reading them.
- **IDOR:** another workspace's page or member never resolves; non-members get the workspace 404 on all sharing endpoints.
- **Revocation and concurrency** (`DocumentRevocationIntegrationTest`):
  - events are received on the real Redis channel for grant, visibility, transfer, trash, purge, role change, removal, leave and archive;
  - nothing is published for refused requests or a rolled-back transaction;
  - concurrent grants to one member leave one row;
  - a grant racing the member's removal never outlives the membership;
  - going private while an admin shares never keeps the admin's grant;
  - grant ∥ revoke ends consistently;
  - two admins transferring at once: one wins, one gets 409.
  - With the document row lock disabled, 2 of these fail (including an admin grant surviving on a private page).
- **Security finding fixed:** the M1 policy let workspace OWNER/ADMIN transfer someone else's private page to themselves (a read by another route). It is now refused, with policy tests.
- **API types:** a new DTO named `PersonRef` collided with the existing invitation `PersonRef` schema and replaced it in the OpenAPI output. Caught in the generated-types diff and renamed to `DocumentPersonRef`; the existing schema is unchanged.

### M4 — collaboration server
- **Backend authorize channel** (`CollabAuthorizeIntegrationTest`, 11 tests):
  - only the service token opens `/internal/**`, and the path is absent from OpenAPI;
  - malformed requests are refused;
  - the 64-combination role × visibility × ownership × grant matrix answers as `DocumentAccessPolicy` says;
  - OWNER/ADMIN get 404 on someone else's private page (CONNECT refusals audited, RECHECK not);
  - tampered, expired, wrong-issuer, wrong-audience and foreign-key tokens are 401;
  - a revoked session, a disabled user or a stale token version is refused at once;
  - logout, session revocation and password change publish `SESSION`/`USER` events;
  - trashed, unknown and other-workspace pages are 404; archived and deleted workspaces are refused;
  - grants and membership changes apply on the next check;
  - a re-invited member owns their pages again but gets no old grants back.
- **Collab integration** (`pnpm --filter @syncspace/collab test:integration`, real Postgres and Redis, real backend replaced by a contract-faithful fake with real RS256 keys):
  - **Persistence** (10):
    - restart round trip;
    - the acknowledgement only after COMMIT (commit held);
    - a database outage: no acknowledgement, retried with backoff, stored and acknowledged on recovery without another edit;
    - the server stopped while the database is down: the client resends its unacknowledged updates and nothing is lost;
    - a load failure refuses the client instead of serving an empty document;
    - compaction, including garbage collection of deletions;
    - a compaction crash rolls back fully;
    - appends racing compactions from separate connections lose nothing;
    - a purge closes the room with `document-deleted`;
    - Redis down: editing and acknowledgements continue.
  - **Collaboration** (5):
    - 5 concurrent writers at one position converge, on the server and in storage;
    - offline edits merge on reconnect;
    - VIEW and COMMENT updates are dropped server-side;
    - the update and document size limits apply.
  - **Authentication** (11):
    - EDIT/MANAGE open read-write, VIEW/COMMENT read-only;
    - 9 kinds of bad token are refused locally, without any backend call;
    - JWKS rotation and key removal;
    - unknown-`kid` refetches are rate-limited;
    - only canonical room names are accepted, and the right page under another workspace's room is refused;
    - an admin refused on a private page receives no content at all;
    - a revoked session is refused;
    - the backend or JWKS being down gives `unavailable`;
    - token expiry closes with `token-expired`;
    - a refreshed token keeps the connection;
    - switching to another user's token closes it.
  - **Revocation** (10):
    - a grant revocation closes the connection in under 1 s;
    - **the race:** writes sent after the event, while the backend is still deciding, are never applied, relayed or stored;
    - downgrade to read-only and upgrade back without reconnecting;
    - SESSION/WORKSPACE/USER events are scoped correctly;
    - trash and purge events close the room;
    - **an event during the connect check** discards the stale "yes" and refuses;
    - the periodic re-check closes revoked connections while Redis is down;
    - a killed subscription re-checks everything on reconnect;
    - fail-closed on events and fail-open on the sweep when the backend is down;
    - an unknown event re-checks all connections.
  - **Mutation check:** without the message gate, the race test sees `AFTER-1 AFTER-2` applied. Without the stale-answer rule, the connect-race test admits the user. Both guards were restored afterwards.
- **Collab unit** (14): JWT verification (algorithms, `crit`, leeway, claim shapes), the JWKS cache, room names, revocation event parsing and scoping, production refusal of the development service token, and health.
- **End to end** (`e2e/tests/collab.spec.ts`, real backend, collab and web): see the evidence above. The private page is refused for a member without a grant and for the workspace OWNER/ADMIN. COMMENT is read-only, raising it to EDIT applies live, and revocation closes the connection. Removing a member closes their connection; forged tokens are refused; logout closes and blocks the session. `/internal` is not reachable through the web origin, and the backend refuses it without the service token.
- **Security notes:**
  - the service token is never sent to browsers;
  - no document content appears in logs (only names, sizes and counts);
  - *residual*: updates applied between the backend's COMMIT of a revocation and the Redis delivery of its event (milliseconds; up to one sweep interval if Redis is down);
  - presence (awareness) identity is not stamped by the server yet (M7);
  - updates not yet acknowledged when an instance stops while the database is down are kept only by the clients, which resend them.
- **Re-invite rule** (owner decision, 2026-12-11): a former member invited back with the same account owns their earlier pages again, but no old grants are restored.
- **Security review: revocation while Redis is down** (owner request before approval, 2026-12-12).
  - **What was found.** A revoked editor could keep writing, and be acknowledged, for up to 60 s (the periodic re-check) while Redis was down. A half-open Redis connection, or a single event the backend failed to publish, was never noticed at all.
  - **What was built.**
    - The backend publishes a heartbeat every second with a count of failed publishes (`RevocationHeartbeat`).
    - Collab trusts the channel only while heartbeats arrive with no gap. Writes are applied only within a 3 s *write lease* of known-good access; otherwise they wait for a fail-closed backend check.
    - Readers are re-checked every 10 s (fail-open) while the channel is untrusted.
    - Shutdown no longer hangs on a half-open Redis connection.
  - **Trade-off** (ARCHITECTURE §4a): while the channel is untrusted, writers need the backend: one check per writer per 3 s, and `unavailable` if it is down, without losing the edit.
  - **Tests.**
    - `RevocationHeartbeatTest` (2): heartbeats on the real channel; a failed publish is counted.
    - `redis-outage.test.ts` (8, a TCP proxy cuts or blackholes Redis on cue):
      - no backend call per write while trusted;
      - half-open Redis: the revoked write is refused, never stored, never acknowledged;
      - Redis down: about one check per lease, readers untouched;
      - Redis and backend down: fails closed and nothing is lost;
      - a lost publish is caught by the failure count;
      - a backend restart counts as a gap;
      - everything is re-checked before trust returns;
      - the degraded reader sweep.
    - Unit (4): the write classifier and the heartbeat event.
    - Mutation-checked: without the lease or the failure-count rule, the tests fail.

### M5 — document tree, trash and sharing UI
- **Sidebar tree** (`components/documents/page-tree.tsx`): one TanStack Query per parent, loaded only when a page is opened; follows the WAI-ARIA tree pattern (`tree`/`treeitem`/`group`, `aria-expanded`, `aria-level`, one tab stop, arrows, Home/End, Enter opens). The way to the open page expands by itself and the page is marked.
- **Moving.** Drag and drop (onto a page: inside it; its top or bottom edge: before or after it), or the menu: **Move to…** (a destination picker), **Move up/down**. A move shows at once and is undone if the server refuses it, with the API's message.
- **Actions follow the API's rules** (`lib/documents/tree.ts` mirrors `DocumentAccessPolicy`): viewers can't create; edit actions need EDIT; trash needs the owner or a workspace OWNER/ADMIN; sharing controls only with full access. The API still decides; a refusal is shown as returned.
- **Pages** (`/w/[slug]/documents`, was a placeholder): recently opened and all top-level pages, New page.
- **A page** (`/w/[slug]/d/[docId]`): title, visibility, your access, sub-pages, actions; records the visit. Missing and not-yours pages look the same. (The editor arrived in M6.)
- **Breadcrumbs** show the page's path (ancestors you can see), then its title.
- **Trash** (`/documents/trash`): restore, delete for good after confirming, days left.
- **Share dialog**: visibility, people with access (change, remove, effective access a role limits), add a current member (viewers capped at comment), transfer ownership (non-viewers; the owner may keep access).
- **Private pages** (`/documents/private`, OWNER/ADMIN): title, owner, "left the workspace" and a filter for it, transfer (never to yourself), trash. No link to open: the API would refuse it.
- **Found and fixed:** a second move started before the first move's refetch landed sent the old version and was refused as a conflict with the user's own first move. The move's result now updates the cached version at once (test, mutation-checked). Also fixed in `applyMove`: undo restored a snapshot taken after the move when the new parent was in the same list.
- **Tests.** Component (Vitest, real providers, mocked API): tree lazy load, keyboard, optimistic move and rollback, back-to-back moves, role-aware actions, current page; share dialog by access; trash; private list; index; page view; tree model; breadcrumbs. E2E `documents.spec.ts` (6, real stack): nested structure, move, reorder and drag survive a reload; trash cascade and restore; private page hidden then shared VIEW; viewer cannot create; admin sees the title, cannot open it, transfers a departed member's page; the tree in the mobile drawer. `responsive.spec.ts` now covers the Pages index.
- **Test stability:** the first full run failed one new web test under parallel load (a 1 s Testing Library wait ran out while the dialog loaded); the same cause explains the Phase 3 `members`/`invite-dialog` one-off failures. `src/test/setup.ts` now sets `asyncUtilTimeout` to 5 s; a wrong result still fails. Web suite then green 3/3 runs, and again in the full JS run.
- **Screenshots:** `docs/screenshots/phase-4-m5-page-tree.png`, `docs/screenshots/phase-4-m5-share-dialog.png` (test data, real stack).

![Page tree](docs/screenshots/phase-4-m5-page-tree.png)

![Share dialog](docs/screenshots/phase-4-m5-share-dialog.png)

### M6 — collaborative editor
- **Editor** (`components/editor/`, loaded with `next/dynamic` on page routes only): TipTap 3 on the page's Yjs document through `@hocuspocus/provider`; no other persistence path. Paragraphs, H1–H3, bold, italic, underline, strikethrough, inline code, text colour and highlight (fixed palettes), bulleted, numbered and check lists, quote, code block, divider, links, alignment, undo/redo (Yjs history), shortcuts (Mod-B/I/U/K, Markdown-style input rules), an empty-page placeholder.
- **Toolbar** (`role=toolbar`, one tab stop, arrow keys, `aria-pressed`, labelled colour and alignment menus) in a sticky bar with presence and save status; a **selection toolbar** for quick marks; a **`/` menu** (listbox, filter as you type, arrows, Enter or Tab, Escape; announced through `aria-activedescendant`; not in code blocks).
- **Schema in one place** (`packages/shared/src/editor`, exported as `@syncspace/shared/editor`): `documentExtensions()`, `SafeLink`, palette text colour and highlight, `safeHref` (http, https and mailto only; no credentials, control characters or over-long URLs; a bare host gets `https://`). Links are re-checked when rendered and always carry `rel="noopener noreferrer nofollow"` and `target=_blank`. Colours are stored as palette names in `data-*` attributes, never as CSS. Paste goes through the schema: unknown tags, attributes, styles and handlers are dropped.
- **Collaboration**: live carets and selections labelled with names from the member list; presence avatars; the collab server now stamps awareness with the verified user id and keeps one connection from overwriting another's (`apps/collab/src/extensions/presence.ts`).
- **Save status** (`lib/collab/`): Connecting, Saving, Saved, Offline, Reconnecting, Not saved, Lost access, Signed out. "Saved" means a `persisted` snapshot covers every local change (`Y.snapshotContainsUpdate`). Backoff 1 s to 30 s with jitter, immediate retry when the browser is back online, token refresh through `refreshSession()` before expiry and after a refusal, a 15 s handshake watchdog, no reconnect after `access-revoked`/`not-found`/`document-deleted` (content hidden, tree refreshed).
- **Permissions**: the editor is editable only when the server opened a writable connection (VIEW and COMMENT are read-only, with their own notice; COMMENT stays read-only until comments exist). Toolbar, `/` menu, link dialog and title editing are not rendered for readers, and the server drops their writes anyway (tested with a raw client).
- **Title**: edited in place by EDIT and OWNER (REST, with the page's version, conflicts shown and reloaded).
- **Unsaved changes**: confirmation before signing out, and the browser's leave-page warning, while changes wait for acknowledgement and can still be saved; changes waiting when you move to another page in the app are kept and sent in the background (see the review below). Unconfirmed changes live only in the tab's memory (see "Known limitation" below).
- **Found and fixed while testing:**
  - the provider did not attach to the socket it was given, so nothing was sent;
  - a socket that opens but never completes the handshake left the page waiting forever (the provider only checks sockets that have received a message). The session now drops and retries a handshake that hasn't finished in 15 s (unit test, mutation-checked; e2e restart test);
  - refusals were counted up to three times per socket (auth message, CLOSE message, socket close).
- **Tests:**
  - shared: link sanitiser allow/deny tables, palettes, schema contents, JSON ⇄ Yjs round trip, render-time re-checks;
  - collab integration `presence.test.ts` (6, mutation-checked): stamped id, field filtering, no overwriting or removing another's presence, readers present and removed on disconnect, malformed cursors dropped, at most 4 presences per connection; `revocation.test.ts` (+1): a revoked user's presence is removed for everyone else;
  - shared: `presence.test.ts` (13): the cursor and colour validators; a schema-wide hostile-attribute render test;
  - web unit: status rules (including `cannot-save` copy), acknowledgement tracker on real Yjs documents (deletions acknowledged only once stored), the session (watchdog, terminal closes, auth refusal limit, signed out, too large, acknowledgements, invalid peer cursors on a real editor, `release()` with and without pending changes, downgrade to view only);
  - web components on a real TipTap editor with the production schema: hostile paste, safe link attributes, toolbar state and block type, toolbar tab stop, `/` menu (filter, insert, Escape, not in code), link dialog refuses unsafe URLs (mutation-checked), save indicator, presence bar;
  - e2e `editor.spec.ts` (8, real stack): write and format, link dialog, title, reload; two people at once with presence, carets and convergence; VIEW and COMMENT read-only and server-side refusal; revocation while open; connection cut and offline, with changes acknowledged once and stored once; changes waiting for a lost connection survive moving to another page and are stored on reconnect; collab server restart mid-session; hostile paste in the browser.

### M6 — security and reliability review
Focused review of M6 before M7; no new features. Findings and outcome:
- **High, fixed — a malformed cursor broke everyone else's editor.** Any member (a reader included) could publish presence with `cursor: {anchor: null, head: null}` or bad ids; the old check only looked at the keys. Each receiving editor's caret plugin then threw on every transaction, so remote changes stopped appearing for them, and their next keystroke wrote their stale view back over the others' work (reproduced in a probe: the colleague's paragraph vanished from the Yjs document). Fix: strict validation of the full relative-position shape (`isCaretCursor`, `packages/shared/src/presence.ts`) on the server, and the web session nulls any invalid peer cursor before the editor sees it. Tests: shared table (13), collab integration, web regression on a real editor (all mutation-checked).
- **High, fixed — attribute injection through Yjs content.** Content written by other clients is not parsed through the schema. The code block's `language` became `class="language-…"` unchecked, so a modified client could put any of the app's CSS classes (for example a full-screen overlay) on other people's view of a page. `SafeCodeBlock` validates the language when parsing and rendering. Text alignment was already re-checked by the TipTap extension. New schema-wide test renders every node and mark attribute with hostile values and allows only known-safe `style`, `class` and `href` values and no handlers or `src` (mutation-checked).
- **High, fixed — leaving a page silently discarded unsaved changes.** Moving to another page inside the app while changes waited (offline, reconnecting, in flight) destroyed the connection with them: client-side navigation fires no `beforeunload`. Now the editor calls `release()`: the connection stays up in the background (presence cleared) until the server confirms the changes or they become unsaveable; sign-out and tab-close warnings still count them. Unit tests and a new e2e test (connection cut, type, navigate away, reconnect → stored).
- **High, fixed — the UI implied recovery that would not happen.** A too-large refusal said "Still retrying; keep this tab open" though nothing would retry; changes made just before a downgrade to view only showed as saving. New status `cannot-save` ("Not saved … couldn't be saved and won't be. Copy anything you need"), with the reason; the lost-access page now says how many changes were not saved; the sign-out confirmation and leave-page warning only count changes that can still be saved.
- **Medium, fixed — presence flood:** one connection could add unlimited awareness client ids; now capped at 4 per connection per page (integration test).
- **Medium, open — slow authorization vs. the 15 s watchdog:** if the backend takes longer than 15 s to authorize, the session drops and retries each 15 s instead of waiting; bounded (one attempt per ~16 s), no leak.
- **Low, open:** after revocation the content stays in memory until the page unmounts (hidden at once, unmounted after the tree refresh); content from non-conforming clients with unknown node types is dropped by editors (the collab server does not validate content against the schema yet: owner-approved for M8 on 2026-12-12, see `docs/PHASE_4_PLAN.md` M8; an earlier note here said it was already planned there, which was not so); ordered-list `start` and task `checked` are not range-checked (plain attribute values, no injection); the read-only notice wording uses the REST access level; names come from the first 100 members.
- **No issue found:** concurrent overwrite (CRDT; e2e convergence); "Saved" only after server persistence; database failure during an update (batch requeued, no acknowledgement); reconnect without duplicates or losses (e2e "exactly once"); id, name and avatar spoofing; hijacking or removing another connection's awareness; presence removed on disconnect and on revocation (new integration test); awareness only after authentication; Redis outage and missed revocation events (M4 lease and degraded re-checks); terminal close reasons never retried; no duplicate sockets from the watchdog; paste and link sanitising; a read-only editor writes nothing; dependencies pinned exactly (`@tiptap/extension-code-block` 3.35.2 now a direct dependency of shared, already in the tree through StarterKit).
- **Known limitation — unsaved changes and closing the tab:** there is no local persistence yet. Changes the server hasn't confirmed exist only in the browser tab's memory, including those of a page you navigated away from whose connection is still trying in the background. They are lost if the tab or browser is closed, the page is reloaded, the browser crashes or the tab is forcibly closed. The browser's leave-page warning appears while such changes can still be saved, but only after the user has interacted with the page, and it cannot appear on a crash or forced closure. Offline-first local persistence is a later phase.
- **Test fix during the review:** `documents.spec.ts` (M5) matched `getByText('Can view')` as a substring, which also matched the M6 read-only notice ("You can view this page…") once the editor had loaded; it now matches the badge exactly. The first full e2e run had this one failure (48 passed, 1 failed); the full rerun passed 49/49.
- **Verified (2026-12-12, commit `205b309`):** format, lint, typecheck exit 0; JS unit 292/292 (shared 58, collab 18, web 216); builds OK; collab integration 51/51; backend `mvnw verify` 374/374; Playwright e2e 49/49 (real stack, Edge). New tests were checked by reverting each fix and seeing them fail.

### M7 — attachments and file management
- **Types:** PNG, JPEG, WebP and PDF only. SVG, HTML, GIF and everything else are refused, whatever their name or declared type says. The type is decided from the file's bytes on the server:
  - images must decode completely (up to 8192 px a side, subsampled for bounded memory);
  - PDFs need a `%PDF-1.x/2.x` header and an `%%EOF` trailer.
- **Limits:** 10 MB per file; 1 GB per workspace (pending uploads included, under an advisory lock); 500 files per page. All are configurable.
- **Storage:** a private MinIO bucket under random keys (`ws/{ws}/att/{uuidv7}`); metadata in `attachments` (V10).
  - The browser uploads with a presigned PUT whose type and length are signed. It never gets storage credentials.
  - Downloads use presigned GET links valid 60 s, each issued after a fresh access check, with a forced type and `Content-Disposition` carrying a sanitised name.
- **Permissions:** follow the page.
  - VIEW and COMMENT can list, view and download. EDIT and OWNER can also upload and delete.
  - Admins get nothing on others' private pages; other pages and workspaces return 404.
  - Revocation and trash stop new links at once, and an upload confirmed after access was lost is deleted. Restore brings files back.
- **Lifecycle:** a trigger queues the storage object of every deleted row in the same transaction (file delete, page purge, workspace purge). Objects are deleted after commit, with retries and backoff. Abandoned uploads are swept with the avatar uploads.
- **Editor:**
  - **Inserting:** toolbar button and file picker, paste and drop. A node is inserted only after the server accepts the file, at a position that stays put while others edit (a Yjs relative position), and only if the editor is still open and writable. A failed upload never touches the Yjs document.
  - **Images:** stored by id only (no URL or style). Width 25–100%, alignment and alt text; an "unavailable" state when deleted or not visible.
  - **PDFs:** shown as a card with name, size, Open (new tab on the storage origin, never embedded) and Download.
- **Files section** on every page: a thumbnail or PDF icon, name, size, dimensions and date; Open and Download; for editors, Delete with confirmation and an upload button or drop zone. Upload progress, success and errors show in a tray with live regions. Empty state; responsive; keyboard reachable.
- **Settings:** a Storage card on the workspace General settings page shows usage against the quota.
- **Not implemented, stated plainly:** no malware scanning; PDF contents are not inspected beyond the header and trailer; no EXIF stripping or re-encoding; no thumbnails (the list scales the original); a link already issued works for up to 60 s after revocation; images copied to another page show as unavailable there (M8 duplication will copy them). Production needs storage on its own origin. Server-side Yjs schema validation remains M8.
- **Found and fixed during M7:**
  - Filename sanitising lower-cased extensions and dropped `\n`/`\t` instead of turning them into spaces.
  - An upload confirmed after access was revoked left its object in storage: the cleanup ran inside the transaction that threw, so it was rolled back. It now runs in its own transaction.
  - The text-formatting toolbar appeared over a selected image.
  - Several files uploaded at once were inserted in reverse order.
- **Tests:** `AttachmentFilesTest` (32: type detection, refusals of HTML, SVG, GIF, zip, EXE, spoofed and truncated files, a PNG+HTML polyglot, large-image subsampling, filename sanitising, `Content-Disposition`); `AttachmentIntegrationTest` (16, real Postgres and MinIO: upload/confirm/link, unsupported and spoofed files deleted, size and signed length, sanitised names, VIEW/COMMENT vs EDIT/OWNER, private pages and admins, cross-page and cross-workspace ids, revocation mid-upload, delete, trash/restore/purge, workspace purge, abandoned uploads, storage-failure retry, concurrent confirms, concurrent quota); `MigrationUpgradeIntegrationTest` +1 (V10 on an M6 database); shared node tests (attributes, Yjs round trip, no `src`/`style`); web `attachments.test.ts` (24: accepted types, upload flow with a fake XHR, refusals before any bytes, retry, messages) and `attachment-nodes.test.tsx` (8: insertion order, position kept while a collaborator edits, nothing written when read-only or closed, hostile `<img>` paste, image/PDF views and unavailable states), storage settings card; e2e `attachments.spec.ts` (5, real stack: picker upload of image + PDF seen by a colleague and after reload, download name, paste and drop, resize/align/alt persisted, spoofed and SVG refused with messages, viewer/commenter read-only plus API 403, delete with confirmation, trash cuts links). Backend and web fixes were checked by reverting them and seeing the tests fail.
- **Verified (2026-12-12):** format, lint, typecheck exit 0; JS unit 329/329 (shared 62, collab 18, web 249); builds OK; collab integration 51/51; backend `mvnw verify` 423/423; Playwright e2e 54/54 (real stack, Edge). A first full run failed lint (an eslint-disable comment Prettier had moved), typecheck (a test typing) and one backend test (`MigrationUpgradeIntegrationTest` expected the latest version to be 9; now 10, plus a new V10 upgrade test); all fixed and the whole suite rerun.

### M7 — security and reliability review
Independent review of M7 before M8; no new features. Findings and outcome:
- **High, fixed — a validated file could be swapped after the check.** The presigned PUT stays valid for 5 minutes, and the object it wrote was the one served. After a successful confirm, the uploader could PUT different bytes of the same length (any content; type and length were the only signed headers), and every viewer was then served the unchecked bytes. Reproduced in a test before the fix (HTML bytes served in place of the PNG). Fix: confirm writes the exact bytes it validated to a new random key that no upload URL can reach, and records that key. The SHA-256 stored matches what is served. Test `theUploadUrlCannotReplaceAFileAfterItWasValidated`.
- **High, fixed — memory exhaustion through image decoding.** Measured: a 394 KB progressive 8192×8192 JPEG needs about 370 MB of native memory to decode (outside the Java heap limit; a baseline JPEG about 60 MB). Confirms were unbounded, so a member with EDIT access could start dozens in parallel and exhaust the server's memory. Fix: at most `ATTACHMENT_MAX_CONCURRENT_CHECKS` (default 2) uploads are read and decoded at once per server (`CheckGate`, fair); others wait up to 20 s, then get 503 `UPLOAD_BUSY`, which the web app retries 3 times with growing delays. Tests: `CheckGateTest` (2), web busy retry and give-up (2).
- **Medium, fixed — untracked objects through the upload URL.** After a refusal, a revocation or a confirm, the pending row was gone, but the URL could still write the key, leaving an object nothing would delete and no quota counted (up to the declared size per upload). Upload keys are now queued in `storage_deletions` for when their URL has expired; a confirm's copy is queued before it is written and un-queued only when its row is recorded, so a crash can't orphan it, and a confirm that loses a race deletes its own copy. Tests: `aRefusedUploadCannotLeaveAnUntrackedObjectBehind`, plus the concurrent-confirm test now checks that only the recorded copy is kept.
- **Medium, pre-existing (Phase 3), not changed — workspace avatars have the same swap-after-check pattern.** Only workspace owners and admins can upload avatars, and avatars are served with a forced image type and `nosniff`. Left as is, because this review is limited to M7; the same fix applies.
- **Low, fixed (docs) — the post-revocation window was understated.** "Up to 60 s" is still right for new requests with an issued link, but a download started in time runs to completion, the browser may reuse its cached copy for 30 s (`private, max-age=30`), and downloaded files stay downloaded. `API_DOCUMENTATION.md` and `ARCHITECTURE.md` now say so.
- **Low, open:**
  - images are served exactly as uploaded: EXIF data (including GPS location) and large embedded metadata are kept, with no stripping or re-encoding;
  - PDF contents (scripts, links, forms) are not inspected; PDFs are only opened on the storage origin with a forced `application/pdf` type and never embedded;
  - development MinIO answers CORS for any origin (production buckets are provisioned with CORS limited to the app; a link is the capability either way);
  - object keys are UUIDv7, so they reveal their creation time (they have 74 random bits, the bucket is private and every read needs a signature);
  - an `image` node pointing at a PDF's id shows as a broken or unavailable image (nothing is rendered).
- **No issue found:**
  - MIME spoofing, HTML, SVG and polyglot files; truncated and corrupt images; PDFs without a trailer; path traversal, bidi and control characters, and long names (existing tests);
  - oversized files: refused at start, enforced by the signed length and checked again by size on confirm;
  - concurrent uploads past the quota (advisory lock; test); replayed and concurrent confirms (one attachment; test); uploads confirmed after revocation (object deleted; test);
  - PNG `zTXt` and `iCCP` decompression bombs inflating to 1 GiB: measured, no memory growth, because the decoder skips metadata;
  - signed URLs are bound to one key and expire in 60 s; ids from another page or workspace give 404; the bucket refuses unsigned reads; storage responses carry `X-Content-Type-Options: nosniff`, the forced type and the disposition;
  - every permission combination (VIEW, COMMENT, EDIT, OWNER, workspace admin and owner on private pages), checked through the API (existing tests);
  - trash and restore, page and workspace purge, deletion retries, and a download racing a delete (the object is gone once the delete commits, so the link returns 404);
  - storage cleanup can't delete another document's file, because keys are unique and never shared;
  - editor: failed uploads never write to Yjs; each upload is inserted exactly once and in order; deleted files show as unavailable; node attributes are re-validated when rendered, and an id from another page resolves to unavailable through the server's page check.
- **For M8:** duplication must copy objects to new keys; the server-side schema should accept the two attachment nodes with exactly their current attributes and value ranges (see `docs/PHASE_4_PLAN.md`, "M7 review").
- **Verified (2026-12-12):** format, lint, typecheck exit 0; JS unit 331/331 (shared 62, collab 18, web 251); builds OK; collab integration 51/51; backend `mvnw verify` 427/427 (4 new: 2 integration, 2 `CheckGateTest`; the concurrent-confirm test was strengthened); Playwright e2e 54/54 (real stack, Edge). Before the fixes, both new integration tests failed on the old code, and a probe confirmed the replayed bytes were served. All steps passed on the first full run.

### M8 — templates, duplication and server-side content rules
- **Templates:**
  - Four built-ins: Meeting notes, Project brief, Decision record and Weekly plan. They live in `packages/shared` as ProseMirror JSON with stable keys, and the backend's `BuiltInTemplate` keys are checked against them by a test.
  - Workspace templates are pages outside the tree.
  - **Save as template** makes a separate copy, so the page is unchanged.
  - Templates are listed (readable ones only), renamed, trashed, restored and deleted like pages.
  - A Templates page; "From template" on Pages and "Add sub-page from template…" in the page menu; a Template badge on template pages, which also offer no tree actions.
- **Duplicate:** one page ("Copy of …", placed right after the original), without its sub-pages and never with its sharing.
- **How content gets there:**
  - The backend records the source on the new page (V11 `content_source_*`) and copies its files to new objects.
  - The collab server writes the content the first time the page is opened, server-side and exactly once, under the document lock.
  - Before writing, it asks the backend again whether the opener may open the page and whether the page's creator can still read each source. If not, the page starts empty.
  - Content is rebuilt through the schema and the content rules, with file ids pointed at the copies; it is never merged byte for byte.
- **Files of copies:**
  - Every copy has its own row (`source_attachment_id`) and its own key, so deleting either side never affects the other.
  - Count and quota are checked before copying, and the quota again under the quota lock when recording.
  - Keys are queued for deletion before they are written. Anything not recorded is deleted at once; a crash is cleaned by the queue.
  - Retries with the same id copy nothing twice.
- **Permissions:**
  - A copy of a PRIVATE source is PRIVATE; asking for WORKSPACE is refused (`PRIVATE_SOURCE`).
  - Private templates are invisible to everyone who can't read them, admins included. Using one, or duplicating a page, needs read access, and the answer for "missing" and "not yours" is the same.
  - Grants are never copied. Templates and duplicates are audited in `document.created` with their source.
  - Rate limit: 120 copies per user per hour.
- **Server-side content rules (collab):**
  - Every update from a writer is checked before it is applied, stored or relayed: shared types, nodes and where they sit, marks, every attribute against an explicit rule (links, colours, alignment, levels, languages, list start/type, task state, image and file attachment ids, alt, width, align), nesting depth, and malformed bytes. Deletions are always allowed.
  - A refused update closes the connection with `invalid-content` (4422). It is never applied, stored, relayed or acknowledged; it is counted by rule and logged without content.
  - The web app shows "Not saved" and asks for a reload.
  - Every editor extension must have rules, or a test fails. The same list rules now also guard ordered-list paste in the browser (`SafeOrderedList`).
- **Pages from before M8:**
  - Served exactly as stored, never rewritten.
  - The first non-conforming state is kept once in `document_content_backups`, which only the collab role can read; problems are recorded as counts, and logs and metrics carry no content.
  - Editors can delete what doesn't fit; adding more of it is refused. Validation of new updates is never relaxed.
- **Found and fixed during M8:**
  - The V11 CHECK first let a NULL source type through with an id (three-valued logic). It is now a `CASE`; caught by a test.
  - The collab server rejected the backend's initial-content answer because the backend leaves null fields out. The fake backend in the integration tests sent explicit nulls, so only the e2e run caught it. The parser now accepts omitted fields, and the fake backend omits nulls like the real one.
  - Mutation testing showed that the quota **recheck** at recording time had no test. A test now fills the quota between copying and recording.
- **Test fixtures:** the collab integration tests wrote a `Y.Text('content')`, which the server now refuses as a foreign shared type. They now write editor-format paragraphs (`TestClient.type`/`text`). Their assertions are unchanged; no test was removed.
- **Tests:**
  - shared `content-rules.test.ts` (56): rules cover the schema, honest content passes (also after a Yjs round trip), hostile attributes and marks, sanitise and remap, templates valid;
  - collab `content.test.ts` (49): y-tiptap clients, concurrent and offline merges, inferred attribute keys, 36 hostile cases, legacy counts;
  - collab integration `content.test.ts` (15, real Postgres and Redis): raw updates and sync step 2 refused and not applied, stored, relayed or acknowledged; malformed bytes; concurrent and offline edits kept; built-in template once; copy cleaned and files remapped; source chain; not allowed → empty; two servers initialise once; backend down → `unavailable` then fine; outsiders; legacy backup once and deletions accepted;
  - backend `TemplateIntegrationTest` (14): direct API access matrix, private isolation for owner, admin, other editor and viewer, duplicate placement without grants, idempotent retries, a row and key per file, failure mid-copy and refusal after copy leave no files, quota before copy and at recording, initial-content mapping, chain, and refusal after revocation, trash or removal of the creator; `MigrationUpgradeIntegrationTest` +1 (V11 on an M7 database);
  - web `templates.test.tsx` (8) and two save-status tests for `invalid-content`;
  - e2e `templates.spec.ts` (4, real stack): a built-in template in the browser; save as template, use it as a colleague, and duplicate, with images shown, four distinct attachment ids and content pointing at them, surviving the original's trash; private template isolation through the API and the collab server; hostile raw updates refused while a browser's page stays intact.
- **Mutation checks** (each change made, the tests run, the code restored): dropping the mark-value check, the inferred attribute key, the whole server-side check, the "only if empty" initialisation guard, the null-tolerant parsing, the creator-can-read check, the quota precheck, the quota recheck and the private-copy rule. All nine were caught by failing tests: the recheck only after its new test was added.
- **Not done, stated plainly:**
  - pages from before M8 that break the rules are kept and backed up, not repaired (an operator can restore from the backup);
  - the validator checks what each update adds, not ProseMirror content expressions on the merged result (for example "a list is never empty"), because concurrent valid edits can briefly break those; the editor repairs them;
  - a page created from a source that has since become unreadable starts empty, without telling its creator why;
  - copying is limited to one page; sub-pages are not copied (decision 6);
  - built-in templates have no localisation.
- **Verified (2026-12-13):** format, lint, typecheck exit 0; JS unit 445/445 (shared 118, collab 67, web 260); builds OK; collab integration 66/66; backend `mvnw clean verify` 442/442 (15 new); Playwright e2e 58/58 (real stack, Edge; 4 new). The first full run failed format (the new e2e spec, unformatted) and 4 backend tests. Those 4 were not a code fault: the mutation script restored a source file with an older timestamp, so Maven kept the mutant's compiled class. The script now touches restored files, the regression builds the backend with `clean`, the tree was checked for mutant text, and the whole suite was rerun from the start.

### M8 — security and reliability review
Independent review of M8 before M9; no new features, no rule relaxed. Findings and outcome:
- **High, fixed — the validator could be made to check a different place than Yjs uses.** It resolved references against the update's own structs first, while Yjs skips clocks it already has and links content to its own items. Each of these crafted updates was reproduced in a test getting an `iframe` or `script` element into the page:
  - re-sending already-stored clocks as collected (GC), then adding an element after them;
  - a struct that partly overlaps stored clocks, whose new part Yjs links after the stored item, in another list;
  - a client listed twice in one update: Yjs keeps only the last entry, but `decodeUpdate` runs both together, so another client's struct could pass against the ignored entry, wait in Yjs's pending queue, and land later.

  Fix (`validate-update.ts`):
  - references resolve to the server's items below its clock;
  - an overlapping struct must continue in the place of the server's item;
  - entry headers are read the way Yjs reads them, and a duplicated client is refused;
  - clocks after a gap are held: an update filling the gap must cover all of them, and one adding to them must start after them, so held content is only ever replaced by checked content.

  A same-client update arriving before the edits it builds on (during a reconnect) is now held instead of refused.
- **High, fixed — some pages saved before M8 could not be opened.** y-tiptap drops invalid content further down the page but throws on anything other than an element at the top level, so such a page broke the editor for everyone who opened it. The server never rewrites stored content (decision 5), so the page stayed broken. Fix: the web session removes top-level non-elements before the editor binds (`lib/collab/root-guard.ts`). An editor's removal is an ordinary deletion, sent and saved; a viewer's stays local. The server kept a backup before anyone could change the page. Test `legacy-content.test.ts` (4, the real binding; the editor throws without the guard).
- **Medium, fixed — check and apply were separate steps.** Hocuspocus applied an update only after the remaining message hooks, so another connection's write could land in between and change where the checked update's content goes. No current hook waits on I/O there, but a test with a slow hook reproduced it. Fix: access control applies the update itself right after the check, after persistence's size limit (`Persistence.admit`, no longer a hook of its own: as a hook it would now run after the apply). Hocuspocus's own apply is then a no-op, with the same transaction origin and the same acknowledgement.
- **Low, open:**
  - an update referring to another client's content the server doesn't have is refused and the connection closed (`unknown-parent`); an honest client never does this, because the server relays only what it has applied;
  - copied files are queued for deletion with a 1-hour grace period, so a page creation taking longer than that would lose its copies;
  - a source file deleted while a duplicate is being made fails the request (retrying works, without that file);
  - "deletions are always allowed" lets an editor remove a required attribute (an image's id, say); the editor then drops the node, which that editor could have deleted anyway;
  - huge deleted ranges or GC lengths cost one struct each and are bounded by the update size limit.
- **No issue found:**
  - no message path reaches the document other than sync step 2 and update; every other apply is server-side (load, compaction, first content from cleaned JSON);
  - concurrent editing: eight editors at once over five seeds, editing text, lists and tasks, online and offline, with merged batches, resends and random delivery order; all accepted, all converge, and the result fits the rules. Text typed into a block deleted at the same time is accepted in either order;
  - legacy pages: served unchanged, backed up once, adding to old junk is refused, deletions accepted. The app role is refused on `document_content_backups` (checked on the live database), and deleting a page still removes its backup through the FK cascade;
  - templates and copies: built-in keys pinned on both sides; the template list filtered by access; grants never copied; copies of private pages private; source access re-checked at creation and at first open; file ids remapped, unmapped ids dropped; quota re-checked under the lock; retries and concurrent retries copy nothing twice; failures discard their copies;
  - V11: CASE-based check, unique copy index, nullable source fields, upgrade from V10 (test), each migration transactional.
- **Mutation checks** (made, run, restored; a mutant counts only if it compiled and the named test ran and failed):
  - requested: disable validation; skip attribute validation; allow unknown node types; bypass attachment-id remapping; remove private-source protection; remove the quota recheck; let a rejected update be applied and acknowledged;
  - earlier M8 mutants: mark values, inferred attribute keys, double initialisation, null-tolerant parsing, creator-can-read, quota precheck;
  - this review's fixes: own structs before the server's, no overlap check, duplicate client entries, uncovered held clocks, no atomic apply, no root guard.

  All were caught. One equivalent mutant: the older run-level duplicate check is now unreachable behind the header check and stays as a backstop. The duplicate-entry test first failed on the unmutated code, which is how the adjacent-entry case was found.
- **Verified (2026-12-13):** format, lint, typecheck exit 0; JS unit 459/459 (shared 118, collab 77, web 264); builds OK; collab integration 67/67; backend `mvnw clean verify` 442/442; Playwright e2e 58/58 (real stack, Edge). Before the full run, a web session test failed: its typing helper wrote text at the top level, which the new guard removes. The helper now types a paragraph, as the editor does; the assertion is unchanged.

### M9 — integration, end-to-end and phase QA
Owner decisions: **C1** correct the docs, no `Idempotency-Key` header; **C5** `DOCUMENT` as an audit target filter; **accessibility** with `@axe-core/playwright` (e2e dev dependency, the only new package). No schema change, so no V12.

**Plan discrepancies resolved (C1–C7):**
- **C1:** the documented `Idempotency-Key` header never existed. API_DOCUMENTATION.md "Retries and idempotency" now describes each endpoint's own mechanism (client-generated ids, versions, state checks, upserts), and `IdempotencyIntegrationTest` (8) checks every row, including 4 concurrent creates with one id.
- **C2:** collab was already in the CI e2e job, with its integration suite. Nothing to add; the new collab tests run there.
- **C3:** presence and cursors were built in M6, not Phase 5; decision F is annotated.
- **C4:** ARCHITECTURE.md marks IndexedDB/Dexie and the service worker as not built yet.
- **C5:** `targetType=DOCUMENT`, with `targetId` for one page's history ("Show this page's history" on the activity page); a "Files" category with labels for `attachment.*`; `document.created` described by its source. Pages and files never carry a label.
- **C6:** the 5 MB target equals the 5 MiB limit, so the smoke test measures a 4.5 MB page.
- **C7:** README Phase 4 section.

**Tests added:**

| Area | Tests |
|---|---|
| e2e helpers | `support/documents.ts` (shared by editor, templates and attachments specs, assertions unchanged); `support/storage.ts` lists MinIO with SigV4 (Node `crypto` + `fetch`, no dependency) |
| `lifecycle` (2) | a page's whole life: sub-pages and files, template and duplicate, two editors, trash, restore, purge; database rows, MinIO objects, quota and collab state checked at each step. A copy of a never-opened copy; a copy whose source was trashed first |
| `revocation` (7) | against an open editor: role lowered, page made private, ownership handed over, other sessions signed out, password changed, workspace deleted, member removed |
| `accessibility` (2) | axe WCAG 2.1 A/AA scans of the page view, sharing dialog, page menu, pages, templates, trash, activity, overview, members; keyboard: skip link, page menu, sharing dialog (focus trapped, returned), visibility radios, file actions, template picker |
| `responsive` (+3) | page view, editor, files, page menu, sharing dialog, pages index, templates (long titles), template picker and trash at 1280, 768 and 375 |
| collab `consistency` (4) | duplicate delivery applied and stored once; offline edits merged after compaction and after a server restart; refused after access ended |
| collab `performance` (3) | see below |
| backend | authorization matrix (3: 18 endpoints × owner, admin, other editor, outsider, granted viewer on a private page; lists and a private template), idempotency (8), audit `DOCUMENT` filter (1), tree listing with 1,000 pages (1) |
| web unit | session re-authentication (3), dialog focus (2), audit labels and page history (4) |

**Bugs found and fixed:**
- **Medium — revoked sessions left editors open as "Reconnecting".** After "sign out other sessions" or a password change, the collab server correctly closed the document, but the provider does not reconnect a document the server closed, so the editor never re-authenticated nor signed out (since M6). Fix (`lib/collab/session.ts`): after `unauthenticated`/`token-expired`, refresh and re-send the token on the same socket (`sendToken()`, 500 ms × failures); a failed refresh signs the user out. The server never accepted writes in that state: this was a stuck client, not an access leak.
- **Low — a lost acknowledgement left changes shown as unsaved.** A client whose `persisted` message was lost re-sent updates the server already had; nothing new was stored, so no acknowledgement came until the next edit. Fix: the server sends the latest acknowledgement to a connection when it joins (`connected` hook).
- **Accessibility:**
  - the workspace switcher's and account menu's accessible names didn't contain their visible text (WCAG 2.5.3); the names now include it (`Workspace: {name}, {role}. Switch workspace`, `Account menu: {name}, {email}`) and avatar initials are drawn with CSS;
  - open menus hid focusable content with `aria-hidden` (Radix modal menus): menus are non-modal now;
  - dialogs opened from state returned focus to `<body>`: they now return it to the opener, or to the menu's button;
  - the visibility radios became disabled while saving, which dropped keyboard focus: they stay focusable (`aria-disabled`).
- **Low — sideways scrolling on phones (since M5).** On the Pages index, "Recently opened" grew wider than a 375 px screen once a page with a long title had been visited: below the `sm` breakpoint the grid had no column template, so its implicit column sized to the title instead of truncating it. The template picker and the template list had the same pattern. Fix: `grid-cols-1` (`minmax(0, 1fr)`). Found by the new mobile responsive test, which now also checks a long template title and the picker.
- **Test-only, found by the full run:**
  - `documents` reloaded right after a drag showed the move (optimistic), aborting the move request; it now waits for the server's answer;
  - `lifecycle` waited 20 s for MinIO, but the storage-deletion job runs every minute; it now waits up to 90 s.

**Selectors changed:** five e2e selectors and one unit test matched the switcher's old exact name. They now match the new name, which includes the role. The account menu is matched by `/Account menu/`, which is unchanged.

**Performance (smoke tests, this machine, local Docker; limits in the tests are generous):**

| Measurement | Result | Target |
|---|---|---|
| Open a 4.5 MB page, loaded from Postgres (fresh server) | 158–231 ms | < 2 s |
| Open it with the server warm | 55–83 ms | — |
| Write and store 4.5 MB in 5 updates of 900 KB | 791–943 ms | — |
| 2,000 single-character updates, stored ~1,000 times | 31 s; 2 compactions; log 0 rows afterwards | log bounded (≤ 500 rows) |
| 20 people × 25 edits at once | converge in 275–472 ms, stored state matches | — |
| List 1,000 children (750 visible) in pages of 100 | 570 ms, 8 requests | — |
| First sidebar page (50) / open a page | 82 ms / 142 ms | — |

**Security regression (mutation checks):** made, run, restored. A mutant counts only if it compiled and the named test ran and failed. 25 of 26 were caught:
- **M9 mutants:**
  - admins read private pages: caught by the matrix test;
  - private pages in listing SQL: caught by the tree test, because the policy backstop still drops them and only page sizes break, so there is no leak;
  - no `DOCUMENT` filter: caught by the audit test;
  - no re-authentication: caught by the session test;
  - no connect acknowledgement: caught by the consistency test;
  - no dialog focus return: caught by the dialog test.
- **M8 mutants rerun** (20, among them disabling validation, private copies and quota): all caught except `client-twice-run`, the equivalent mutant already recorded in M8.

**Verified (2026-12-13):**
- format, lint and typecheck exit 0;
- JS unit 468/468 (shared 118, collab 77, web 273);
- builds OK;
- collab integration 74/74;
- backend `mvnw clean verify` 455/455;
- Playwright e2e **72/72** (real stack, Edge), complete run after every change. On the way:
  - the first full run went 70 passed and 2 failed: the two test races above;
  - the second went 71 passed and 1 failed: the mobile overflow above;
  - each was fixed and the affected specs rerun green before the final full run.

**Open, not part of M9:**
- the D12 CI action bumps and a Firefox project (D8), which need a CI run to verify;
- the workspace avatar presigned-PUT follow-up (Phase 3).

## Phase 5 — Distributed collaboration (M0–M8 merged; gate open)

**Status, 2026-12-21:** M0–M8 are merged to `main`: M0 in PR #6, M2a–M5 in PR #7 and PR #9, M6–M8
in PR #10 (merge `339abb6`, 2026-12-18). The first `main` CI run after PR #10 (#24) failed two
e2e specs (the lifecycle "Deleted for good" locator and the revocation UI across instances);
PR #11 fixed both and is merged (`c9585f3`, 2026-12-21). The latest `main` CI run, #26 on `c9585f3`,
passed, including the e2e job with `multi-instance.spec.ts`. **The Phase 5 gate stays open:**
Scenarios B, F and G are blocked (defined nowhere in the repository), and the decisions listed
under "Open questions for the owner" are unresolved. No production readiness is claimed.

Plan: `docs/PHASE_5_PLAN_DRAFT.md`. Architecture and security specification:
`docs/PHASE_5_FANOUT_SPEC_DRAFT.md` (revision 2). Spike evidence: `docs/PHASE_5_M1_FINDINGS_DRAFT.md`.
All three are DRAFTs until the owner's review.

**Decisions (owner, 2026-12-14/15):**
- Option B: a first-party Redis fan-out with HMAC-SHA256-signed messages. `@hocuspocus/extension-redis` is not used.
- Approved: D1, D3, D5, D6, D7, D9, D8a–D8d and D10.
- Approved with conditions: D2 (bounded re-validation of remote content) and D4 (2 s remote store delay, provisional until M5 measures it).
- D8 changed: the backend's revocation channel is authenticated in Phase 5 (milestone M2r, Ed25519) before multi-instance collaboration counts as production-ready.
- Milestone order: M2a → M2b → M2r → M2c → M2d.

### M0 — workspace avatar storage swap + CI action updates (merged, PR #6)
See "Follow-ups" item 1 below.

### M1 — fan-out spike (done)
Upstream `@hocuspocus/extension-redis` accepted forged content and presence and crashed the process
on malformed input and during a Redis outage. A signed prototype passed every check. Details in the
findings draft.

### M2a — Hocuspocus contract and version pin (merged, PR #9)
- `@hocuspocus/server` range `^4.10.0` → `~4.10.0` (lockfile specifier only; 4.10.0 stays installed).
- `apps/collab/test/hocuspocus-contract.test.ts`, 13 tests against a bare Hocuspocus server:
  - H1/H2: store hooks by origin;
  - H2: `onChange` is not awaited;
  - H3: relay of every origin;
  - H4/H5: load-hook order;
  - H6/H7: `redis` awareness;
  - H8: debounced `storeDocumentHooks`;
  - H9: `beforeBroadcastStateless` not awaited, plus a static check;
  - H10: priority order;
  - H11: unload order;
  - H12: Yjs delta, merge and awareness semantics;
  - a version guard.
- They run with the unit tests (no Postgres or Redis needed).
- **New finding:** Hocuspocus doesn't await `onChange` either. A rejecting `onChange` hook is an
  unhandled rejection, so the fan-out's must never reject. This is recorded in the specification
  (§7.1, H2).

### M2b — fan-out protocol core (merged, PR #9)
- **`apps/collab/src/fanout/`:**
  - `keys.ts`: secret decoding and strength rules, HKDF-SHA256 key derivation, key ids, keyring;
  - `envelope.ts`: the v1 binary envelope, HMAC-SHA256 over a domain tag + channel + header +
    payload, constant-time verification, size limits, room/channel binding;
  - `payloads.ts`: per-type payload codecs with exact-length, bounds-checked decoding;
  - `replay.ts`: sender ids, sequence numbers, freshness window, replay refusal, bounded sender table;
  - `config.ts`: `COLLAB_FANOUT*` settings with fail-fast validation.
- `app.ts` and the main `config.ts` are unchanged, so fan-out can't be switched on yet.
- **Tests:** `apps/collab/test/fanout/` has 79 tests:
  - known-answer vectors, including an independent RFC 5869 HKDF;
  - every refusal reason;
  - every single-bit change refused;
  - the startup-validation matrix;
  - secrets never appearing in errors, `inspect`, JSON or pino logs;
  - development keys refused in production.
- **Fuzzing:** 133 729 seeded inputs through the unguarded parsers: random bytes, mutated
  envelopes, mutations re-signed by a key holder, and payloads of every type. No exception, and
  nothing malformed accepted.
- **Coverage** (V8, measured with a coverage provider installed outside the repository; the repo
  has none): 100 % statements, branches, functions and lines of `src/fanout/`.
- **Mutation checks:** 15 of 15 deliberate weakenings fail tests, among them skipping the MAC,
  dropping channel binding, accepting an equal seq, skipping freshness or size limits, allowing the
  development secret in production, and printing a key.
- **Results, 2026-12-15:**
  - collab unit tests 169/169;
  - collab integration tests 74/74;
  - typecheck, ESLint and Prettier clean.

### Coverage gate (owner Decision 1, 2026-12-15)
- `@vitest/coverage-v8` 5.1.2 (exact: its peer requires vitest 5.1.2, the installed version) as a collab devDependency.
- `pnpm --filter @syncspace/collab test:coverage:fanout` enforces 100 % statements, branches, functions and lines on `apps/collab/src/fanout/` only; CI runs it after the TypeScript tests.

### M2r — authenticated revocation channel (merged, PR #9)
- **Backend:**
  - every revocation message, heartbeats included, is signed with Ed25519 (`SSRV1.<keyId>.<payload>.<signature>`) and carries the instance, a sequence number and `sentAt`;
  - one publisher thread numbers, signs and publishes in order; request threads only queue;
  - a failed or refused message leaves a hole in the numbers and counts as a failure, without affecting the transaction;
  - DOCUMENT events are split into chunks of at most 500 ids;
  - `SYNCSPACE_REVOCATION_SIGNING_KEY` holds the key. The prod profile refuses to start without it, or with a malformed, non-Ed25519 or development key; only the key id is logged.
- **Collab:**
  - the subscriber verifies the signature (`COLLAB_REVOCATION_VERIFY_KEYS`, 1–2 public keys; production requires them and refuses the development key), the strict payload, per-instance order and heartbeat freshness;
  - forged, malformed, replayed or stale messages are counted (`revocationRejected`), logged at most once a minute per reason, and change nothing;
  - a hole, a new instance or a changed failure count re-checks every room.
- **Phase 4 fix:** `AccessControl` measured the write lease with `Date.now()`, so setting the clock back stretched it. The lease, coverage and gaps now run on the monotonic clock, and a heartbeat covers only up to when it was sent. Token expiry stays on wall-clock time.
- **Guarantee (tested):** a revoked editor's write is never applied later than `COLLAB_WRITE_LEASE_MS` + 1 s after the revocation is published, and never acknowledged.
- **Results, 2026-12-15:**
  - backend `mvnw verify` 474/474;
  - e2e `revocation`, `collab`, `sessions`, `access` specs 18/18 (real servers, signed channel);
  - collab unit 215/215 and integration 78/78;
  - fuzz of 100 000 inputs;
  - mutation checks 14/14 (collab) and 9/9 (backend);
  - fan-out coverage gate 100 %;
  - typecheck, ESLint, Prettier and build clean.
  Details: spec §14.
- **Finalisation (owner approval 2026-12-15, spec §14.4):**
  - backend publisher metrics: queue depth, publish latency (by kind and outcome), drops, failures; a saturation test proves request threads never wait for a hung Redis;
  - the known capacity limit (≈270 signed messages/s per backend instance) is recorded, and M5 measures the queue under load;
  - Redis ACLs are a production-readiness requirement;
  - an independent adversarial review found 6 issues, all fixed with tests: two backend instances (F1), clock skew combined with delay (F2), the verification cost under a forged flood (F3), stale authentic messages (F4), the published test key in production (F5), and the missing development-key warning (F6). One F2 corner case remains and needs an owner decision (§14.4);
  - results after the fixes:
    - backend `mvnw verify` 477/477;
    - collab unit 223/223 and integration 78/78;
    - collab mutation checks 23/23 and backend 10/10 detected;
    - e2e `revocation`, `collab`, `sessions`, `access` specs 18/18;
    - coverage gate, typecheck, ESLint and Prettier clean.

### M2c — multi-instance document editing (merged, PR #9)
- **What it does:** with `COLLAB_FANOUT=on`, every collab instance holding a document shares its updates with the others over signed Redis pub/sub (spec §15). Off by default; nothing changes for one instance.
- **Built:**
  - the `Fanout` extension:
    - subscribes before the database read, buffers what arrives meanwhile, and catches up with its peers on load;
    - publishes once per turn and checks each received message in order: signature, replay, quarantine, payload, content;
    - stores remote changes after a short delay and tracks presence ownership across instances;
  - `RemoteContent`: re-validation, deferral with memory and CPU caps, catch-up, a 5-minute quarantine;
  - `RedisBus` and strict awareness decoding;
  - `HeldContentGuard` (every server).
- **Guarantees (tested):**
  - remote content is authenticated and re-validated before it touches a document;
  - forbidden content is never applied, stored or relayed;
  - duplicates, reordering and drops converge;
  - every instance stores what it holds, and "Saved" still means this instance's own commit;
  - an instance killed mid-edit loses nothing acknowledged;
  - authorization, permissions and revocation stay per instance;
  - nobody can show presence under another user's id or take over another instance's.
- **Independent reviews:** two passes (the code, then the fixes). 8 + 4 findings, all fixed with tests (spec §15.2). Among them:
  - an editor's held part leaked to browsers across instances and could become a script (reproduced);
  - honest peers could be quarantined;
  - the quarantine had no end;
  - catch-up replies could be amplified;
  - presence entries were unbounded;
  - presence could be wiped before Presence decided;
  - the CPU budget was per document;
  - second pass: a catch-up reply could wait behind its sender's held update; cached diffs went stale after deletions; held *deletions* could erase another person's future text; any local connection could take over another instance's user's presence id.
- **Needs owner approval:** held parts and held deletions are no longer kept on any server (spec §15.3; also `ARCHITECTURE.md`). This replaces the approved rule "held parts stay pending" in §4.3. Phase 4 behaviour is the same for honest clients.
- **Other changes outside the fan-out:**
  - `validateUpdate` refuses a delete set with an empty range. The fuzz found that such an update was half-applied before Yjs threw;
  - the CI `web` job gets a Redis service for the bus tests.
- **Results, 2026-12-16:**
  - collab unit 312/312 (19 files, includes the receive-pipeline fuzz) and integration 101/101;
  - fan-out coverage gate 100 %;
  - mutation checks 53/53 killed;
  - e2e `revocation`, `collab`, `sessions`, `access`, `editor`, `templates` specs 30/30 (real stack, Edge);
  - typecheck, ESLint and Prettier clean.
- **Measured (M5 baseline):**
  - 50 edits over 2 instances → 0.94 rows per edit;
  - remote validation averaged ≈ 0.1 ms; the worst case (≈ 1 MiB) took 72 ms, more than one pass budget; M5 measures real loads.
- **Then (M2d, below):** reconnect handling, anti-entropy, heartbeats, key-mismatch detection, health reporting, rotation tests.

  Details: spec §15.

### M2d — recovery, synchronization and key rotation (merged, PR #9)
- **What it does:** the fan-out of M2c recovers by itself from Redis outages, lost messages and silent subscription loss, detects instances whose signing keys don't match, and reports its state (spec §16). No migration, no dependency, no wire-format change.
- **Built:**
  - reconnect: re-subscribe everything as one barrier, with backoff; then every open document catches up both ways and re-shares presence;
  - retries: unanswered catch-ups (3 times), failed publishes, subscribes that failed at start or load;
  - a watchdog: own messages that stop coming back, or publishes that keep failing while Redis looks up, reconnect the bus; TCP keepalive; a 2 s command timeout;
  - anti-entropy every 60 s per open document, with no redundant second half;
  - heartbeats every 5 s: live peers, `INSTANCE_LEAVING`, key-mismatch detection (both directions), degraded not failing (D6);
  - `/health` gains `fanout: { state, peers }`; `/metrics` gains recovery counters and the key status (public key ids and instance ids only).
- **Guarantees (tested):**
  - Redis cut, blackholed, or silently useless on one instance: editing and storing go on, and everything converges after recovery (≈ 200 ms after Redis is back in the cut test);
  - several instances reconnecting at once converge; an instance restarted mid-editing loses nothing acknowledged;
  - recovery never brings in unauthorized content: a revoked editor stays out, and a forbidden catch-up answer is refused;
  - delayed and duplicated catch-ups converge; delta catch-up equals the merged full state (property test, random histories with deletions);
  - rotation through all three steps with live editing: no mismatch, no disconnect outside the restarted instance;
  - mismatched keys: `key-mismatch` with HTTP 200, no secret in logs, everything stored, merged once keys match.
- **Independent review:** 6 findings (1 high, 2 medium, 3 low), all fixed with tests (spec §16.2):
  - silent subscription loss went undetected, with health `ok`;
  - a document's failed subscribe during a resubscribe was marked healthy;
  - one key holder could starve honest catch-ups, which were never retried;
  - the resync after a key mismatch could be dropped;
  - forged `unknown-key` messages could flip health, flood logs and force resyncs;
  - redundant second-half deltas.
  Building the watchdog exposed two more races, both fixed and tested.
- **Changes to M2c behaviour:**
  - the 1/s catch-up limit is keyed by (peer, state vector, document version);
  - one sender id gets at most 3 of a document's 8 replies a second.
- **Not built, for owner review:** the "full resync after 3 failed delta rounds" of spec §6.5 (§16.1 explains why it adds nothing).
- **Results, 2026-12-16:** 
  - collab unit 351/351 (20 files) and integration 111/111;
  - fan-out coverage gate 100 %;
  - mutation checks: M2d 49/49 killed (two after a test was tightened), M2c 53/53 killed (rerun);
  - e2e `revocation`, `collab`, `sessions`, `access`, `editor`, `templates` specs 30/30 (real stack, Edge);
  - typecheck, ESLint and Prettier clean.
- **Measured:** recovery after a Redis cut ≈ 200–230 ms; the M2c baseline is unchanged.

  Details: spec §16.

### M3 — presence and authorization across instances (merged, PR #9)
- **What it does:** presence converges across instances and is cleaned up when users leave, move, are revoked, or their instance goes silent; revocation is tested across instances (spec §17). No migration, no dependency, no wire-format change, no backend or frontend change.
- **Built:**
  - a document opened while peers hold it asks who is there (shown 78 ms after joining);
  - throttled presence answers are postponed, not dropped;
  - a silent peer's users are removed after 15 s; on a bus loss lasting more than one heartbeat period, peers' presence is removed and comes back after the resubscribe;
  - presumed removals remember a floor clock, so the owner's state shows at once and a delayed older state can't bring a departed user back;
  - a stale state takes no ownership; clock jumps over 1 000 000 are refused;
  - a moved browser shows at once on the instance it left (re-share on removal);
  - removals of local presence are published again for 30 s after a failed publish, reconnect or query;
  - fixed an M2c bug: when a connection closed, its id stayed "published here", so later states for it from a peer were dropped.
- **Revocation across instances (tested):** a user revoked on two instances is closed on both, and their presence disappears everywhere; writes sent after the revocation while the backend decides land nowhere; a user revoked while one instance is cut off is never shown again there and can't come back through it. Measured window: closed within 14 ms, presence gone everywhere within 31 ms.
- **Independent review:** 6 findings (2 medium, 1 low–medium, 1 low, 2 nits), all fixed with tests (spec §17.2): a key holder could crash an instance through a missing meta clock; a key holder could hide a user with a clock jump; a delayed old state could bring back a departed user; cursors flickered on every bus blip; a returning peer was never asked; a redundant postponed answer.
- **Results, 2026-12-16:**
  - collab unit 371/371 (21 files) and integration 121/121 (11 files);
  - fan-out coverage gate 100 %;
  - M3 mutations 34/35 killed (the survivor is equivalent, §17.4);
  - typecheck, ESLint and Prettier clean.

  Details: spec §17.

### M4 — failure recovery and resilience (merged, PR #9)
- **What it does:** defines and proves what the system guarantees about acknowledged edits, persistence, recovery and convergence (spec §18.1, G1–G5), and closes the four M2 limitations. No migration, no dependency, no wire-format change.
- **Built:**
  - **faster watchdog:** its own clock, a probe on an idle control channel, stall detection, `COLLAB_FANOUT_WATCHDOG_MS` (3 s). A silent loss is now noticed in ≈ 4.7 s (was ≈ 15–20 s);
  - **reconciliation with the database:** each open document reads the update log after its mark (`DocumentStore.readSince`) at load, every anti-entropy round, and at once when a peer leaves or goes silent. Edits stored but never published (crash, lost Redis, an unload with failed publishes) reach every open copy. The state is neither republished nor stored again;
  - **introductions:** a new instance is known to its peers within milliseconds;
  - **`catching-up` health:** `ok` only when nothing known is missing (failed publishes, catch-ups unanswered or out of retries while peers hold the document, deferred updates, pending or failing reads).
- **Guarantees (§18.1):**
  - acknowledged = committed (G1);
  - unacknowledged edits held by a client are resent to any instance (G2);
  - open copies converge once failures end (G3);
  - stored but unpublished edits reach open copies within one anti-entropy period, or at once on goodbye or silence (G4);
  - health tells what an instance can know (G5);
  - "Not guaranteed" is listed too.
- **Tested with real process kills:** after storing and before publishing; after publishing and before storing; at random points (5 runs); kill and restart; plus a 20 s outage, Redis down at startup, backend down, key rotation while cut off, an unload with failed publishes.
- **Independent review:** 11 findings (2 high, 1 medium–high, 3 medium, 4 low, 1 nit) plus weak tests, all fixed (spec §18.3). The two high ones: the first version's read-back was event-driven and missed unloads and later stores. It was replaced by reconciliation.
- **For owner approval (§18.5):** reconciliation reads the database once per round per open document; the new `COLLAB_FANOUT_WATCHDOG_MS`; probe and introduction heartbeats.
- **Results, 2026-12-16:**
  - collab unit 387/387 and integration 134/134;
  - fan-out coverage gate 100 %;
  - M4 mutations 53/53 killed;
  - e2e `revocation`, `collab`, `sessions`, `access`, `editor`, `templates` specs 32/32 (real stack, Edge);
  - typecheck, ESLint and Prettier clean.

  Details: spec §18.

### M5 — load harness and performance baseline (merged, PR #9)
- **What it does:** measures; changes no behaviour. No dependency, migration or infrastructure.
  Spec §19.
- **Built:**
  - `/metrics`: persistence, delivery-lag and validation percentiles, plus process memory, CPU
    and event-loop figures (per read);
  - the load harness `apps/collab/load/` (`npx tsx load/run.ts [smoke|full]`): real collab
    processes with production timings, real Postgres and Redis, WebSocket clients, the signed
    revocation heartbeat. It runs 16 scenarios;
  - `load/validate-bench.ts`;
  - the CI smoke test `test/integration/load-smoke.test.ts`;
  - the backend `RevocationThroughputMeasurement` (off unless `-Dsyncspace.measure=true`).
- **Baseline (one Windows laptop; local figures, not production capacity):**
  - propagation p95 6–11 ms and p99 12–50 ms with 200 users on 1–3 instances;
  - 1 000 documents and 2 000 connections per instance: p99 210 ms, 241 MiB, 26 % CPU;
  - acknowledgements p95 ≤ 2.15 s;
  - a 15 s Redis outage converged 1.3 s after Redis returned; an instance kill was repaired in
    74 ms; nothing was lost;
  - Redis CPU ≤ 3.6 %.
  - §5.2 targets: met locally, except:
    - 50 + 150 clients on one document (the single harness process saturates);
    - reconnect with client backoff (not modelled).
- **M2 findings:**
  - the 1 MiB validation figure was not the worst case. Dense updates of that size block the
    event loop for ≈ 370–600 ms (D-M5-1);
  - Ed25519 signs ≈ 750/s on a quiet machine (≈ 234/s under load), and the publisher drains
    ≈ 300 events/s (D-M5-3);
  - the catch-up budget can be exhausted by a fan-out key holder using many sender ids. Honest
    first syncs fell back to the database 8/8 times (D-M5-2);
  - silent loss was closed in M4.
- **Found and fixed during M5 (harness):** no revocation heartbeat. Every write waited for an
  authorization; at 2 000 connections per instance the server refused 278 sessions fail-closed.
  The baseline was re-run with the heartbeat.
- **Independent review:** 19 items (4 high, 5 medium, 10 low), every figure-affecting one fixed
  before the final run (spec §19.6).
- **For owner decision:** D-M5-1 to D-M5-4 (spec §19.5). The §5.2 targets are to be confirmed
  or revised.
- **Results, 2026-12-17:**
  - collab unit 395/395 and integration 135/135;
  - fan-out coverage gate 100 %;
  - M5 mutations 15/15 killed;
  - backend `verify` 477 tests, 0 failures (the measurement class runs only when named with `-Dtest`);
  - typecheck, ESLint and Prettier clean.

### M6 — reconnect storms and the watchdog (merged, PR #10)
- **What it does:** an instance dying, or Redis returning, no longer brings every client or instance
  back at the same instant; closes the medium item above. No dependency, migration or
  infrastructure. Spec §20.
- **Web** (`lib/collab/session.ts`, shared `reconnectDelayMs`):
  - reconnects wait 1 s plus a random part of 2 s, then the upper half of a window doubling to
    30 s after each failed handshake; a sync resets it;
  - the 15 s handshake deadline restarts on authentication;
  - `unavailable` is retried on the same socket (token and sync) after the same delay; the
    deadline pauses meanwhile; the retry is cancelled when the socket drops or a new one opens;
  - back online: a random part of 2 s, not the backoff;
  - review fix: both same-socket retries (also the existing re-authentication) now sync, not only
    send the token.
- **Collab fan-out:**
  - jittered Redis reconnect (at most 2 s) and resubscribe backoff;
  - `ready` only once both Redis connections are up; a publish failing while the publisher is
    down arms no watchdog (two faults the jitter exposed, both found by tests);
  - catch-up replies over the budget are held over to the next second instead of dropped (they
    left instances apart until anti-entropy while both said `ok`); same budget;
  - a peer refused for its clock and accepted again triggers a catch-up (only a newer seq from a
    known sender counts, so replays without the key cannot).
- **Measured** (one laptop, local figures; spec §20.5):
  - instance killed with 1 000 clients: with the client policy, 100 % resynced within 10 s on a
    quiet machine (main and M6 alike, p95 5.9 s; without the policy 79.8 %); on a busy machine
    69.5–77.5 % (survivors CPU-bound). 100 % within 35 s and nothing lost in every run;
  - Redis recovery, 4 × 100 documents: M6 reconnects faster and turns healthy sooner than main;
    convergence 4.1–5.0 s (main 4.2–5.5 s) interleaved, 4.3–8.7 s in later runs. **The 5 s
    target is not demonstrated on this machine** (for main either);
  - no per-instance cold-load limit added: the server was CPU-bound, not herded, when targets
    were missed.
- **Independent review:** 14 items (1 high: the `unavailable` retry never synced); all fixed or
  documented (spec §20.3).
- **Results, 2026-12-17:** collab unit 408/408, integration 141/141, fan-out coverage 100 %
  (1680/1680 statements, 929/929 branches), web 282/282, shared 124/124, mutations 26/26 killed,
  e2e (editor, collab, revocation, sessions, refresh-resilience) 25/25 with fresh builds;
  typecheck, ESLint and Prettier clean.

### M7 — browser e2e across instances (merged, PR #10; green in CI)
- **What it does:** real browsers on different collab instances, against the real web app,
  backend, Postgres and Redis. Spec §21. No dependency, migration, application change or CI
  workflow change.
- **Fixture** (`e2e/support/instances.ts`):
  - starts N collab processes from `apps/collab/dist` with fan-out on, each behind a Redis proxy
    of the test's own (so a test can cut Redis for the collab servers only);
  - pins each page to an instance by bridging its socket (`routeWebSocket` to Node's
    `WebSocket`), failing over to a live instance;
  - `hold()`/`release()` and `move()` decide when, and where, a page reconnects;
  - checks that the instances really are different processes: fan-out peers, process ids, and
    per-instance connection counts.
- **Specs** (`e2e/tests/multi-instance.spec.ts`, 7):
  - two people on two instances (presence, carets, simultaneous edits, saved, read back from
    each);
  - an instance killed mid-session, then restarted;
  - a dropped connection back on the other instance;
  - Redis down while both edit;
  - permission narrowing and removal across instances;
  - switching pages;
  - no access, impersonation or forged fan-out message on any instance.
- **Review:** a flaky reconnect window, leaked browser contexts and orphan processes were fixed;
  the cross-instance presence takeover and a disconnect-without-crash case were added; one wrong
  test premise was corrected (page grants vs workspace role). Two mutation controls both failed
  as they should.
- **Results, 2026-12-18 (Edge, fresh collab and web builds):**
  - full Playwright suite 78/78 in 18.5 min (all specs, with the first six new ones);
  - `multi-instance.spec.ts` 7/7, then 21/21 with `--repeat-each=3` (8.8 min);
  - e2e typecheck, ESLint and Prettier clean.
- **CI (after merge):** the first `main` run after PR #10 (#24) failed
  `multi-instance.spec.ts` "permission changes and revocation reach a page open on another
  instance" (the lost-access explanation was replaced when the page's refetch failed) and
  `lifecycle.spec.ts` (an ambiguous locator). Both fixed in PR #11 (below). Run #26 on `c9585f3`
  passed; the e2e job took about 19.5 of its 30 minutes, so the timeout has room but stays a
  risk as the suite grows (owner decision listed below).

### M8 — Phase 5 QA and gate (merged, PR #10; gate open)
- **Full regression, 2026-12-18:**
  - backend `verify` 477/477;
  - collab unit 408/408, integration 141/141, fan-out coverage 100 % (1680/1680 statements,
    929/929 branches);
  - web 282/282; shared 124/124;
  - browser e2e 79/79 (26.3 min, busy machine);
  - load smoke profile clean: 16 scenarios, nothing missing, unacknowledged or missing from the
    database;
  - typecheck, ESLint and Prettier clean; the frozen lockfile installs. Spec §22.1.
- **Fault found and fixed:** the M6 thirty-loss storm test failed once under machine load. A
  per-document watchdog at the test's 150 ms timescale resubscribed once more, by design. The
  test now uses the production minimum of 1 s and keeps its strict assertion; 12 stressed runs
  passed. Test-only change (spec §22.2).
- **Review** (spec §22.3):
  - no runtime dependency or migration in Phase 5;
  - `pnpm audit --prod`: 4 `postcss` advisories inside Next (pre-existing; a dependency decision);
  - secrets never committed or logged; timers cleared on stop.
- **Docs:** ARCHITECTURE §4d (several instances as built) and the stale single-instance
  statements, README (fan-out variables), DATABASE (no schema change), plan and spec §22.
- **Gate:**
  - CRDT convergence across instances is met locally;
  - **Scenarios B, F and G stay blocked** (still undefined in the repository);
  - the production fan-out default is the owner's decision.
  - **No production readiness is claimed:** Redis ACLs, NTP, key provisioning and TLS are
    documented requirements, not tested here (spec §22.5).

### Post-merge fixes (merged, PR #11, `c9585f3`, 2026-12-21)
- **Cause:** the first `main` CI run after PR #10 (#24) failed two e2e specs. Revocation itself
  worked in both: collab closed the connection and the content left the screen.
- **`e2e/tests/lifecycle.spec.ts`:** the locator matched both the "Deleted for good" toast and
  the trash page's header (strict mode). It now matches the toast. Test-only change.
- **Web, lost access** (`apps/web/src/components/documents/document-view.tsx`):
  - the explanation shown when access to an open page is withdrawn now stays when the page's own
    refetch returns 404 (it used to be replaced by "Page not available" about 50 ms later, with
    the unsaved-changes count); every action on the page stays hidden (share, menu, title,
    attachments, sub-pages);
  - the lost-access mark is cleared whenever the view moves to another page, so a page whose
    access was given back meanwhile is judged afresh. The server still decides every access.
  - Tests: unit tests in `document-view.test.tsx` (each fails without its fix); the e2e
    revocation checks (editor, revocation, multi-instance) wait for the refused reload before
    asserting.
- **CI:** run #26 on `c9585f3` passed (all jobs).
- **Known limitation, unchanged:** after access is revoked, the document stays in browser memory
  until the page unmounts. Its content and actions are hidden and unusable at once, but the
  in-memory copy is not cleared earlier (see "Open Phase 4 limitations", Low (M6)).

## Outstanding issues / blockers
1. ~~No GitHub remote, so the Phase 1 gate "CI green" is unverified.~~ — resolved: remote `origin` added, CI green on PR #1, merged.
2. ~~Local PATH selects JDK 20~~ — resolved (corrected 2026-12-10). Temurin JDK 21.0.13 is installed and is first in the machine PATH, ahead of Oracle's `javapath`; `JAVA_HOME` (machine) points to it. Verified in a fresh environment: `java -version` and `javac -version` report 21.0.13.1, and plain `java -jar` starts the backend. Oracle JDK 20 remains installed but is no longer selected by new terminals. (The earlier report came from a shell session that predated the JDK 21 install.)
3. Docker Hub pulls from this network stall intermittently; Testcontainers aborts after 30 s. Pre-pulling `postgres:16-alpine` / `redis:7-alpine` with `docker pull` works around it.
4. Repo lives in Dropbox — `node_modules`/`target`/`.next` should be excluded from sync.
5. Next.js `output: 'standalone'` needs symlink rights on Windows, so it's opt-in (`NEXT_OUTPUT_STANDALONE=true`) for the Phase 11 image build.
6. ~~`/actuator/prometheus` is unauthenticated~~ — resolved in Phase 2 M2 (requires authentication).

## Follow-ups and deferred work (after Phase 4)
Nothing here is resolved; each item stays until a change fixes it or the owner closes it. Sources: the review sections above and `docs/PHASE_4_PLAN.md`.

**Security follow-up (separate change, not part of Phase 4):**
1. ~~**Workspace avatar storage swap (Phase 3).**~~ — **fixed in M0** (branch `fix/workspace-avatar-storage-swap`, before Phase 5): confirm now writes the validated bytes to a new server-only key, which becomes the avatar; the upload key is deleted and queued in `storage_deletions` until its URL expires; rejected uploads are queued the same way; replaced and removed avatars are queued too. Regression tests in `WorkspaceAvatarIntegrationTest` (overwrite after confirm, rejected upload, concurrent confirms, replace and remove). No migration. Accepted Phase 3 risk, unchanged: a presigned avatar URL works for whoever holds it for 10 minutes.

**Open Phase 4 limitations, by severity:**
- ~~**Medium (M6):** if the backend takes longer than 15 s to authorize a collab connection, the session drops and retries every ~16 s instead of waiting. Bounded, no leak.~~ — **fixed in Phase 5 M6** (spec §20): the handshake deadline restarts on authentication, `unavailable` is retried on the same socket after a growing, jittered delay (token and sync), and reconnects are jittered.
- **Low (M6):**
  - after revocation, the document stays in browser memory until the page unmounts; its content
    and actions are hidden and unusable at once (still true after Phase 5 and PR #11);
  - ordered-list `start` and task `checked` are not range-checked (plain values, no injection);
  - the read-only notice wording uses the REST access level;
  - names in presence come from the first 100 members.
- **Low (M7):**
  - images are served as uploaded: EXIF (including GPS) is kept, with no stripping or re-encoding;
  - PDF contents are not inspected; PDFs open only on the storage origin, never embedded;
  - development MinIO answers CORS for any origin (production buckets are provisioned restricted);
  - UUIDv7 object keys reveal their creation time;
  - an image node pointing at a PDF shows as unavailable;
  - no malware scanning, no thumbnails.
- **Low (M8 review):**
  - an update referring to content the server doesn't have is refused and the connection closed (`unknown-parent`);
  - copied files have a 1-hour grace period in the deletion queue;
  - a source file deleted while a duplicate is being made fails that request (retrying works);
  - an editor can remove a required attribute, which drops that block;
  - huge deleted ranges or GC lengths are bounded only by the update size limit.
- **Not done (M8):**
  - pre-M8 pages that break the rules are backed up, not repaired;
  - the validator checks what each update adds, not content expressions on the merged result;
  - a page whose source became unreadable starts empty without saying why;
  - sub-pages are not copied;
  - built-in templates are not localised.
- **Known limitation (M6, until Phase 6):** changes the server hasn't confirmed live only in the tab's memory; closing or reloading the tab, or a crash, loses them.
- **Residual (M4):** writes applied between the backend's revocation COMMIT and the Redis event's delivery (milliseconds; bounded by the write lease when the channel is untrusted).

**CI, test coverage and tooling:**
- ~~**D12:**~~ — updated in M0: `actions/checkout@v7`, `actions/setup-java@v6`, `actions/setup-node@v7`, `actions/upload-artifact@v7` and `pnpm/action-setup@v5`, all on Node 24. `pnpm/action-setup` stays on v5: v6 also changes how pnpm itself is bootstrapped (via pnpm 11), which this change doesn't need.
- **D8:** e2e runs in Chromium only, with one worker; no Firefox or WebKit project.
- Responsive checks cover layout, not visual regression.
- The 30-day purges and the invitation sweeper are verified in backend tests; e2e ages rows instead of waiting.
- Performance figures are smoke tests on one machine, not benchmarks. Load testing is planned (Phase 5 for collaboration, Phase 10 for the whole system; see ARCHITECTURE §11).

**Deferred by plan (not defects):**
- multi-instance collab fan-out: Phase 5. Per-instance heartbeats for several *backend* instances: Phase 11;
- IndexedDB, service worker, outbox: Phase 6;
- revisions, comments, public share links, and a `GUEST` role revisited with share links (D3): Phase 7;
- full-text search: Phase 9;
- import and export: not scheduled.

**Open decisions:**
- Spring Boot 3.5 (past open-source support) vs 4.x (D7): recommended as a dedicated upgrade before Phase 11.
- Hosting budget (Phase 11).

## Phase 6 — Offline-first (in progress; M0–M4 merged)

The plan is `docs/PHASE_6_PLAN_DRAFT.md`, still a DRAFT. The owner approved decisions 6.1–6.12 as
provisional constraints on 2026-12-21, for M0–M2, M3 on 2026-12-23, M4 on 2026-12-29 and M5 on 2026-12-30. M6 and later are not
started. M0–M2 were merged in PR #13 (`4375f96`), with two collaboration-server fixes found by its
CI runs: a write in progress counts as unsaved, and a dead Redis connection is always replaced. PR
#14 (`7f07f08`) then fixed catch-up replies lost after repeated Redis disconnects. Phase 5 is
otherwise unchanged: its gate stays open, with Scenarios B, F and G blocked. Phase 6 Scenario C is blocked
too: its text is not in the repository.

### M0 — IndexedDB spike (merged, PR #13)
- `apps/web/src/lib/local/idb.ts` is the transaction layer. A write counts as done only on
  `complete`. Every failure is a typed `LocalStoreError`. A closed connection never recreates a
  database.
- Tested two ways:
  - 19 deterministic tests on `fake-indexeddb` 6.2.9 (pinned dev-only dependency, decision 6.7;
    M1 added a 20th);
  - a real-browser spike, `e2e/spike/idb-spike.spec.ts` (Edge 160): browser and tab crashes,
    a real quota, site data cleared, two tabs, sign-out deletion, timings. 12/12 passed.
- Findings and decisions: plan §10 M0. Our own store is confirmed (6.1). Edits are written with
  `strict` durability. Compaction is one transaction that deletes exactly the rows it read.

### M1 — local store and user isolation (merged, PR #13)
- `lib/local/user-store.ts`: one IndexedDB database per user (`syncspace-local:<userId>`,
  schema v1, ordered migrations), with stores `meta` (owner, state), `docs` and `updates`.
  - Every open checks the owner record.
  - A store is created only when allowed, re-checked inside the creating step.
  - Updates and their page record are written in one strict transaction.
  - Acknowledgements recompute `unsynced` against every stored local change.
  - Compaction is safe across tabs. Page deletion keeps unsynced changes unless told otherwise.
- `lib/local/local-data.ts`: this tab's access to the stores.
  - One store per tab, the signed-in user's; it is closed synchronously on user change, session
    end, or a sign-out here or in another tab.
  - Creation needs the session cookie.
  - A generation counter makes sure a late open is never handed out.
  - Sign-out deletes the store; unsynced changes are deleted only if the user confirmed.
  - An unfinished deletion is marked and finished later.
  - Retention per decision 6.5: other users' stores are deleted after 30 days unopened, or 90
    days when they hold unsynced changes (M3: never while they hold any).
- `auth-context.tsx` and `user-menu.tsx`: sign-out asks first when there are unsynced changes on
  this device, and deletes them only on "Sign out anyway". A sign-out without that confirmation
  (switching account from an invitation) keeps the unsynced changes. Backend, API and
  migrations are unchanged.
- Tests: 69 in `lib/local`:
  - `idb` 20;
  - `user-store` 22;
  - `local-data` 18: identity, account switching, sign-out, cross-tab deletion, blocked
    deletion, retention;
  - `auth-lifecycle` 9: the real AuthProvider and UserMenu.

  Breaking each of 8 safety rules in turn makes tests fail (checked). Web 354/354, typecheck,
  lint and format pass.

### M2 — the editor stores and recovers through the local store (merged, PR #13)
- `lib/local/doc-persistence.ts` links each open page to the user's store.
  - Updates are stored in order, in strict transactions. A change counts as stored only when its
    transaction completes.
  - A failed write is kept in memory, shown as "Storage failed", and retried.
  - Before connecting, the stored copy is applied. Unacknowledged changes go back to pending, so
    "Saved" waits for the server. The sync exchange sends only what the server lacks.
  - Acknowledgements are recorded.
  - On lost access the copy is deleted, or set aside if it holds unacknowledged changes; on
    `too-large` or `invalid-content` it is set aside. Nothing set aside is restored or re-sent.
- The indicator has two dimensions:
  - `data-status`, the server: values unchanged; labels "Syncing…" and "Sync failed";
  - `data-local`: saving / stored on this device / storage failed.

  "Saved" still means the server acknowledged every change. The leave-page prompt appears only
  for changes not stored on this device.
- Pre-review audit (after the M2 commit): three gaps against the plan were fixed and the full suites
  rerun. Details: plan §10 "Pre-review audit".
  - After the fixes: web 392/392; e2e 86/86 in Edge (16.2 min, none skipped, retried or
    flaky); collab integration 141/141 on a quiet machine.

### M5 — several tabs (on `phase-6-m0-m2`, not merged)
- Tabs with the same page open show each other's edits offline too. A connected tab sends what an offline
  one typed, and takes over what a crashed one left behind.
- Tabs share edits through the store on the device; the channel between them carries no content.
- A tab can't bring back a page's copy that was deleted, and cleanup spares pages open in another tab.
- Each tab's edits are sent to the server by themselves. What is refused is set aside whole and never sent
  again; other tabs' edits weren't in it, and are saved.
- Web client only: no backend, collab server, API, migration or dependency change.
- Results, limits and review: plan §10 M5. Web 597/597, 65 files, shared 124/124, backend 477/477,
  collab unit 419/419, collab integration 146/146, E2E 106/106; none skipped, failed or retried.
- Outstanding, unchanged and not part of this: `fix/d-m5-2-catchup-starvation` (`8151056`, local only)
  and the Phase 5 test fix `5eafde4` (local only).

### M4 — revoked access and refused edits (merged, PR #16; follow-up PR #17)
- When the server confirms that a page is gone for a user (access removed, workspace left, page
  deleted), its copy on the device is deleted. Network trouble or an ended session deletes nothing.
- Edits the server won't take (access lost, view only, too large, content rules) are set aside: only
  the user's own text, for that user only, never sent again, even if access returns.
- A recovery panel shows them apart from any page, to copy or delete. No age deletes them.
- Web client only: no backend, collab server, API, migration or dependency change.
- Results, limits and review: plan §10 M4. Web 485/485, 60 files, backend 477/477, 0 skipped, collab unit
  419/419, collab integration 145/146 then 146/146
  (a timing gap in a Phase 5 test, explained there), E2E 97/97.
- Outstanding, unchanged: the Phase 5 fix `fix/d-m5-2-catchup-starvation` (`8151056`, local only) is
  neither merged nor part of this.

### M3 — offline while the app is open, account isolation, session expiry (merged, PR #15)
- Offline, the open page stays editable and stored on this device under the banner "Offline: not
  verified". Sharing, invitations, uploads and other server actions are disabled and explained.
  They return once the server is reachable **and** has confirmed the session.
- One tab is one user's: tokens, answers, uploads, caches and collaboration sessions are bound to
  the user they began with. Another account signing in ends the previous user's tab.
- A session that ends offline locks the app and keeps unsynced edits for their user, in the tab's
  memory if the device could not store them. They sync after that user signs in again.
- Other users' stores with unsynced changes are never deleted by age (owner's decision; was 90
  days).
- Web client only: no backend, collab, API, migration or dependency change.
- Deferred to M7, not passed: starting or reloading the app offline.
- Results, closed gaps and limits: plan §10 M3. Web 428/428, backend
  477/477, collab unit 419/419 (one timing failure on the first run), collab integration 145/145,
  E2E 92/92.
  - The M2 run's one collab failure was a timing budget exceeded while browser tests shared the
    machine. Quiet runs took 31.2–31.4 s, against 31 s in Phase 4.
  - Backend and collab code were unchanged by M0–M2 themselves.
- Not built (later milestones): offline start, service worker, multi-tab sync, chunked catch-up,
  the panel for set-aside changes (M4).
- Tests: 34 new web tests (web 388/388) and 7 new browser tests. Breaking each of 9 safety rules
  in turn makes tests fail.
- Full suites at the end of M2 (details: plan §10 M2):
  - backend 480/480;
  - collab unit 408/408 (coverage gate passed: 100 % of statements, branches, functions and
    lines); load smoke passed (all 19 scenarios ran; the 12 that check convergence converged);
  - collab integration 140/141: one performance budget was exceeded while browser tests shared
    the machine; it passed when rerun alone;
  - e2e 86/86 in Edge, none skipped;
  - typecheck, lint, format and builds pass.

## Architecture decisions
See `docs/ARCHITECTURE.md` §9. Deviations from the original brief:
- y-indexeddb (not Dexie) for Yjs document state; Dexie for metadata/outbox. Amended in Phase 6
  (decisions 6.1 and 6.3, provisional): our own IndexedDB module, no y-indexeddb, no Dexie.
- SSE (not Spring WebSocket/STOMP) for notification push.
- Next.js `/api` rewrite proxy so refresh cookies are first-party.
- Revisions stored as full state + ProseMirror JSON; diffs computed on JSON, not Yjs snapshots.

Phase 1 implementation notes:
- Flyway V1 is a minimal baseline; each feature's tables arrive with its phase (V2 = auth).
- Postgres published on host port 5433 to avoid native installs on 5432.
- Candidate ADR: Spring Boot 3.5 → 4.x (3.5 is past OSS support).

## Open questions for the owner
1. Hosting budget for Phase 11.
2. Spring Boot 3.5 vs 4.x.
3. Phase 5 gate: the text of Scenarios B, F and G (original brief), or an amended gate.
4. Phase 5 decisions:
   - D-M5-1: bound validation time;
   - D-M5-2: catch-up replies only to introduced senders;
   - D-M5-3: multi-threaded revocation signing;
   - D-M5-4: confirm the §5.2 targets, and whether to build a multi-process harness;
   - the production fan-out default;
   - D4's production value;
   - the e2e CI job timeout;
   - the `postcss` advisories in Next.

## Next steps
- Phase 5: M0–M8 are merged (PRs #6, #7, #9, #10), and the post-merge regressions are fixed (PR #11). `main` CI run #26 (`c9585f3`) passed. The gate stays open: Scenarios B, F and G remain blocked (not defined in the repository), and the Phase 5 decisions above are the owner's. Phase 6: M0–M2 are merged (PR #13); M3 is merged (PR #15); M4 is implemented on `phase-6-m0-m2`, awaiting review; M5 is not started.
- The `phase-4-documents` branch is fully merged; it is kept until the owner decides to delete it.
