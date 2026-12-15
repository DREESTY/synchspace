# Phase 5 M1 — Redis Fan-out Architecture Spike: Findings

> **DRAFT for owner review. Not approved.** Evaluation only: no production code, dependency,
> migration or CI change was made. The spike ran outside the repository and is described in §7.
> Companion to `docs/PHASE_5_PLAN_DRAFT.md` (§3, decision register #1, #1b, #1c).
>
> **Owner decision (2026-12-14):** Option B approved as the architectural direction;
> `@hocuspocus/extension-redis` will not be added. This document stays DRAFT until reviewed. The
> follow-up specification is `docs/PHASE_5_FANOUT_SPEC_DRAFT.md`, which refines the prototype
> described here (its §9 lists the differences).
>
> **Specification review (owner, 2026-12-15):** D1, D3, D5, D6, D7 and D9 approved; D2 and D4
> approved with conditions; D8 changed, so the existing revocation channel is authenticated in
> Phase 5 (milestone M2r). Details: specification §11 and §12. (This spike didn't test the
> revocation channel; the specification review identified that gap.)
>
> Run 2026-12-14 on `main` at `eae9fbc` (M0 merged), Node 22.17.1, local Docker Postgres 16 and
> Redis 7, Windows laptop. Hocuspocus server 4.10.0 as installed in `apps/collab`.

## 1. Question and options

How should several collab instances share a document over Redis?

- **Option A, upstream:** `@hocuspocus/extension-redis` 4.10.0.
- **Option B, custom:** a small first-party extension with HMAC-signed messages, prototyped for
  this spike (`signed-fanout.ts`, about 250 lines).

Both ran inside **our real collab app**: access control, Presence, Persistence, the validator,
Postgres and Redis. The fan-out extension was inserted next to access control at runtime, as M2
would wire it. Four variants were tested:

| Variant | What it is |
|---|---|
| `upstream` | Option A with its defaults (Redlock store lock, 1 s TTL) |
| `upstream-nolock` | Option A, `lockTimeout: 0` (the plan's proposed configuration) |
| `upstream-nolock-store` | Option A + a 20-line shim that schedules a store for changes from Redis |
| `signed` | Option B prototype |

## 2. Comparison

| # | Criterion | Option A (upstream) | Option B (custom, signed) |
|---|---|---|---|
| 1 | Update propagation | ✅ Converges. Protocol: SyncStep1 per change (coalesced per tick), each peer answers with a diff | ✅ Converges. Protocol: the merged raw update per tick; state-vector exchange on load and after reconnect |
| 2 | Awareness / presence | ✅ Relayed; stamped `user.id` preserved | ✅ Relayed; stamped `user.id` preserved |
| 3 | Server-side Yjs validation | ❌ **Bypassed for anything published on Redis** (verified: a forbidden `script` element was injected, stored and shown to clients) | ✅ Only signed messages are applied; peers relay only content they validated. A forged or tampered message is refused |
| 4 | Authorization | ❌ Redis is an unauthenticated write path into every document. Presence impersonation verified | ✅ Requires the shared key. Revocation unchanged (per instance) in both options |
| 5 | Persistence and acknowledgements | ⚠️ Remote changes are **not stored** by the receiving instance (Hocuspocus skips store hooks for `redis` origin). Verified: a client moving to that instance is never acknowledged. Needs the shim | ✅ Remote changes are applied with a `local` origin, so Hocuspocus schedules a store and Persistence stores them. Verified: the moved client is acknowledged |
| 6 | Duplicates and out-of-order | ✅ State-based; replayed messages change nothing | ✅ Replays, and raw updates delivered in reverse order, converge |
| 7 | Message trust | ❌ Sender id is self-declared; no signature | ✅ HMAC-SHA256 over header and body, channel bound to document, ±30 s replay window |
| 8 | Redis outage and recovery | ❌ **Process crash** (see §3.2); convergence otherwise fine (~150 ms after restore) | ✅ No crash, no unhandled errors; convergence ~210 ms after restore |
| 9 | Instance crash and reconnect | ⚠️ Without the shim, updates held only by a surviving peer are never stored or acknowledged | ✅ Survivors store what they hold; reconnecting clients are acknowledged |
| 10 | DB write amplification | ~2× rows on a small document; up to ~7× on a 20k-item document (test debounce, §4) | Same order (slightly fewer rows) |
| 11 | Fit with our persistence queue and advisory locks | ⚠️ Redlock conflicts (a skipped store leaves the queue unflushed); must run with `lockTimeout: 0` | ✅ No lock; relies on our advisory locks, which were already multi-writer safe |
| 12 | Maintenance | Upstream-maintained, but needs `lockTimeout: 0`, a store shim, error wrappers (§3.2) and a Redis trust assumption. Pins `ioredis ~5.6.1` (we use 5.11.1) and pulls in Redlock and `kleur` | ~250 lines to own and test. Depends on Hocuspocus origin semantics (pinned 4.10.0); a shared secret to manage |

## 3. Test results

### 3.1 Functional scenarios

All scenarios ran on two instances, with one client on each unless noted.

**Overall:** 31 of 31 assertions passed, and each assertion encodes the behaviour expected of its
variant. The upstream variants are *expected* to show the bypass and the missing store. Vitest
also caught 4 unhandled rejections; all 4 came from the upstream variants (§3.2).

| Scenario | upstream-nolock | upstream-nolock-store | signed |
|---|---|---|---|
| Concurrent typing on 2 instances (80 random inserts) converges; server state vectors equal; all acknowledged | ✅ | ✅ | ✅ |
| Presence crosses instances, stamped with the verified user id | ✅ | ✅ | ✅ |
| Instance A can't store, then dies; its user reconnects to B with unacknowledged changes | ❌ B had 1 unstored update; 0 rows; **never acknowledged** | ✅ acknowledged; row written by B | ✅ acknowledged; row written by B |
| Both instances restart; a fresh instance loads the merged text | ✅ | ✅ | ✅ |
| Forbidden content sent by a client is refused (control check) | ✅ | ✅ | ✅ |
| Forged content published on Redis | ❌ **injected, stored, shown to clients** | ❌ same | ✅ refused (bad signature, tampered, garbage, short: 4 of 4 rejected) |
| Forged awareness (someone else's user id) | ❌ **impersonation shown to clients** | ❌ same | ✅ refused |
| Duplicate and replayed messages (all captured traffic, twice, reversed) | ✅ no change | ✅ no change | ✅ no change |
| Raw updates delivered in reverse order to a fresh instance | n/a (protocol sends no raw updates) | n/a | ✅ converges |
| Redis cut on one instance for 1.5 s: the two sides diverge, each stores its own, then they converge | ✅ 155 ms; ⚠️ 2 unhandled rejections | ✅ 141 ms; ⚠️ 2 unhandled rejections | ✅ 214 ms; 0 |
| User revoked while connected to both instances | ✅ both cut off | ✅ | ✅ |
| `upstream` with default Redlock, both instances storing at once | acknowledgements arrived, but 60 remote updates stayed queued on B (stores skipped by the lock) | — | — |

### 3.2 Crash checks (plain Node, default settings, as the production server runs)

The collab server installs no `unhandledRejection` handler, so in Node 22 an unhandled rejection
terminates the process.

| Trigger | Upstream result | Cause |
|---|---|---|
| A malformed message published on the document channel | **Process exited (code 1) immediately** | `handleIncomingMessage` is an async event listener with no try/catch; `MessageReceiver` throws `unknown type` |
| Redis unreachable when the server broadcasts a stateless message (our Persistence broadcasts `persisted` after **every commit**) | **Process exited (code 1)**: immediately with `maxRetriesPerRequest: 1`, and **after ~12 s with ioredis defaults** | The extension's `beforeBroadcastStateless` returns `pub.publish()`, and Hocuspocus core calls that hook without awaiting or catching it (`hocuspocus-server.esm.js:1658`) |

These crash paths can be patched: wrap the extension's listener and hook, or add a process-wide
handler. But they mean a Redis outage of about 10 s, or one bad publish, would take every collab
instance down at once, under the default configuration.

The signed prototype contains every per-message error. It recorded 0 unhandled errors in all runs.

## 4. Performance observations

These are relative numbers from one laptop, with everything in one process. They are not a load
test (M5 does that).

**Setup:**
- Each run used 150 sequential edits at typing pace, with latency measured until the other client
  sees the edit, then a burst of 400 concurrent edits.
- Debounce was the test setting: 50 ms, at most 200 ms. Production uses 500 ms, at most 2 s.
- The `none` baseline is one instance with both clients on it.

| Document | Variant | p50 / p95 / p99 latency | Redis msgs / bytes (150 edits) | DB rows added (150 edits) | CPU (whole process) | 400-edit burst converges |
|---|---|---|---|---|---|---|
| small | none | 4.5 / 9.9 / 18.5 ms | 0 | 19 | 0.7 s | 593 ms |
| small | upstream-nolock-store | 9.9 / 13.9 / 18.2 ms | 192 / 30 KB | 42 | 2.7 s | 467 ms |
| small | signed | 6.6 / 10.4 / 13.5 ms | 150 / 27 KB | 38 | 2.1 s | 550 ms |
| 20k items | none | 30 / 40 / 77 ms | 0 | 40 | 4.7 s | 2.95 s |
| 20k items | upstream-nolock-store | 55 / 72 / 88 ms | 451 / 83 KB | 301 | 9.7 s | 2.66 s |
| 20k items | signed | 42 / 53 / 72 ms | 150 / 27 KB | 263 | 7.2 s | 2.77 s |

**Observations:**
- Option B adds less latency than Option A: about 2 ms versus 5 ms on the small document, and 12
  versus 25 ms on the large one. It publishes one message per edit, against about three for
  Option A (SyncStep1 out, a diff back, plus extra exchanges). Option A's traffic also grows with
  document size: 83 KB versus 30 KB.
- **Write amplification is real.** Both options write about 2× the rows of a single instance on a
  small document, and ~6.5–7.5× on the large one in this harness. In the large-document runs,
  bytes per edit were dominated by a one-off write of about 340 KB that appears in all three
  variants, so I couldn't attribute byte amplification.

  The row multiplier at production debounce (500 ms/2 s) is **unmeasured**. The likely effects are
  earlier compaction (after 500 rows) and more Postgres write load.
- Bursts converge equally fast in all variants: coalescing works.

## 5. Security implications

- **Option A changes the trust boundary.** Any client of the Redis server can write arbitrary
  content into any open document. That content passes neither the M8 content rules nor
  authorization, and it is stored. Any Redis client can also fake presence for any user id. Today
  the worst a Redis publisher can do is trigger re-checks.

  With Option A, Redis must be treated like the database: AUTH and ACL, TLS, and a private
  network. Even then, the crash paths in §3.2 remain unless they are patched.
- **Option B:** the bus is authenticated with a shared secret (HMAC-SHA256, constant-time compare).
  - Bad, tampered, stale or cross-document messages are refused and counted.
  - Replays are idempotent for content (Yjs) and bounded to ±30 s.
  - Anyone who holds the secret can still write any content, because peers trust each other's
    validation. That makes the secret as sensitive as the database credentials: it needs secrets
    management and rotation (two keys accepted during rotation; not prototyped).
  - Redis AUTH is still recommended (defence in depth) but no longer the only barrier.
- **Not chosen: re-validating remote updates.** It would duplicate work, and it can refuse
  legitimate out-of-order content (`unknown-parent`). The spike saw no `unknown-parent` refusals.

## 6. Persistence implications

- **"Every instance persists what it holds"** (plan §3.4) works with Option B as built, with no
  change to Persistence. Remote changes use a `local` origin, so Hocuspocus's own debounced store
  covers them. With Option A it needs a shim that calls `storeDocumentHooks` for changes from
  Redis.
- It closes the failure the spike reproduced: an update held only by a surviving peer is stored,
  and a client reconnecting there is acknowledged.
- Advisory locks needed no change. Concurrent appends and compaction from two instances ran
  without errors in every scenario.
- **Cost:** more rows (§4). Mitigations, in order of preference:
  1. production debounce (to be measured in M5);
  2. a longer debounce for remote-only changes;
  3. origin-only persistence with a takeover timer (more complex; deferred).

## 7. The spike itself

- **Location:** outside the repository, in this session's scratch folder
  `C:\Users\Dreesty\AppData\Local\Temp\claude\s\246255804499\scratchpad\phase5-m1-spike\`.
  - Files: `support.ts` (harness), `signed-fanout.ts` (Option B prototype), `functional.test.ts`,
    `bench.test.ts`, `crash-check.mjs`, and the run logs and `bench-results*.json`.
- **Packages:** run against the collab app's own installed packages through directory links.
  `@hocuspocus/extension-redis` 4.10.0 and `@sesamecare-oss/redlock` 1.4.0 came from npm as
  tarballs. The main project's `package.json` and lockfile are untouched.
- **Cleanup:**
  - Removed: the downloaded packages, the linked `node_modules`, every spike process, and every
    Redis channel and key (all used the prefix `spike-m1-<pid>`).
  - Kept: about 42 collab test fixtures in the local dev database (users `collab-…@example.com`).
    The existing collab integration suite leaves the same fixtures (1,745 so far).
- **Not covered:**
  - a real SIGKILL of a separate process (simulated with a failing database plus stop);
  - more than 2 instances;
  - Redis Cluster;
  - production debounce;
  - cross-instance presence ownership (M3);
  - key rotation;
  - browsers (M7).

## 8. Recommendation

**Option B: a first-party signed fan-out extension.** **Approved by the owner 2026-12-14.**

**Why:**
1. **Security.** Option A makes Redis an unauthenticated write path that bypasses our content
   rules and authorization. Both bypasses were demonstrated in this spike.
2. **Availability.** Option A, as configured by default, crashes the process on one malformed
   message, and after about 10 s of Redis outage. This comes from an interaction with Hocuspocus
   core that is outside our control.
3. **Persistence fit.** Option A needs Redlock disabled plus a store shim. Option B needs neither,
   and keeps Persistence unchanged.
4. **Cost.** To make Option A safe, we would own the lock setting, the store shim, wrappers for two
   failure paths, and a pinned older ioredis. Message trust would still be missing. Option B's
   ~250 lines (plus tests) buy authentication, error containment, metrics and logging in our
   style.
5. **Performance.** Option B shows lower latency and about a third of the Redis messages.

**What M2 would build from it** (subject to M2's own approval):
- a production version of `SignedFanout`;
- configuration `COLLAB_FANOUT` (off by default), `COLLAB_FANOUT_SECRET` (at least 32 bytes) and
  `COLLAB_INSTANCE_ID`;
- a two-way state-vector exchange after reconnect, instead of the prototype's full-state push;
- key rotation (accept two keys);
- metrics;
- the plan §4 tests.

## 9. Unresolved risks

1. **Write amplification at production debounce:** unmeasured; M5 must measure it before deciding
   on mitigations.
2. **Coupling to Hocuspocus internals:** origin semantics (`local` runs store hooks, `redis`
   doesn't), the awareness `fromOtherInstance` path, and the stateless hook. Pin 4.10.x and cover
   these with tests.
3. **Secret management:** the secret must reach every instance; rotation needs design; a leaked
   secret gives write access to all documents.
4. **Full-state resync after reconnect** in the prototype is O(document) per document; M2
   replaces it with a state-vector exchange.
5. **Cross-instance presence ownership** is untested. A client id held on another instance could
   be overwritten (no impersonation, since states are stamped). M3 covers this.
6. **Combined outage behaviour:** the revocation channel shares Redis, so in a real outage the
   write lease (3 s) also pauses writes. This is existing Phase 4 behaviour; the spike isolated
   the fan-out connection to test fan-out alone.
7. **Log noise seen in all variants:** Yjs warns "Changed the client-id …" during tests. Not
   investigated (likely test clients reusing documents).
8. **Correction to the plan draft:** the upstream extension pins `ioredis ~5.6.1` (below 5.7),
   not a range that our 5.11.1 satisfies. The draft called it compatible; it would have installed
   a second ioredis.
