# Phase 5 — Distributed Collaboration & Reliability

> **DRAFT for owner review. Not approved.** Nothing in this document changes an approved
> decision, and no Phase 5 work starts until the owner approves the plan and the decision
> register (§9). Approved documentation stays authoritative: ARCHITECTURE.md (§4, §4a, §11
> "Phase 5 scope"), PHASE_4_PLAN.md (decisions A–F), PROGRESS.md.
>
> Prepared 2026-12-13 from `main` at `fe65bbb`.
>
> **Status, 2026-12-21 (supersedes the status notes below and in each milestone):** M0–M8 are
> built and merged to `main`: M0 (PR #6), M2a–M5 (PR #7, PR #9), M6–M8 (PR #10, `339abb6`). The
> two e2e regressions found by the first `main` CI run after PR #10 were fixed in PR #11
> (`c9585f3`); `main` CI run #26 on `c9585f3` passed, including the multi-instance e2e specs.
> **The gate (§8, M8) is not closed:** Scenarios B, F and G stay **[Blocked]**. Open, and the
> owner's: decision 1b, the §5.2 targets (decision 2, D-M5-4), the load-testing split (2b), the
> Redis password (6), the production fan-out default, D4's production value, D-M5-1 to D-M5-4
> (specification §19.5), the e2e CI job timeout and the `postcss` advisories (PROGRESS.md, "Open
> questions for the owner"). This document stays a DRAFT.
>
> **Status, 2026-12-15:**
> - **Owner decisions taken (2026-12-14):** M0, D12 in M0, Phase 5 scope, multi-instance
>   Playwright, the M6 watchdog fixed within Phase 5 after measuring, Scenarios B/F/G blocked,
>   load targets as experimental targets (not SLAs).
> - **M0** merged (PR #6, `eae9fbc`).
> - **M1** done: findings in `docs/PHASE_5_M1_FINDINGS_DRAFT.md`.
> - **Architecture decision [Approved 2026-12-14]:** a first-party Redis fan-out extension with
>   authenticated (signed) messages; `@hocuspocus/extension-redis` will **not** be added.
> - **The specification for M2** is `docs/PHASE_5_FANOUT_SPEC_DRAFT.md` (DRAFT, revision 2). Where
>   it and §3 below differ, the specification supersedes §3.
> - **Owner review of the specification (2026-12-15):**
>   - approved D1, D3, D5, D6, D7, D9 (Redis TLS and a private network required for production);
>   - approved with conditions D2 (bounded re-validation) and D4 (2 s provisional, measured in M5);
>   - **changed D8:** the revocation channel is authenticated **in Phase 5** (new milestone
>     **M2r**, backend + collab) and is a precondition for multi-instance production readiness.
> - **Open:** D8a–D8d and D10 (specification §11.2).
> - **2026-12-15:** the revised M2 plan, D8a–D8d (with conditions) and D10 were approved.
>   **M2a and M2b are implemented** on `phase-5-m2ab-fanout-core`, awaiting review
>   (specification §13). M2r, M2c and M2d wait for that review. *(Since reviewed and merged:
>   PR #7 and PR #9; see the 2026-12-21 status above.)*

Labels used throughout:
- **[Approved]**: already decided in the repository; the source is cited.
- **[Proposed]**: recommended here, awaiting the owner's approval.
- **[Blocked]**: needs information the repository does not have.

---

## 1. Starting point: what Phase 4 already built

Phase 5 is **not** "build collaboration". Decision A (PHASE_4_PLAN §2, approved 2026-12-11) moved
the collaboration foundation into Phase 4. Already built, tested and merged (PR #5):

| Capability | Where | Tests that exist |
|---|---|---|
| Yjs rooms on Hocuspocus 4.10.0, **one instance** | `apps/collab/src/server.ts`, `app.ts` | collab integration `collaboration`, `auth` |
| Persistence: update log + snapshot, compaction under advisory locks, `persisted` acknowledgement only after COMMIT, retry with backoff, acknowledgement on connect | `persistence/extension.ts`, `store.ts` | `persistence` (10), `consistency` (4), injected DB failures |
| Authorization: JWT/JWKS, backend authorize channel, read-only VIEW/COMMENT, token refresh | `extensions/access-control.ts`, `auth/*` | `auth`, `revocation` |
| Revocation over Redis pub/sub, heartbeat-based write lease, fail-closed and fail-open re-checks | `revocation-subscriber.ts`, `access-control.ts` | `revocation`, `redis-outage` (half-open Redis via `RedisProxy`) |
| Presence and cursors, server-stamped, per-connection ownership of client ids | `extensions/presence.ts` | `presence` |
| Server-side content validation of every update, check-and-apply in one step | `content/validate-update.ts` | `content` (unit, 59) + integration |
| Convergence already tested | — | 8 editors × 5 seeds (M8); duplicate delivery, merges after compaction and after a restart (M9 `consistency`); 20 writers smoke (M9 `performance`); two real browsers (`editor.spec.ts`) |
| Client: acknowledgement-based save status, reconnect with jittered backoff 1–30 s, re-authentication on the same socket | `apps/web/src/lib/collab/session.ts` | `session.test.ts` (18), e2e `editor`, `revocation` |

**Genuinely new in Phase 5** (ARCHITECTURE §11 "Phase 5 scope", approved sequencing):
1. several collab instances serving the same document (fan-out over Redis);
2. convergence and chaos testing **across instances** with injected faults;
3. load and scalability testing of collaboration, with measured numbers;
4. Scenarios B, F and G in two real browser sessions (**[Blocked]**, §6).

---

## 2. What the current code does that matters for several instances

Findings from reading the code (not assumptions):

1. **Persistence queues every non-load update it sees** (`document.on('update')` in
   `persistence/extension.ts`), whatever its origin. Hocuspocus 4.10 skips its store hooks for
   transactions whose origin is `{source: "redis"}` (`shouldSkipStoreHooks`). An instance that only
   *receives* updates from peers would therefore queue them and never flush them until a local edit
   or unload. That would show up as memory growth, a misleading size count and an "unloaded with
   unsaved updates" error.
2. **Acknowledgements are per instance.** `durable` is what *this* instance committed. A
   `persisted` broadcast goes through Hocuspocus's `broadcastStateless`; with a fan-out extension
   it can also reach other instances' clients. That is harmless, because every client tests
   `snapshotContainsUpdate` against its own updates.
3. **Validation and authorization run only on connection messages** (`beforeHandleMessage`). An
   update applied from Redis does not pass through them. A peer instance is trusted to have checked
   it; **Redis becomes a write path into every document.** Today Redis carries only revocation
   events, whose forgery can at worst cause re-checks.
4. **Presence ownership is per instance** (`Presence.owners`). A client id owned by a connection on
   instance A is unknown to instance B. A connection on B could replace or remove A's caret for
   that client id. It still could not impersonate: the state is stamped with the verified user id.
5. **Revocation already works per instance.** Every instance subscribes to `collab:revocations` and
   re-checks its own sessions. Heartbeat and lease logic is per instance. No backend change is
   needed for several **collab** instances. (Several **backend** instances need per-instance
   heartbeats: ARCHITECTURE §4a, Phase 11, unchanged.)
6. **Advisory locks already make the storage multi-writer safe.** Appends take a shared lock,
   compaction an exclusive one, and the first content is written once under the exclusive lock.
7. **The client connects to one URL**, fixed at build time (`collabUrl()` →
   `NEXT_PUBLIC_COLLAB_URL` or `<host>:1234`). Several instances need a load balancer in
   deployment. For tests, the browser's socket can be pinned with Playwright's `routeWebSocket`.
   `editor.spec.ts` already spawns its own collab server and routes to it.

---

## 3. A. Multi-instance collaboration: design

### 3.1 Evaluation of `@hocuspocus/extension-redis`

Source read at tag `v4.10.0` (registry metadata via `npm view`; nothing installed):

| Question | Finding | Consequence |
|---|---|---|
| Version fit | 4.10.0, depends on `@hocuspocus/server ^4.10.0`, `ioredis ~5.6.1` (ours: 5.11.1 installed), peer `yjs ^13.6.8`, `y-protocols ^1.0.6` | ~~Compatible~~ **Corrected in M1:** `~5.6.1` means <5.7, so a second ioredis would have been installed |
| New transitive packages | `@sesamecare-oss/redlock`, `kleur`, `@hocuspocus/common` | Redlock is pulled in even if unused |
| What travels | SyncStep1 on each local change (coalesced per tick); peers reply SyncStep2 on a per-instance reply channel; awareness changes; awareness queries; stateless broadcasts | State-based sync: duplicates and reordering are harmless by construction |
| Applying remote messages | `MessageReceiver.apply(document, undefined, reply)` with origin `{source: "redis"}`; **no connection hooks** | Our validator and access control do not see remote content (§2.3) |
| Own messages | Dropped by an instance identifier prefix (default `host-<uuid>`) | Fine |
| Authentication | **None**: anything that can publish on Redis can inject | Threat-model change (§3.3) |
| Catch-up on load | `afterLoadDocument` awaits the first peer reply, at most `awaitInitialSyncTimeout` (1000 ms) | Peer memory not yet stored is fetched on load |
| Storing | Redlock in `onStoreDocument` (TTL 1000 ms, no retry); a losing instance throws `SkipFurtherHooksError`; `lockTimeout: 0` disables it | Redlock **conflicts with our persistence queue**: a skipped store leaves `pending` unflushed and unacknowledged. Must run with `lockTimeout: 0` |
| Redis outage | Publish errors logged (`console.error`), editing continues locally; after reconnect, re-subscribes and re-sends SyncStep1 and awareness with backoff; pub/sub keeps no backlog | Divergence while down, convergence after (needs tests) |
| Error containment | The incoming-message listener has no try/catch around `apply` | A malformed message could become an unhandled rejection (process crash). Must be tested |
| Unload | Waits `disconnectDelay` (1000 ms) unless no other subscriber | Fine |
| Logging | `console.error`, not pino | Inconsistent with our structured logs |

### 3.2 Options

- **Option 1 — `@hocuspocus/extension-redis` 4.10.0**, configured with `lockTimeout: 0`, our
  ioredis client via `createClient`, prefix `syncspace:collab`, and an instance id in logs.
  - For: upstream-maintained, version-locked with our server, already handles resync, awareness
    queries and initial sync.
  - Against: no message authentication; Redlock carried as a dependency; `console.error` logging;
    the unguarded listener; behaviour tied to upstream internals (origin semantics).
- **Option 2 — a small first-party fan-out extension** (est. 250–400 lines) on the existing
  `ioredis`, with no new dependency.
  - Same state-based protocol: SyncStep1/2 on load and after a reconnect, updates and awareness
    relayed with an instance id, stateless relay.
  - Plus an HMAC over each message with a shared secret, pino logs and metrics, and errors contained
    per message.
  - For: authenticated bus, full control of origins and persistence interplay, no new packages.
  - Against: more code to own and test; must track Hocuspocus internals for applying remote
    messages.

**Outcome (M1, approved 2026-12-14): Option 2**, the first-party signed extension. The upstream
extension accepted forged content and presence, crashed the process on a malformed message and
during a Redis outage, and didn't store remote changes without a shim (findings document). The
text below is the pre-spike reasoning, kept for the record.

**Recommendation [Proposed, superseded]:** decide by a time-boxed spike (M1). Both options are measured
against the same acceptance tests: the cross-instance convergence, outage and crash tests of §4,
and an injected malformed message.
- Prefer **Option 1** if it passes them with `lockTimeout: 0`, and the owner accepts §3.3 (Redis
  as trusted infrastructure, protected by AUTH/ACL and network isolation).
- Choose **Option 2** if message authentication is required, or if Option 1 fails error
  containment.

The dependency is added only after this decision (decision register #1).

### 3.3 Trust boundary [Superseded by the specification §4–§5]

The owner chose signed messages, (b). The specification also proposes re-validating remote
updates, with deferral for `unknown-parent` (its decision D2), which reverses the "(c) not
recommended" below.


With fan-out, **anyone who can publish on Redis can write into any document**, past validation
and authorization. Three ways to handle it:
- (a) treat Redis as trusted infrastructure: AUTH/ACL, TLS and a private network are required in
  deployment (Phase 11), and the local and CI Redis gets a password;
- (b) also sign messages (HMAC, Option 2 only);
- (c) also re-validate remote updates.

(c) is not recommended. The validator resolves references against local state and can refuse
legitimate out-of-order content (`unknown-parent`).

Recommendation: (a) at minimum; (b) if the owner wants defence in depth.

### 3.4 Persistence with several instances [Proposed]

- **Every instance persists everything it holds**, local and remote ("every instance is a
  writer"). Persistence schedules its own flush for remote updates, because Hocuspocus skips store
  hooks for them (§2.1).
  - Rationale: if instance A dies after relaying an update but before storing it, B still stores
    it. The client that made it gets an acknowledgement from B, or resends to whichever instance it
    reconnects to.
  - Cost: up to N× rows written for the same change. Yjs merges are idempotent, and compaction
    folds the duplicates.
- **Rejected for now: only the receiving instance persists** (ARCHITECTURE §4's target note).
  It saves writes, but an update relayed and not yet stored by a crashed origin would be held by
  peers that never store it. A client resending it to such a peer changes nothing and is never
  acknowledged: stuck "unsaved", and lost when the peer unloads. A takeover timer could fix this
  later as an optimisation, once load tests show write amplification matters. **Note:** this
  departs from the §4 target-design note; it is a design-detail change for approval, not a phase
  change (decision register #1b).
- **Acknowledgements stay per instance.** A client may receive acknowledgements from several
  instances; each is correct for what that instance committed. The acknowledgement on connect
  keeps using the instance's own `durable`.
- **The size limit** counts remote updates too (already true: the update listener counts all).
- **Compaction**: per-instance counters can trigger it more often; the exclusive advisory lock
  serialises it. Tested, not changed.

### 3.5 Distribution of updates, awareness and stateless messages

- **Updates:** state-based (SyncStep1/2) in both options, so duplicates, delays and reordering
  converge by construction. An instance relays only what it applied after validation.
- **Awareness:** relayed with origin `redis`. Presence ownership is made cross-instance: instance B
  refuses a client id whose current awareness state, from any instance, carries another
  `user.id` [Proposed].
- **Stateless messages:** `persisted` and `access` are per-connection or per-instance.
  - `access` is sent per connection with `connection.sendStateless` (`access-control.ts`), not
    broadcast, so it is never relayed.
  - Relaying `persisted` is harmless and allowed.

### 3.6 Reconnection, duplicates and out-of-order delivery

- **Clients:** unchanged protocol. A client reconnects to any instance; SyncStep1/2 sends the
  server whatever it lacks; the acknowledgement on connect clears what is already stored.
- **Instance joins a document:** load from Postgres, then catch up from peers' memory (bounded wait).
- **Duplicates and reordering:** Yjs integrates each struct once and holds structs whose
  dependencies are missing.
- **`unknown-parent`** (an open M8 low item): it becomes more reachable if a client moves to an
  instance that has not caught up. Mitigation:
  - the catch-up on load completes before the instance answers the connection's sync [Proposed];
  - the cross-instance tests measure whether refusals still happen.

### 3.7 Authorization and revocation across instances

- No protocol change: every instance subscribes to `collab:revocations` and enforces the write
  lease for its own connections.
- An update accepted on A before a revocation event reaches A propagates to B. That is the same
  residual window as today (milliseconds; bounded by the lease when the channel is untrusted),
  now measured across instances.
- New tests (§4): a user revoked while connected to A and B at once loses both; a write sent to B
  after revocation is refused even if A hasn't processed the event yet.

### 3.8 Redis outages and partial failures

| Failure | Behaviour (target) |
|---|---|
| **Redis down** | Fan-out stops. Each instance keeps serving and persisting its own clients, so nothing is lost. The revocation write lease applies (existing). Users on different instances stop seeing each other's edits. [Proposed] tell the clients with a stateless `{type:"fanout", ok:false}`, and the web shows "Live updates from others are delayed" (small frontend change, M4) |
| **Redis back** | Re-subscribe and resync (SyncStep1/2 per open document, awareness query); convergence measured (§5) |
| **One instance crashes** | Its clients reconnect (jittered backoff) to another instance and resend unacknowledged updates; nothing acknowledged is lost (approved principle: "an acknowledged update is never lost", ARCHITECTURE §4a). Its awareness entries expire on the others (30 s awareness timeout) or are removed sooner [Proposed: on the instance's subscription loss] |
| **One instance loses Redis only** (half-open) | Detected through heartbeat gaps (existing for revocation); fan-out resync on recovery. Existing `RedisProxy` reused for tests |
| **Postgres down** | Unchanged per instance: no acknowledgement, retries with backoff, clients keep changes |

---

## 4. B. Reliability and chaos testing

Reuse first. The harness `startCollab()` already starts instances on random ports against the
fake backend; `RedisProxy` injects Redis faults; `TestClient` is a headless Yjs client; the
`consistency` and `persistence` suites hold the single-instance invariants.

**Extend, don't duplicate:**
- run the existing `consistency` scenarios (duplicate delivery, offline merge after compaction and
  after a restart, refused after access ends) with **two instances** through a parameterised
  helper, not new copies;
- keep single-instance suites unchanged.

| Area | New test | Level |
|---|---|---|
| Concurrent editing across instances | 2–3 instances, N clients spread over them, random edits (seeded, as in M8), random delivery delays; all converge; stored state equals the converged state; every acknowledged update is in the database | collab integration |
| Duplicate and delayed updates | Proxy between an instance and Redis that duplicates, delays and reorders fan-out messages; convergence and no extra stored content | collab integration (new `FanoutProxy`, test-only) |
| Instance restart during editing | Kill instance A (no graceful stop) mid-burst; its clients reconnect to B; no acknowledged update lost; unacknowledged ones resent and stored | collab integration + e2e |
| Redis outage and recovery | Redis down 5–30 s during edits on two instances; each persists its own; after recovery all converge within the target; revocation lease behaviour unchanged | collab integration (`RedisProxy`) |
| Network interruption | Client socket cut and restored on another instance; half-open sockets (existing watchdog) | collab integration + e2e (`routeWebSocket`) |
| Revocation while connected | User on A and B; revoke (role, visibility, member removal, session); both closed or read-only within the target; writes after the event never stored | collab integration (fake backend events) + e2e |
| Persistence and compaction after failures | Compaction triggered by two instances at once; DB failure on one instance while the other stores; crash mid-compaction (existing rollback) across instances; restart loads everything | collab integration |
| Security | Malformed or forged Redis message: no crash, no content applied (Option 2: bad signature refused); cross-instance presence takeover refused | collab integration |
| Mutation checks | For each new safeguard (flush of remote updates, presence ownership, signature check, catch-up before sync), mutate it and show a test fails | as in M8/M9 |

---

## 5. C. Load and scalability

### 5.1 What is already approved [Approved]
- Limits: 1 MiB per update, 5 MiB per document; compaction after 500 rows or 1 MiB
  (`apps/collab/src/config.ts`, ARCHITECTURE §4a).
- "A 5 MB document loads in under 2 s locally" (PHASE_4_PLAN M9; measured at 4.5 MB: 158–231 ms).
- "An acknowledged update is never lost; 'Saved' only after COMMIT" (ARCHITECTURE §4a).
- Client reconnect backoff with jitter, 1 s to 30 s (ARCHITECTURE §5; `session.ts`).
- Phase 0 gate: convergence tests and Scenarios B, F, G in two real browsers.
- **Load testing is split:** collaboration in Phase 5, whole system (k6) in Phase 10
  (ARCHITECTURE §11; to be confirmed with this plan).
- **No numeric load targets exist anywhere in the repository.**

### 5.2 Proposed targets [Proposed — all of them]

Local reference machine (the developer laptop that ran the Phase 4 measurements), Docker
Postgres and Redis, instances as local Node processes. The numbers are starting points to
confirm or adjust after the M5 baseline.

| Metric | Target | Measured how |
|---|---|---|
| Concurrent users per document | 50 editors + 150 readers on one document, across 2 instances | Load generator (below) |
| Simultaneously active documents | 1,000 open documents per instance, 2,000 connections per instance | Load generator; Hocuspocus `getDocumentsCount` and `getConnectionsCount` via `/metrics` |
| Instances | 2 in CI and integration tests, 3 in load tests | Harness |
| Update propagation latency (edit → visible on another client) | same instance p95 < 100 ms; across instances p95 < 250 ms, p99 < 500 ms at target load | Timestamps embedded in test edits, measured at receiving clients |
| Acknowledgement latency (edit → `persisted`) | p95 < 2.5 s (the debounce caps at 2 s) | Load generator |
| Reconnection after an instance dies | 95 % of its clients reconnected and synced within 10 s, 100 % within 35 s (backoff max 30 s); zero acknowledged updates lost | Kill test with timestamps |
| Recovery after Redis returns | All instances converged within 5 s | Outage test |
| CPU | < 70 % of one core per instance at target load | `process.cpuUsage()` sampled, exported on `/metrics` |
| Memory | RSS < 512 MB per instance at 1,000 documents | `process.memoryUsage()` |
| Redis | CPU < 50 %; pub/sub messages per second and bytes recorded | `INFO stats`, `INFO cpu` |
| Postgres | Write amplification from "every instance is a writer" recorded (rows per change ≤ instances) | `pg_stat_user_tables`, row counts |

### 5.3 Tooling [Proposed]
- **A Node load generator built from the existing `TestClient`** (`apps/collab/test/support/client.ts`):
  real Yjs/Hocuspocus protocol, no new dependency. Run as a separate script
  (`apps/collab/load/`), not in CI by default; a reduced "smoke" profile runs in CI.
- **Metrics:** extend `/metrics` with propagation and fan-out counters, CPU and memory, with ids
  and counts only, as today.
- **k6 stays in Phase 10** for HTTP and whole-system benchmarks. Its WebSocket module would need
  the Yjs protocol re-implemented, and ARCHITECTURE §0 notes it may not install in this
  environment.
- Results are recorded in PROGRESS.md as measurements, with machine details.

---

## 6. D. Browser end-to-end with several instances

**How:**
- Playwright starts collab instance #1 (port 1234, as today).
- A test fixture spawns instance #2 on port 1235, as `editor.spec.ts` already does for its
  restart test.
- Each browser context is pinned with `page.routeWebSocket(/ws:\/\/localhost:1234/, …)`. The
  route either calls `connectToServer()` (instance #1), or bridges the socket to a Node
  `WebSocket` opened to `ws://localhost:1235` (instance #2), using Node 22's built-in `WebSocket`
  with no new dependency.
- No application change and no load balancer are needed for deterministic tests. [Optional,
  later] a real load-balancer container to exercise sticky and non-sticky routing as in
  deployment (decision register #6).

**New e2e specs [Proposed]:**
- two people, one per instance: edits, presence and carets both ways, save status;
- an instance killed mid-session: its user is reconnected to the other and loses nothing;
- revocation while each person is on a different instance;
- a Redis outage, with the "delayed" notice if approved (M4).

**Scenarios [Blocked]:**
- **B, F and G** are the Phase 0 gate but are defined nowhere in the repository. Their
  requirements must be recovered from the original project brief. Until then they are listed as
  blocked and nothing is invented for them. The Phase 5 gate cannot close without them, or
  without an owner decision to amend the gate.
- **Scenario A** is specified in part: steps 1–4 (register → verify → sign in → session survives a
  reload) in PROGRESS.md (Phase 2) and `e2e/tests/scenario-a.spec.ts`. Phase 3 recorded
  "Scenario A complete" as its gate (ARCHITECTURE §11), but the steps after 4 are not written in
  the repository. Extending Scenario A is therefore **also blocked** on the brief.
  - Its existing steps can be reused as the sign-in prelude of multi-instance tests, and could be
    re-run against two instances unchanged.

---

## 7. E. Outstanding issues: before, during, or deferred

| Item (PROGRESS.md "Follow-ups") | Recommendation | Why |
|---|---|---|
| **Workspace avatar storage swap (Phase 3)** | **Fix before Phase 5, as its own small change and PR** (M0) [Proposed] | `WorkspaceAvatarService.confirm` makes the *upload key itself* the avatar (`w.changeAvatar(upload.key(), …)`). The presigned PUT stays valid for its lifetime, so a validated image can be replaced afterwards with unvalidated bytes served to every member. M7 fixed exactly this for attachments: copy the validated bytes to a server-only key and queue the upload key for deletion (`AttachmentService.confirm` step 3). Small, backend-only, no migration (`storage_deletions` exists since V10). Unrelated to distributed collaboration; absorbing it would hide a security fix in a large change |
| **M6 medium: slow authorization vs the 15 s handshake watchdog** | **Within Phase 5, in M6 (reconnect storms)** [Proposed] | `CONNECT_TIMEOUT_MS = 15 s` covers authentication, document load and sync. Several instances make it likelier: an instance death sends all its clients to others at once, so cold loads, peer catch-up (up to 1 s) and backend authorize bursts add up. Then the watchdog drops and retries every ~16 s, amplifying the herd. Fix after measuring: server-side progress (the provider only knows "connected") or a handshake deadline that extends while the server is answering, plus jitter on the retry. Not a security issue, so not a prerequisite |
| M8 low: `unknown-parent` refusal | **Within Phase 5** (M2/M3) | Becomes reachable when clients move between instances (§3.6) |
| M6 low: content stays in memory after revocation until unmount | Deferred | Unchanged by Phase 5 |
| M7 lows (EXIF, PDF internals, dev MinIO CORS, UUIDv7 times, image node pointing at a PDF) | Deferred (Phase 10 hardening) | Unrelated to Phase 5 |
| M8 lows and not-done items (copy grace period, deleted source during duplicate, required attribute removal, huge delete ranges, no repair of pre-M8 pages, merged-content rules, sub-page copies, template localisation) | Deferred | Unrelated to Phase 5, except that load tests will record the cost of huge delete ranges |
| M4 residual revocation window | **Measured in Phase 5** across instances | §3.7 |
| D12 CI action deprecations | **Before or with M0** [Proposed] | Small; CI will run Phase 5's longer suites; needs a CI run, which M0's PR provides |
| D8 Chromium-only e2e | Deferred to Phase 10/12 | Browser coverage is not what Phase 5 tests |
| Unconfirmed changes lost when a tab closes (M6) | Deferred: Phase 6 (offline) | Approved sequencing |
| Several **backend** instances (per-instance heartbeats) | Deferred: Phase 11 | Approved sequencing (ARCHITECTURE §11) |
| Spring Boot 3.5 vs 4.x (D7) | Deferred: before Phase 11 (approved recommendation) | — |

---

## 8. F. Milestones

Each milestone is small, reviewed and committed separately, with its own tests green before the
next starts (as in Phase 4). M0 is a prerequisite outside Phase 5 proper.

### M0 — Security prerequisite: workspace avatar storage swap (separate PR, before Phase 5)
- **Objective:** an avatar is always the bytes that were validated.
- **Backend:** in `WorkspaceAvatarService.confirm`, after validation put the validated bytes under
  a new server-chosen key (`AvatarKeys`), queue it in `storage_deletions` before writing (as
  attachments do), set it as the avatar, and queue the upload key for deletion. Nothing else
  changes.
- **Collab, frontend:** none. **DB:** none (V10 table reused; no migration).
- **Tests:**
  - integration: an object replaced after confirm (PUT to the old URL) never becomes or changes
    the avatar; the upload key is deleted; existing avatar tests stay green;
  - mutation: revert to `upload.key()` and a test fails.
- **Optionally (D12):** bump the deprecated GitHub Actions in the same PR, verified by its CI run.
- **Acceptance:** tests green locally and in CI; PROGRESS follow-up closed by this change.
- **Risks:** none known; same pattern as M7.

### M1 — Fan-out spike and decision (no production code merged) — **done**

Option B approved 2026-12-14; see `docs/PHASE_5_M1_FINDINGS_DRAFT.md`.

- **Objective:** choose Option 1 or 2 (§3.2) with evidence.
- **Work:** on a throwaway branch, wire each option into two harness instances. Run three probes:
  cross-instance convergence, a Redis outage, and an injected malformed or forged message. Check
  origin semantics against Persistence and AccessControl.
- **Deliverable:** a short report and the decision register #1 answered. Only then is the
  dependency (if Option 1) added in M2.
- **Risks:** upstream behaviour differs from its source reading; the spike settles it.

### M2 — Two instances, one document (fan-out on, persistence correct)

> **Superseded in detail by the specification §8.4**, which splits M2 into four reviewable steps:
> - **M2a:** Hocuspocus contract tests and the `~4.10.0` pin;
> - **M2b:** protocol core (keys, envelope, replay, config);
> - **M2c:** content fan-out, re-validation, remote-store delay, initial catch-up;
> - **M2d:** reconnect delta, anti-entropy, heartbeat, key mismatch and rotation.
>
> `COLLAB_INSTANCE_ID` is replaced by a random per-process id plus `COLLAB_INSTANCE_NAME`.
>
> **Revision 2 adds M2r:** the authenticated revocation channel (specification §12). It changes
> the backend (`RevocationPublisher`, signing-key configuration), so "Backend: none" below no
> longer holds. Proposed order: M2a → M2b → M2r → M2c → M2d (specification §8.4.1).
>
> The original outline follows.

- **Objective:** two collab instances serve one document correctly.
- **Collab:**
  - fan-out (chosen option), configured from env (`COLLAB_INSTANCE_ID`, `COLLAB_FANOUT=on|off`,
    default off until M7);
  - Persistence flushes remote updates itself and counts them (§3.4);
  - catch-up from peers before answering the first sync (§3.6);
  - stateless `access` stays per connection;
  - structured logs and metrics for fan-out.
- **Backend, frontend, DB:** none.
- **Infra:** none (one Redis, already present).
- **Tests:**
  - harness supports N instances;
  - cross-instance convergence (seeded);
  - every acknowledged update stored;
  - an instance with readers only still stores remote updates;
  - existing `consistency` scenarios parameterised for two instances;
  - mutation checks on the remote flush and the catch-up.
- **Acceptance:** all collab suites green with fan-out off (unchanged) and on; no new
  `unknown-parent` refusals in cross-instance runs.
- **Risks:** write amplification; Hocuspocus internals (pinned 4.10.0).

### M3 — Presence and authorization across instances

> **Implemented 2026-12-16; merged (PR #9)**: specification §17.
> The outline below is the original plan.

- **Objective:** presence and revocation behave as on one instance.
- **Collab:**
  - cross-instance presence ownership (§3.5);
  - awareness of a dead instance's clients removed on loss or timeout;
  - revocation tests across instances (§3.7).
- **Backend:** none expected (if a change appears necessary, stop and report).
- **Frontend:** none.
- **Tests:** presence takeover from another instance refused; a revoked user on two instances is
  cut off on both; a write after the event, through the slower instance, is never stored;
  the residual window measured.
- **Acceptance:** green; the measured residual window recorded.
- **Risks:** an awareness flood across instances (limits per connection already exist).

### M4 — Failure handling: Redis outage, instance crash, trust boundary

> **Implemented 2026-12-16; merged (PR #9)**: specification §18
> (guarantees G1–G5, reconciliation with the database, faster watchdog, `catching-up` health).
> Message signing, error containment and the reconnect resync were built in M2b–M2d. The
> frontend notice and Redis credentials stay as proposed, not built. The outline below is the
> original plan.

- **Objective:** defined, tested behaviour for §3.8 and the §3.3 decision.
- **Collab:**
  - resync after a Redis reconnect;
  - optional `fanout` stateless status;
  - message signing if Option 2 and (b) are approved;
  - error containment for bad messages.
- **Frontend [if approved]:** the "Live updates from others are delayed" notice from the `fanout`
  status (save status unchanged).
- **Infra [if approved]:** Redis password in `infra/docker-compose.yml`, `.env.example`, CI and the
  harness; `REDIS_URL` with credentials (decision register #6).
- **Tests:**
  - Redis down 5–30 s with two instances (`RedisProxy`), convergence after;
  - an instance killed mid-burst;
  - a forged or malformed fan-out message;
  - a half-open Redis on one instance;
  - mutation checks.
- **Acceptance:** no acknowledged update lost in any run; convergence within the target.
- **Risks:** upstream resync gaps (Option 1); flaky timing; use seeded, bounded waits.

### M5 — Load harness and baseline

> **Implemented 2026-12-17; merged (PR #9)**: specification §19
> (harness, `/metrics` additions, the local baseline, the M2 findings investigated, decisions
> D-M5-1 to D-M5-4). Measurement only; no behaviour changed. §5.2 targets: met locally except
> the 200-client document (harness-bound, not measurable with one load process) and reconnect
> with client backoff (not modelled). The targets await owner confirmation. The outline below
> is the original plan.
- **Objective:** measure before tuning.
- **Collab:** `/metrics` additions (propagation and fan-out counters, CPU and memory); the load
  generator from `TestClient` (`apps/collab/load/`, not shipped).
- **Tests:** a CI smoke profile (small numbers, generous limits, as M9 did); the full profile run
  locally, with results in PROGRESS.md.
- **Acceptance:** every metric in §5.2 measured; targets confirmed or revised by the owner.
- **Risks:** laptop variance; record machine details and repeat runs.

### M6 — Reconnect storms and the handshake watchdog

> **Implemented 2026-12-17; merged (PR #10)**: specification §20. Web:
> jittered reconnects and same-socket retries of `unavailable`, the deadline restarting on
> authentication; collab: jittered Redis reconnect and resubscribe, `ready` once both connections
> are up, held-over catch-up replies, catch-up after a clock recovery. The PROGRESS medium item is
> closed. Measured on one laptop: the 10 s / 95 % reconnect target met with the client policy on a
> quiet machine, missed when the machine was busy (survivors CPU-bound); 35 s / 100 % and zero
> loss met in every run; Redis-recovery convergence within 5 s not demonstrated on this machine
> (main neither). No cold-load limit added (not indicated by the measurements). The outline below
> is the original plan.
- **Objective:** an instance dying doesn't cause a retry storm; resolves the M6 medium item.
- **Web:** the handshake deadline extends while the server is making progress, or the server
  sends progress; jittered first retry. Tests extend `session.test.ts`.
- **Collab:** a progress or "still loading" signal if needed; per-instance concurrency limit on
  cold loads [Proposed after measurement].
- **Tests:**
  - kill test at target load: reconnect within the §5.2 targets, no thundering herd (authorize
    calls per second bounded);
  - unit tests for the watchdog;
  - the existing half-open handshake test stays green.
- **Acceptance:** reconnect targets met; the PROGRESS medium item closed by this milestone.
- **Risks:** changing a client behaviour M6 hardened; keep every existing test.

### M7 — Browser e2e across instances

> **Implemented 2026-12-18; merged (PR #10)**: specification §21. A
> fixture (`e2e/support/instances.ts`) starts fan-out instances from `apps/collab/dist` behind a
> Redis proxy of its own, and bridges each page's socket to its instance with `routeWebSocket`
> (as §6 proposed; failover, hold and move added). Seven specs in
> `e2e/tests/multi-instance.spec.ts` cover the four §6 proposals plus a dropped connection moving
> instance, page switching, and access, impersonation and forged fan-out messages. Locally green
> (full suite and three repeats of the spec). **Green in CI** since PR #11 fixed the revocation
> check that failed `main` CI run #24 (run #26). CI needs no
> workflow change, since the fixture starts the second instance itself, unlike the outline's
> "e2e job starts the second instance". The job's 30-minute timeout is a risk, recorded in §21.4
> (run #26: about 19.5 minutes).
> The outline below is the original plan.
- **Objective:** real browsers on different instances.
- **E2E:** the second-instance fixture and the `routeWebSocket` bridge (§6); new specs (§6); the
  existing suite stays single-instance and green.
- **CI:** e2e job starts the second instance; fan-out on in that job.
- **Acceptance:** new specs green locally and in CI; total suite time recorded.
- **Risks:** suite duration (currently ~15 min); flakiness from timing, so assertions poll with
  bounded timeouts.

### M8 — Phase QA and gate

> **Run 2026-12-18; merged (PR #10)**: specification §22. Full regression
> green: backend 477/477; collab unit 408/408, integration 141/141, coverage 100 %; web
> 282/282; shared 124/124; e2e 79/79; load smoke clean. One test-timing fault was found and fixed
> (§22.2). ARCHITECTURE §4d, README, DATABASE and PROGRESS updated. **The gate does not close:**
> Scenarios B, F and G stay blocked. The production fan-out default and decisions D-M5-1 to
> D-M5-4 are the owner's. No production readiness is claimed (§22.5).
- **Objective:** close Phase 5.
- **Work:**
  - full regression (as M9 of Phase 4);
  - mutation checks;
  - docs: ARCHITECTURE §4/§4a as built, README (instances, env), PROGRESS, DATABASE (no schema
    change expected);
  - fan-out default decided for production (Phase 11 decides instance counts).
- **Gate (from ARCHITECTURE §11):** CRDT convergence tests (concurrent insert/delete, duplicates,
  restart) green across instances, plus **Scenarios B, F, G in two real browser sessions —
  [Blocked]** unless the brief is recovered or the owner amends the gate.

**Database:** no schema change is expected in any milestone. If one becomes necessary, work stops
and the reason is reported before a migration is written (Phase 4 practice).

**Dependencies:** at most one new package (`@hocuspocus/extension-redis`, if Option 1 is chosen,
plus its transitive `@sesamecare-oss/redlock` and `kleur`). No backend libraries. *(As built:
Option B was chosen and no runtime dependency was added in Phase 5; specification §22.3.)*

---

## 9. Decision register (owner approval)

| # | Decision | Status | Recommendation |
|---|---|---|---|
| 1 | Redis fan-out implementation and dependency | **[Approved 2026-12-14]** | First-party signed fan-out extension (Option B). `@hocuspocus/extension-redis` is not added. Detailed protocol, security and M2 plan: `docs/PHASE_5_FANOUT_SPEC_DRAFT.md`, decisions D1–D9 there, **[Proposed]** |
| 1b | Persistence with several instances | **[Proposed]**, departs from ARCHITECTURE §4's target note ("only the receiving instance persists") | Every instance persists what it holds, with a 2 s store delay for peers' changes (specification §6, D4); revisit after the M5 measurements |
| 1c | Redis trust boundary | **[Approved: signed messages, (b)]**; D1 and D9 **[Approved 2026-12-15]** | HMAC-SHA256 fan-out envelopes; Redis AUTH/ACL, TLS and a private network **required for production** (Phase 11). The revocation channel is **authenticated in Phase 5** (owner, D8; milestone M2r; scheme D8a open) |
| 2 | Collaboration load targets | **[Proposed]**; none exist in the repository. The limits, the 2 s load time and the no-loss principle are **[Approved]** | §5.2 as starting targets, confirmed after the M5 baseline |
| 2b | Load-testing split (Phase 5 collaboration, Phase 10 k6) | **[Approved] in ARCHITECTURE §11, flagged there for confirmation** | Confirm |
| 3 | Multi-instance e2e strategy | **[Approved 2026-12-14]** (multi-instance Playwright); built in M7, green in CI | A second instance spawned by a fixture, browsers pinned with `routeWebSocket` (no app change, no new dependency); a load-balancer container optional later |
| 3b | Scenarios B, F, G (and Scenario A beyond step 4) | **[Blocked]**: not defined in the repository | Recover the original project brief, or amend the Phase 5 gate by owner decision |
| 4 | Workspace avatar vulnerability | **[Approved 2026-12-14]**; fixed in M0 (PR #6) | Fix first as M0, its own PR, before any Phase 5 code; not absorbed into the distributed scope |
| 5 | M6 slow-authorization watchdog | **[Approved 2026-12-14]**; fixed in M6 (PR #10) | Within Phase 5 (M6), after measuring reconnect storms; not a prerequisite (no security impact) |
| 6 | Infrastructure for local and CI | **[Proposed]**; partly moot: the multi-instance e2e fixture starts its own instances (no CI change), the D12 bumps shipped in M0; the Redis password is **not done** and still open | Second collab instance in the harness and in the CI e2e job; Redis password in compose, `.env.example` and CI (M4, if #1c (a)); no new services required; a load-balancer container optional (later); D12 action bumps with M0 |

**Open questions for the owner:**
1. Can the original project brief be recovered (Scenarios A–G)?
2. Production expectations: how many collab instances, and is sticky routing available at the
   intended host (Phase 11 decides; Phase 5 assumes none)?
3. ~~Is defence in depth on Redis (signed messages) wanted?~~ Yes: approved 2026-12-14
   (Option B).
4. ~~Decisions D1–D9 of the specification~~ recorded 2026-12-15. Open: D8a–D8d and D10
   (specification §11.2).
