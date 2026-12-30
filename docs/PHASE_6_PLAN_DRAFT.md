# Phase 6 — Offline-first editing and local persistence: plan

> **DRAFT for owner review. Not approved. No Phase 6 milestone starts until the owner approves
> this plan and its decision register (§9).** Approved documents stay authoritative until a
> decision here changes them: ARCHITECTURE.md §5 (offline target), §8 decision 6, §10, §11
> (Phase 6 row); PHASE_4_PLAN.md Decision F ("offline-first hooks").
>
> Prepared 2026-12-21 from `main` at `44058b3`. Investigation only: no application code,
> dependency, migration, CI or test was changed. Phase 5 is merged, and its gate stays open:
> Scenarios B, F and G are blocked. This plan neither changes nor reopens Phase 5.

Labels: **[Approved]** in an approved document · **[Proposed]** recommended here, awaiting the
owner · **[Blocked]** needs information the repository does not have.

---

## 1. Current state, verified in the code

| Area                          | What the code does today                                                                                                                                                                                                                                                                                                  | Where                                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Document state in the browser | One `Y.Doc` per open page, in memory only, created by `CollabSession`; destroyed when the page goes away (after pending changes are confirmed, `release()`)                                                                                                                                                               | `apps/web/src/lib/collab/session.ts`                                       |
| "Saved"                       | `AckTracker` keeps this tab's own Yjs updates until a server `persisted` snapshot contains them (`Y.snapshotContainsUpdate`); `deriveStatus` shows `saved` only then. Updates applied by the provider are not counted                                                                                                     | `ack-tracker.ts`, `save-status.ts`                                         |
| Unsaved-change protection     | `beforeunload` prompt and a sign-out confirmation (`hasUnsavedChanges`) while changes are pending; nothing survives a refresh, crash or tab close                                                                                                                                                                         | `session.ts`, `components/app/user-menu.tsx`                               |
| Statuses                      | connecting · saving · saved · offline · reconnecting · error ("Not saved") · cannot-save · lost-access · signed-out                                                                                                                                                                                                       | `save-status.ts`                                                           |
| Reconnect                     | jittered backoff 1–30 s, at once (with jitter) on `online`; handshake deadline 15 s per step; same-socket retry of `unavailable`                                                                                                                                                                                          | `session.ts` (Phase 4 M6, Phase 5 M6)                                      |
| Auth                          | access token in module memory only; HttpOnly `ss_rt` refresh cookie (path `/api/v1/auth`) and readable `ss_csrf`, **both session cookies unless "remember me"** (`AuthCookies.java`); refreshes serialised across tabs with Web Locks; sign-in and sign-out broadcast to other tabs (`BroadcastChannel 'syncspace-auth'`) | `lib/auth/*`, backend `AuthCookies`                                        |
| Page load while offline       | `AuthProvider` must reach `/auth/refresh`; on a network error the status is `error` and `RequireAuth` shows "We couldn't reach SyncSpace". **No route renders offline**; Next serves every route (no service worker)                                                                                                      | `auth-context.tsx`, `require-auth.tsx`                                     |
| REST cache                    | TanStack Query, memory only, cleared when the user changes or signs out (`QueryProvider`)                                                                                                                                                                                                                                 | `lib/query.tsx`                                                            |
| Browser storage               | theme, pending e-mail, invite token. **No IndexedDB, no document content, no service worker, no manifest**                                                                                                                                                                                                                | `lib/theme.ts`, `lib/pending-email.ts`, `lib/workspaces/invite-token.ts`   |
| Routes                        | `/w/[slug]/d/[docId]` is a dynamic server route whose HTML holds no page data (title and content load client-side with access checks)                                                                                                                                                                                     | `app/w/[slug]/d/[docId]/page.tsx`                                          |
| Server checks on every write  | authenticated session (backend `authorize`), write lease re-check, 1 MiB message limit (`COLLAB_MAX_UPDATE_BYTES`, `too-large` is terminal for the page), stored-size limit, content validation (`validateUpdate`), read-only connections' writes dropped                                                                 | `apps/collab/src/extensions/access-control.ts`, `persistence/extension.ts` |
| Duplicates                    | Re-sent updates the server already has change nothing: no store, no broadcast; a new connection is sent the committed snapshot at once (`connected` → `durable`), so a lost acknowledgement is recovered                                                                                                                  | `persistence/extension.ts`; tested in M9 `consistency`                     |
| Access answers                | `GET /workspaces/{id}/documents/{docId}`: one identical 404 for missing, other-workspace, unreadable and (for non-restorers) trashed pages; workspace loss → 404 `WORKSPACE_NOT_FOUND`                                                                                                                                    | API_DOCUMENTATION "Documents"                                              |
| Attachments                   | presigned GET URLs valid 60 s, `Cache-Control: no-store`                                                                                                                                                                                                                                                                  | API_DOCUMENTATION "Attachments"                                            |
| Installed versions            | `yjs` 13.6.33 (lib0 0.2.120), `@hocuspocus/provider` 4.10.0 (**no cross-tab BroadcastChannel**), TipTap 3.35.2, Next 15.5.29 (`next build`, webpack)                                                                                                                                                                      | `apps/web/package.json`, provider `dist`                                   |

Documentation drift found: ARCHITECTURE §5 lists the target statuses and the y-indexeddb +
Dexie + Serwist choice as decisions; nothing of it exists yet (as §5 itself says). No other
drift affecting Phase 6.

## 2. Scope

### 2.1 Essential (the Phase 6 gate depends on these)

1. Durable local persistence of every Yjs update made or received in an open page.
2. Recovery after refresh, tab close, crash and browser restart: unsynced edits come back and
   are sent when the server can take them.
3. Offline editing of pages opened before on this device, and reconnection that merges by CRDT
   (unchanged protocol).
4. Truthful statuses: "Saved" only after the server's `persisted` acknowledgement, as today;
   "Stored on this device" as a distinct state; recovery and failure states.
5. Per-user isolation of local data; sign-out, account switching and session expiry rules.
6. Revoked, deleted and inaccessible pages: local copies removed; offline edits the server
   refuses are never silently re-sent later.
7. Multiple tabs on one page: no lost or corrupted local state.
8. Storage errors, quota exhaustion and eviction handled without false states.
9. Opening the app and a previously opened page while offline (refresh and restart), which
   needs a service worker and an offline mode of the auth gate.

### 2.2 Optional enhancements (not needed for the gate) [Proposed: defer]

- Offline page creation through a REST outbox (ARCHITECTURE §5 "stretch").
- Offline rename, move or other REST mutations (all stay disabled offline).
- Attachments and images available offline.
- Splitting very large offline diffs into several messages (see M6).
- Encryption of local data at rest (see §6.9).
- A storage settings page ("pages kept on this device", per-page removal).
- Cross-device "unsynced elsewhere" indicator.

## 3. Proposed architecture

```
Editor (TipTap) ─ Y.Doc ─┬─ CollabSession ─ HocuspocusProvider ─ collab server (unchanged)
                          │        │ persisted ack → LocalMeta.lastAck
                          ├─ LocalDocStore (IndexedDB, per user): append every update, confirmed
                          └─ TabRelay (BroadcastChannel per page): live updates between tabs
LocalIdentity: which user's store may open (online: the authenticated user; offline: the last
  signed-in user, only while this browser still has a session cookie)
LocalRevalidator: on start and on reconnect, asks the backend about every cached page
Service worker: app shell and visited routes only; never API, auth, socket or content
```

1. **One IndexedDB database per user**, `syncspace-local-v1:<userId>`, opened only for that user
   (§3.4). Stores:
   - `updates`: key `[docId, seq]`, value a Yjs update (append-only, one confirmed transaction
     per write);
   - `docs`: per page `{docId, workspaceId, lastAck (snapshot of the last persisted
acknowledgement), lastVerifiedAt, state: active | quarantined, bytes, openedAt}`;
   - `meta`: user summary for the offline shell, workspace and page-tree cache, schema version.
2. **Local-first load.** `CollabSession` opens the page's local state before the provider
   connects; the editor renders it at once; the provider then runs the normal Yjs sync, so the
   server receives exactly what it lacks through the **unchanged** authorized, validated path.
3. **"Saved" stays server-defined.** Pending = local state not contained in the last
   acknowledgement snapshot (`docs.lastAck`). After a reload this is computed from the stored
   state against the stored snapshot, so restored changes show as "Sync pending" until the
   server's `persisted` message covers them. Updates restored from the store are not counted as
   new edits; the server's own content arriving by the provider is never pending.
4. **Identity.** Online, the store opened is always the authenticated user's (`user.id` from the
   refresh response). Offline, the app may open the last signed-in user's store only if the
   `ss_csrf` cookie is present (same lifetime as the refresh cookie: gone when a non-remembered
   session's browser closes, or on sign-out). It shows "Offline: not verified" and allows no
   REST call; syncing always waits for a real token.
5. **Revalidation.** Every cached page is checked with `GET …/documents/{docId}` on start (when
   online) and after reconnect; 404 (page or workspace) means the local copy is deleted (or
   quarantined if it holds unsynced edits, §3.6). The collab server's terminal closes
   (`access-revoked`, `not-found`, `document-deleted`) do the same at once.
6. **Quarantine instead of resurrection.** Unsynced local edits that the server refuses
   (`lost-access`, `cannot-save` because read-only, `too-large`, `invalid-content`) are moved out
   of the syncing state: the page's local copy is reset to what the server gave, and the refused
   text is kept only for the user to copy, then deleted on dismissal or after a retention period.
   They are never re-sent later, even if access returns.
7. **Multi-tab.** All tabs append to the same store (appends never conflict); compaction runs
   under a per-page Web Lock in one transaction; a BroadcastChannel per page relays live Yjs
   updates so offline tabs don't diverge. Yjs updates are idempotent and commutative, so
   duplicates from the relay, the store and the server are harmless.
8. **Service worker** (last essential milestone): precaches the hashed static assets, caches
   visited app routes (network first, HTML holds no page data), and is never used for `/api/*`,
   the collab socket or auth.

**Server-side invariant this design relies on (to be written into ARCHITECTURE §4a):** a
document's Yjs state is only ever advanced, never replaced wholesale. If an operator rebuilt a
page's state from scratch, devices holding old local copies would merge the old content back
in. Nothing in the code does this today (compaction merges; Phase 7 restore is designed as a
forward transaction).

## 4. Milestones

Each milestone is one reviewable commit on a Phase 6 branch, all suites green, as in Phases 4
and 5. No milestone may leave content readable across users: isolation and sign-out clearing ship
with the first milestone that writes content (M1).

### M0 — Spike and decisions (no product code)

- **Objective:** settle §9's decisions with evidence.
- **Scope, on a throwaway branch (not merged):**
  - an own IndexedDB store vs y-indexeddb (decision 6.1): write confirmation, `QuotaExceededError`
    surfacing, two-tab compaction race, load time for 1, 5 and 20 MB documents;
  - the service-worker approach with `next build` (hand-written vs Serwist), the App Router's
    navigation and RSC requests offline;
  - Playwright: `launchPersistentContext` restarts, service workers allowed, `setOffline`;
  - IndexedDB testing in Vitest (`fake-indexeddb`, decision 6.7).
- **Files:** none on `main`; findings appended to this plan.
- **Acceptance:** findings recorded; owner decisions 6.1–6.10 taken.
- **Risks:** a spike that proves y-indexeddb safe enough changes M1's module, not the plan.

### M1 — Local store foundation and per-user isolation

- **Objective:** a local store with confirmed writes, typed errors and strict per-user scoping;
  sign-out clearing. Not yet used by the editor.
- **Files (new):** `apps/web/src/lib/local/db.ts` (open, schema v1, upgrade, close on version
  change, error mapping), `local/doc-store.ts` (append, load, compact, delete, quarantine),
  `local/meta.ts`, `local/identity.ts` (which store may open), `local/quota.ts`
  (`storage.estimate`, `persist()`), tests `local/*.test.ts`.
  **Changed:** `components/app/user-menu.tsx` and `lib/auth/session.ts` (sign-out deletes the
  user's store after the unsynced-changes confirmation), `lib/auth/auth-context.tsx` (other
  tabs' sign-out closes the store).
- **Sequence:** db and schema → doc store → identity → sign-out deletion → tests.
- **Tests:** append and load round trip; a write resolves only after its transaction commits;
  quota error surfaces as a typed error; opening user B's store while A is signed in is refused;
  sign-out deletes A's database and waits for completion (`deleteDatabase` success); a blocked
  deletion (another tab holding it) closes the other tab's store first; schema upgrade from an
  older version; a corrupt record is skipped and reported, not thrown.
- **Failure scenarios:** IndexedDB unavailable (private mode, disabled, broken): every API
  reports `unavailable` and the app keeps today's in-tab behaviour with a warning.
- **Acceptance:** store passes its tests; with it disabled, all existing suites are unchanged.
- **Depends on:** M0 decisions 6.1, 6.7.
- **Risks:** IndexedDB behaviour differs between browsers (§8).

### M2 — Durable editing and recovery

- **Objective:** every update in an open page is stored locally; refresh, tab close and crash
  recover unsynced edits; truthful statuses.
- **Files:** `lib/collab/session.ts` (open local state before `provider.attach()`, append every
  update, close and delete on terminal closes), `lib/collab/ack-tracker.ts` (seed from the
  stored state and `docs.lastAck`; ignore updates replayed from the store; persist each
  acknowledgement snapshot), `lib/collab/save-status.ts` (new states), `components/editor/
save-indicator.tsx`, `components/editor/document-editor.tsx` (render local state first; a
  "Restored N unsynced changes" notice), `components/documents/document-view.tsx`.
- **Statuses added:** `stored-locally` ("Offline · stored on this device, not synced"),
  `sync-pending` (restored changes waiting for the server), `syncing`, `local-unavailable`
  ("Not stored on this device: keep this tab open"). `saved` unchanged: server acknowledgement
  only. The `beforeunload` prompt is kept only while some change is not yet confirmed locally.
- **Sequence:** store wiring → acknowledgement persistence → pending after reload → statuses →
  terminal-close deletion → UI copy.
- **Tests:** unit (status table, acknowledgement seeding, store replay not counted, a failed local
  write never shows `stored-locally`); e2e: edit, reload while online → content and "Sync pending"
  until acknowledged, then "Saved"; edit, close the tab, reopen → recovered and synced; offline
  edit, reload while the collab server is down but the app server is up → recovered.
- **Security regressions:** local updates reach the server only through the provider's normal
  sync (no side channel); a refused update is not re-sent (quarantine stub, completed in M4).
- **Failure scenarios:** write fails mid-session (quota) → `local-unavailable`, in-tab protection
  as today; store corrupt for one page → that page loads from the server, local copy quarantined;
  acknowledgement snapshot unreadable → treated as "nothing acknowledged" (pending, never saved).
- **Acceptance:** no change to the collab protocol or server; "Saved" never shown without a
  server acknowledgement covering every local change (property test over random sequences).
- **Depends on:** M1.

### M3 — Offline start, identity, account switching and session expiry

- **Objective:** open the app and previously opened pages without a network (with the service
  worker of M7 for a cold start; until then, after an outage begins in an open app), with strict
  identity rules.
- **Files:** `components/app/require-auth.tsx` (offline mode: last user's store only while
  `ss_csrf` exists; banner "Offline: not verified"), `lib/auth/auth-context.tsx` (offline status
  distinct from `error`), `lib/local/identity.ts`, `components/workspace/workspace-gate.tsx` and
  `lib/documents/hooks.ts` (read the cached workspace, tree and page metadata offline; nothing
  written through REST offline), components that offer server-only actions (disabled offline
  with an explanation: share, members, invitations, uploads, trash, templates, settings).
- **Rules:**
  - online, the store opened is the authenticated user's; a different user signing in never
    opens, lists or counts another user's store;
  - session expiry (not sign-out) keeps the user's store closed until that same user signs in;
    unsynced edits then sync; a different user sees nothing of it;
  - stores of other users left on the device are deleted after N days unopened (decision 6.5);
  - offline mode never calls the API and never shows other users' cached data.
- **Tests:** unit (identity table, cookie absent → no offline mode); e2e: A signs out, B signs in
  → B's UI and `indexedDB.databases()` show nothing of A; A's session expires offline with unsynced
  edits, B signs in → nothing of A visible, A signs in → edits synced; offline start of a cached
  page after M7.
- **Failure scenarios:** cookie present but the session revoked server-side → offline mode until
  online, then signed out, store kept closed (expiry rules); clock changes don't matter (no
  time-based tokens offline).
- **Acceptance:** account-switch and expiry e2e green; no REST request issued in offline mode
  (asserted through Playwright request logging).
- **Depends on:** M1, M2.
- **Risks:** offline identity is a UX boundary, not a security boundary against someone with the
  device and the OS account (§6.1).

### M4 — Revocation, deletion, workspace isolation and refused edits

- **Objective:** local copies never outlive access; refused edits are never silently re-sent.
- **Files:** `lib/local/revalidate.ts` (new: on start and reconnect, `GET` each cached page; 404
  or `WORKSPACE_NOT_FOUND` → delete or quarantine), `lib/local/quarantine.ts` (new), `lib/collab/
session.ts` (terminal closes and `cannot-save` → quarantine), `components/editor/` (refused
  edits panel: show the text, copy, dismiss), `lib/query.tsx` (cached tree entries removed on
  404).
- **Tests:**
  - revoked while online: local copy deleted at the `access-revoked` close;
  - revoked while offline, offline edits made: on reconnect the server refuses (unchanged), the
    page shows the refused-edits panel, the local copy is reset, nothing is re-sent after access
    is given back (e2e with the grant restored afterwards);
  - page trashed or deleted for good while offline: local copy deleted;
  - removed from the workspace: every page of that workspace deleted locally;
  - private page of another user: never cached (the server never sends it); a workspace admin
    with delete rights only caches nothing;
  - downgraded to view while offline with edits: `cannot-save`, quarantined, not re-sent when edit
    access returns.
- **Failure scenarios:** revalidation fails (network, 5xx) → nothing deleted, retried; a 404 for
  a page with unsynced edits → quarantine, never silent deletion.
- **Acceptance:** all above green, plus collab integration: a stale client replaying old updates
  after revocation is refused and nothing is stored.
- **Depends on:** M2, M3.
- **Risks:** an offline device keeps showing a revoked page until it reconnects (inherent; §6.3,
  decision 6.4).

### M5 — Multiple tabs

- **Objective:** several tabs on one page, online or offline, never lose or corrupt state and
  converge.
- **Files:** `lib/local/tab-relay.ts` (new: BroadcastChannel per user and page, relays Yjs updates
  with a tab-origin tag), `lib/local/doc-store.ts` (compaction under `navigator.locks` per page, in
  one transaction: write merged state, delete exactly the keys read), `lib/collab/session.ts`.
- **Tests:** two tabs offline editing the same paragraph → converge live and after reconnect;
  one tab compacting while the other appends 1 000 updates → nothing lost (load in a third tab
  equals the union); a tab closing mid-write; sign-out in one tab closes the store in all.
- **Acceptance:** randomized two- and three-tab test (seeded) converges and loses nothing.
- **Depends on:** M2.

### M6 — Reconnection, long offline periods and large diffs

- **Objective:** reconnecting after long offline sessions is correct and bounded.
- **Files:** `lib/collab/session.ts`; collab tests only (`apps/collab/test/integration/
offline-sync.test.ts`, new); no server change expected.
- **Work:** measure the sync message size after long offline edits; a diff over 1 MiB is refused
  as `too-large` today (terminal): show it as "too large to sync" with the quarantine flow, or
  split it client-side (decision 6.6); expired token on reconnect (refresh, else "sign in to
  sync" with the store kept); reconnect against several collab instances (Phase 5 fixture).
- **Tests:** integration: an offline replay is validated and stored once; duplicates of a replay
  store nothing; multi-instance e2e variant of offline edit → reconnect.
- **Acceptance:** documented size limits; no silent loss at the limit.
- **Depends on:** M2, M4.

### M7 — Service worker (offline start and reload)

- **Objective:** reload and cold start while offline for pages opened before.
- **Files:** service worker source (`apps/web/src/sw.ts` or `public/sw.js`, per decision 6.2), its
  registration in `app/layout.tsx` (production builds only), `next.config.ts` (headers:
  `Service-Worker-Allowed` not needed at root; no-cache for the worker script), e2e fixture for
  persistent contexts.
- **Rules:** precache hashed `/_next/static/*`; network-first for visited navigations and their RSC
  requests (cached per URL after a successful online visit); never cache `/api/*`, `/auth`, the
  collab socket, attachment URLs or any response with `Cache-Control: no-store`; a new worker
  activates on the next load, never mid-edit; sign-out clears the route cache.
- **Tests:** e2e: offline reload of an opened page; browser restart (persistent context) offline;
  a never-visited page offline shows an offline notice; an assertion that no `/api/*` response is
  in any Cache Storage cache; update flow.
- **Acceptance:** green in CI with the time budget decided (6.8).
- **Depends on:** M2, M3.
- **Risks:** App Router offline navigation details (M0 spike); stale code after deploy.

### M8 — QA, security review and gate

- Full regression (backend, collab, web, shared, e2e, load smoke), the §7 end-to-end plan, an
  independent adversarial review of §6, docs: ARCHITECTURE §5 as built, README (browser support,
  local data), PROGRESS, DATABASE (no change).
- **Gate (ARCHITECTURE §11):** Playwright offline/refresh/reconnect green locally and in CI;
  **Scenario C [Blocked]** unless its text is recovered or the owner amends the gate.

## 5. Dependencies and migrations

| Item                             | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Recommendation                                                                                                                                                                                                    |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `y-indexeddb` 9.0.12             | peer `yjs ^13.0.0`: compatible with 13.6.33; last published Nov 2023. Its source (master) stores each update in a transaction whose promise is not awaited or caught, so **write failures (quota) are invisible and no write is ever confirmed**; compaction reads and finds the last key in two separate transactions and deletes by key range, so **two tabs can plausibly lose updates** (analysis to confirm in M0); `clearData()` resolves before the database is deleted; no cross-tab sync | Don't use for Phase 6's guarantees; an own store (~300 lines on IndexedDB) gives confirmed writes, error handling and safe multi-tab compaction [Proposed, decision 6.1]. Departs from ARCHITECTURE §8 decision 6 |
| `dexie` 4.4.7                    | maintained, no runtime dependencies                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Not necessary: three object stores with simple keys don't need it. Reconsider if the outbox (optional) is built [Proposed]                                                                                        |
| Serwist (`@serwist/next` 9.6.0)  | peer `next >=14`; pulls build-time packages (`@serwist/build`, webpack plugin, glob, zod, browserslist, `@serwist/cli` peer)                                                                                                                                                                                                                                                                                                                                                                      | A hand-written worker (no dependency) is enough for M7's rules; Serwist if the owner prefers a maintained toolkit [Proposed, decision 6.2]                                                                        |
| `fake-indexeddb` (devDependency) | needed to unit-test IndexedDB code in Vitest/jsdom                                                                                                                                                                                                                                                                                                                                                                                                                                                | Approve as a dev-only dependency [Proposed, decision 6.7]                                                                                                                                                         |
| Backend API                      | `GET …/documents/{docId}` already answers revalidation; create is already idempotent                                                                                                                                                                                                                                                                                                                                                                                                              | **No backend change needed** for the essential scope                                                                                                                                                              |
| Database                         | nothing server-side stores per-device state                                                                                                                                                                                                                                                                                                                                                                                                                                                       | **No migration**                                                                                                                                                                                                  |
| Collab server                    | protocol, limits and checks unchanged                                                                                                                                                                                                                                                                                                                                                                                                                                                             | **No change** expected; tests added only                                                                                                                                                                          |

## 6. Security and data-integrity threats

| #    | Threat                                                                        | Mitigation                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Tests                                                                          |
| ---- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| 6.1  | Another user of the same browser profile reads cached pages                   | One database per user; opened only for the authenticated user online, or offline for the last user while `ss_csrf` exists; sign-out deletes it (awaited); other users' stores never listed or opened; aged stores deleted (6.5). **Limit:** IndexedDB is per origin, not per user: anyone with the OS account and devtools can read it, as with any web app's local data                                                                                                     | M1, M3 unit and e2e (`indexedDB.databases()` after switching)                  |
| 6.2  | Sign-out or account switch exposes previous content                           | Deletion before the sign-out completes; React Query cache cleared (existing); service-worker route cache cleared; other tabs close the store on the broadcast                                                                                                                                                                                                                                                                                                                | M1, M3, M7 e2e                                                                 |
| 6.3  | Revoked or deleted pages regain access through local data                     | Local copies deleted on terminal closes and on revalidation 404s; refused edits quarantined and never re-sent; the server authorizes every connection and write anyway. **Inherent limit:** a device offline since the revocation still shows its copy until it reconnects (decision 6.4: optional maximum offline age)                                                                                                                                                      | M4 e2e and integration                                                         |
| 6.4  | Local updates bypass authorization or validation                              | They reach the server only through the Hocuspocus sync on an authenticated connection: write lease, size limits and `validateUpdate` apply as to any client (verified in `access-control.ts`); nothing is applied server-side from any other path                                                                                                                                                                                                                            | M6 integration (tampered local store: invalid content refused, nothing stored) |
| 6.5  | Replayed updates cause duplicate effects                                      | Yjs updates are idempotent; the server stores nothing for known updates and re-acknowledges on connect (verified); relay, store and server duplicates are harmless                                                                                                                                                                                                                                                                                                           | M5, M6 (replay twice → one stored state, identical snapshots)                  |
| 6.6  | False "Saved" offline                                                         | "Saved" requires a server acknowledgement snapshot covering the whole local state; locally stored is a separate status; a failed local write is never "stored"                                                                                                                                                                                                                                                                                                               | M2 property test                                                               |
| 6.7  | Attribution confusion (one user's offline edits synced under another account) | Stores keyed by user id; a session refuses a store whose owner isn't the authenticated user                                                                                                                                                                                                                                                                                                                                                                                  | M1 unit, M3 e2e                                                                |
| 6.8  | Storage corruption, quota exhaustion, partial writes, eviction                | One transaction per write (atomic); compaction in one transaction under a Web Lock; per-record decode errors quarantine one page; quota error → `local-unavailable` with in-tab protection; `persist()` requested; detection of a store evicted by the browser ("local copies were cleared")                                                                                                                                                                                 | M1, M2, M5                                                                     |
| 6.9  | Local data at rest (stolen disk, shared machine)                              | **Encryption assessed, not proposed:** the key must be usable offline by the same origin, so it would sit on the same device (a non-extractable WebCrypto key in IndexedDB): no protection against XSS or anyone running the browser profile; partial protection against raw-disk forensics, which OS disk encryption already gives. A server-held key would defeat offline start. Recommend documented reliance on OS disk encryption plus sign-out deletion (decision 6.9) | —                                                                              |
| 6.10 | Tabs overwrite each other                                                     | Append-only writes; CRDT merge; compaction deletes only the keys it read                                                                                                                                                                                                                                                                                                                                                                                                     | M5                                                                             |
| 6.11 | Service worker serves private data or stale auth                              | Never caches `/api/*`, auth, socket, attachments, `no-store`; HTML holds no page data                                                                                                                                                                                                                                                                                                                                                                                        | M7                                                                             |
| 6.12 | XSS reads local content                                                       | Same exposure as the open editor today; a CSP is proposed separately (decision 6.10)                                                                                                                                                                                                                                                                                                                                                                                         | —                                                                              |
| 6.13 | Admin reads private content                                                   | Unchanged: content reaches a device only through the user's own authorized sync; nothing is shared across users                                                                                                                                                                                                                                                                                                                                                              | M4                                                                             |

## 7. End-to-end test plan (Playwright, Edge and Chromium; production builds)

1. **Offline editing:** open a page online, go offline (`setOffline`), edit; status "stored on
   this device"; online → "Saved" only after the acknowledgement; content in the database.
2. **Reconnect:** offline edits by two people on two instances → both converge, stored once.
3. **Refresh:** edit offline, reload (M7: offline; before M7: collab down, app up) → edits
   restored, "Sync pending", then synced.
4. **Tab closure:** edit, close the tab before acknowledgement, reopen → synced.
5. **Browser restart:** persistent context, edit offline, close the browser, relaunch offline →
   page opens with edits; online → synced.
6. **Multiple tabs:** two tabs offline on one page converge live; one tab signs out → the other
   closes its store.
7. **Logout:** sign out with unsynced edits → confirmation; after sign-out no database, no route
   cache entry, no query cache for the user.
8. **Account switching:** A then B in one browser profile → B sees and stores nothing of A; A's
   expired session with unsynced edits survives B's use and syncs when A returns.
9. **Revocation:** revoked online → copy deleted; revoked offline with edits → refused-edits panel,
   nothing re-sent after access returns; page deleted offline → copy deleted.
10. **Recovery:** quota exhaustion simulated → `local-unavailable`, no false state; corrupt record
    → page loads from the server, quarantine shown; database deleted by the browser → notice.
11. **Regression:** the full existing suite, multi-instance specs included, stays green.

## 8. Browser support and storage limits (to confirm in M0)

- IndexedDB, BroadcastChannel, Web Locks and service workers are available in current Chrome,
  Edge, Firefox and Safari; Safari support for Web Locks and BroadcastChannel is recent (15.4+).
- Quotas are per origin and browser-specific (large on Chromium; smaller groups on Firefox;
  Safari may evict script-written storage of sites not used for 7 days unless installed or
  persisted). Private windows may keep nothing after closing. Eviction is detected and reported;
  nothing promises durability beyond the browser's.
- Proposed support statement: current versions of the four browsers; others fall back to the
  in-tab behaviour of today.

## 9. Decisions for the owner

| #    | Decision                                                                           | Recommendation                                                                                          |
| ---- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| 6.1  | Local Yjs store: own IndexedDB module, or y-indexeddb (ARCHITECTURE §8 decision 6) | **Own module**, after the M0 spike confirms the y-indexeddb findings; amends decision 6                 |
| 6.2  | Service worker: hand-written, Serwist, or deferred                                 | **Hand-written, in M7**; essential for offline reload and restart                                       |
| 6.3  | Dexie                                                                              | **Not now**; reconsider with the outbox                                                                 |
| 6.4  | Maximum offline age for an unverified local copy (hidden until revalidated)        | **30 days**                                                                                             |
| 6.5  | Other users' stores on a device: deleted after N days unopened                     | **30 days**; never one with unsynced edits before its owner signs in, unless 90 days                    |
| 6.6  | Offline diffs over 1 MiB                                                           | **Quarantine flow** ("too large to sync"); client-side splitting optional later; no server limit change |
| 6.7  | `fake-indexeddb` as a devDependency                                                | **Approve**                                                                                             |
| 6.8  | E2E time budget (job at ~19.5 of 30 min)                                           | **Split the e2e job** (single- and multi-instance) or raise the timeout before M7                       |
| 6.9  | Local encryption at rest                                                           | **No**; document reliance on OS disk encryption and sign-out deletion                                   |
| 6.10 | Content Security Policy                                                            | Separate change (Phase 10) unless wanted now                                                            |
| 6.11 | Scenario C                                                                         | **[Blocked]**: recover the brief or amend the gate                                                      |
| 6.12 | Optional enhancements (§2.2)                                                       | **Defer** all; offline page creation first if any                                                       |

Nothing here needs a migration or backend change; if one becomes necessary, work stops and is
reported first (Phase 4 and 5 practice).

## 10. Implementation record (branch `phase-6-m0-m2`)

The owner approved this plan and decisions 6.1–6.12 as provisional constraints on 2026-12-21
for M0–M2 only. They do not authorize weakening any existing security or data-integrity
guarantee. M0–M2 were merged in PR #13. The owner approved M3 on 2026-12-23; it was merged in
PR #15. The owner approved M4 on 2026-12-29; it is implemented and not merged. M5 and later are
not started.

### M0 — IndexedDB spike: findings (passed)

**What was built:** `apps/web/src/lib/local/idb.ts`, the transaction layer M1 builds on.

- `runTransaction` resolves only on the transaction's `complete` event. A request's `success`
  is never treated as stored.
- Every request error, `error` event or `abort` becomes a rejected `LocalStoreError` with a kind:
  `quota`, `unavailable`, `closed`, `aborted`, `version`, `corrupt` or `unknown`.
- `openDatabase` closes the connection on `versionchange` and reports an unexpected close.
  Nothing reopens a database by itself.
- `deleteDatabase` resolves only once the database is gone.

It is tested two ways:

- `idb.test.ts`: 19 tests on `fake-indexeddb` 6.2.9, the approved, pinned dev-only dependency.
- `e2e/spike/idb-spike.spec.ts`: a real browser (Edge 160.0.4443.27, Chromium-based), with the same
  source compiled into the page. Run with
  `PW_CHANNEL=msedge npx playwright test -c playwright.spike.config.ts`. It needs no server and
  is not part of the CI e2e job.

**Results.** The final full run passed 12/12. Two earlier full runs of the first 11 tests also passed, after the fixes described below.

| Question                                                                                                         | Finding                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Completion semantics                                                                                             | A request succeeding does not mean stored: a later failing request in the same transaction undoes it (unit test). Only `complete` counts                                                                                                                                                                                                                                                         |
| Atomicity (update + its metadata)                                                                                | One transaction writes both. After a crash, after a quota failure, and after an abort, the two stores always matched: both parts or neither (unit and browser)                                                                                                                                                                                                                                   |
| Browser crash (CDP `Browser.crash`, 400 writes in flight)                                                        | Every write confirmed before the crash survived, with `relaxed` and `strict` durability. Some unconfirmed writes also survived; that is harmless, because the app counts them as not stored and Yjs ignores duplicates. Tab (renderer) crash: all confirmed writes kept                                                                                                                          |
| Crash during compaction (19 MB merged in one transaction; crashes at 0, 40, 150 ms and right after confirmation) | Either all the old rows or only the merged row survived, never both and never neither. A compaction confirmed before the crash is what survived. In these runs the timed crashes all landed before the compaction committed: the old rows survived                                                                                                                                               |
| Quota (CDP quota override, 3 MB)                                                                                 | Reported as `quota` (`QuotaExceededError`) on the failing transaction. Everything confirmed earlier was intact, and nothing of the failed write remained. Freeing space made writes work again. Chromium compresses stored values, so tests and estimates must use incompressible data                                                                                                           |
| Two tabs appending while both compact                                                                            | No write lost (600 of 600), no duplicates. Overlapping readwrite transactions run one at a time, so a compaction that reads, merges and deletes **exactly the keys it read, in one transaction** is safe without a lock. y-indexeddb's two-transaction compaction is the unsafe pattern this avoids                                                                                              |
| Deletion and sign-out                                                                                            | Deleting the database makes other tabs' connections close first (`blocked` never fired with our connections). A raw connection that ignores `versionchange` blocks deletion until it closes; this is reported. A late write from a closed connection fails `closed` and **recreates nothing**                                                                                                    |
| Browser clears site data while the page is open (CDP `Storage.clearDataForOrigin`)                               | Our connection got an unexpected close. Later writes fail `closed`; the database is gone and is not recreated                                                                                                                                                                                                                                                                                    |
| Partial or failed upgrade                                                                                        | An upgrade that throws leaves the old version and its data untouched. Older code meeting a newer database gets `version`                                                                                                                                                                                                                                                                         |
| Durability cost (Edge, 300-byte writes, sequential, median of 3 after warm-up)                                   | `relaxed` 0.8–2.5 ms per transaction, `strict` 1.4–4.2 ms (four runs; a first run without warm-up, 18 and 3.6 ms, is discarded)                                                                                                                                                                                                                                                                  |
| Load cost (1 000 rows)                                                                                           | 1 MB in 38–85 ms, 5 MB in 87–238 ms, 20 MB in 389–734 ms (five runs)                                                                                                                                                                                                                                                                                                                             |
| Yjs 13.6.33                                                                                                      | Stored updates restore an identical document. Re-applying stored, merged or server state emits nothing. `Y.mergeUpdates` is valid compaction. `Y.snapshotContainsUpdate` against the last server acknowledgement tells confirmed from pending, including on merged state                                                                                                                         |
| Hocuspocus provider 4.10.0 and server                                                                            | A restored document syncs through the state-vector exchange (sync step 1/2) the provider runs on connect. Pending offline edits reach the server as the client's **sync step 2**, which the collab server handles exactly like an update (`wire.ts` `isDocumentWrite`: lease re-check, 1 MiB limit, `validateUpdate`; dropped for read-only connections). Local data cannot bypass server checks |

**Spike fixes and additions:**

- The first quota test used zero-filled data, which Chromium compressed, so quota was never
  reached; it now writes random bytes.
- The first renderer-crash test waited on a CDP call that never returns; it now waits for the
  page's `crash` event.
- The confirmed-compaction crash case was added afterwards.

**Not reproduced, recorded:** once, in a full run right after two browser crashes, a page
operation failed with IndexedDB `UnknownError` ("Internal error"). It did not recur in 3 more
full runs and 4 runs of the compaction tests alone. Consequences for M1:

- `UnknownError` maps to `unavailable`, which is retryable and reported.
- No error, on open or otherwise, ever triggers automatic deletion of local data.

**Decisions taken from M0 (within 6.1):**

1. Own store confirmed (6.1). Every critical requirement is met by `idb.ts` and the
   transaction pattern:
   - nothing is reported stored before `complete`;
   - compaction deletes only rows it read and merged in the same transaction;
   - failures are surfaced;
   - cleanup cannot race writes (transaction serialization);
   - closed connections never recreate data.
2. Writes that make an edit count as "stored on this device" use `durability: 'strict'`. It
   costs a few milliseconds and is the browser's strongest promise. Neither mode protects
   against disk failure or browser eviction, and no such claim is made.
3. Compaction is one transaction that rewrites exactly the keys it read. A Web Lock is not
   needed for correctness; M5 may add one only to avoid redundant work.
4. Stored bytes are copied into a fresh `Uint8Array` on read. Under jsdom, `fake-indexeddb`
   returns typed arrays from another realm. Yjs reads them, but equality checks and
   `instanceof` do not.

**Limits, stated plainly:** IndexedDB data is lost if the disk fails, if the user clears site
data, or if the browser evicts it. In Safari, script-written storage can be evicted after 7
days without use. The app can only detect and report the loss, and it does not claim otherwise.
The spike ran on Chromium-based Edge only: Firefox and Safari were not tested here (§8).

### M1 — Local store and user isolation (done)

**Files.**

- New:
  - `apps/web/src/lib/local/user-store.ts`, `local-data.ts`;
  - tests: `user-store.test.ts`, `local-data.test.ts`, `auth-lifecycle.test.tsx`.
- Changed:
  - `idb.ts`: `runTransaction` passes a `guard` for request callbacks, so an exception in one
    aborts the transaction and is reported with its cause (it found a real ordering bug in
    compaction);
  - `lib/auth/auth-context.tsx`, `components/app/user-menu.tsx`.

**Database design** (one database per user, `syncspace-local:<userId>`, version 1, migrations
in an ordered list that is never edited):

| Store     | Key               | Holds                                                                                                                                                |
| --------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `meta`    | `key`             | `owner {userId, createdAt}`, checked on every open; `state {lastOpenedAt, deleting}`                                                                 |
| `docs`    | `docId`           | `{workspaceId, ack (base64 v1 snapshot of the last persisted acknowledgement), ackAt, unsynced, rows, bytes, createdAt, updatedAt, openedAt, state}` |
| `updates` | auto, index `doc` | `{docId, update (Yjs update bytes), local, at}`                                                                                                      |

**Isolation guarantees, as built:**

1. **A different database for each user.** There is no API that reads across users. A
   database whose owner record names someone else, or no one, is refused (`corrupt`) and kept.
   It is never deleted automatically.
2. **One open store per tab, the signed-in user's.** It is closed synchronously when:
   - the user changes (another account signs in, in this tab or another);
   - the session ends (token cleared: expiry, revocation, failed refresh);
   - a sign-out happens here or in another tab (broadcast, then `versionchange` when the
     database is deleted).

   After closing, every operation fails `closed`. Since the pre-review audit, the store layer
   also refuses to open any user but the signed-in one (see "Pre-review audit").

3. **Creation is guarded.** A store is created only for the authenticated user while `ss_csrf`
   exists, re-checked inside the creating upgrade, and only if this tab's generation has not
   changed. A late or stale open after a sign-out cannot recreate a store. An aborted creation
   leaves no database behind.
4. **Sign-out deletes the user's store**, idempotently:
   - **with unsynced changes:** only when the user confirmed "Sign out anyway". Otherwise
     (switching account from an invitation) it is kept, closed, for its owner;
   - **unreadable store:** kept and reported, never deleted blindly;
   - **another tab holding it** past 5 s: the store is marked `deleting`, the deletion finishes
     once that tab lets go, and the next open or sweep finishes it. A marked store is never
     reused.
5. **Retention (6.5), swept at each sign-in:**
   - other users' stores unopened for 30 days are deleted;
   - those with unsynced changes are kept up to 90 days (M3: kept until their owner decides);
   - the sweep reads only their state and `unsynced` flags, never content;
   - without `indexedDB.databases()`, nothing is swept.
6. **Backend authorization is unchanged.** Nothing local is trusted by the server.

**Security and data-integrity review (M1):**

- No content, titles or ids are logged; errors log only the operation and error kind.
- Isolation is not just frontend filtering: separate databases, owner checks, closed handles and
  the creation guard.
- Accepted limits:
  - Database names contain user ids (not secret), and anyone with access to the browser profile
    can list them.
  - Anyone with the OS account and developer tools can read local data, as with any web app
    (§6.1). Decision 6.9 rules out application-level encryption.
  - A session that ends without a sign-out (expiry, a password reset elsewhere) keeps the store,
    closed, until its owner signs in again or retention removes it. This is needed to recover
    unsynced changes.

**Tests:** 69 in `apps/web/src/lib/local`, all on fake-indexeddb:

| File                      | Tests | Covers                                                                                                                                                                                                                                                                                                       |
| ------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `idb.test.ts`             | 20    | the transaction layer                                                                                                                                                                                                                                                                                        |
| `user-store.test.ts`      | 22    | creation refused, owner checks, round trip, acknowledgements (incl. deletions and a concurrent append), quota failure leaves nothing, corrupt rows, closed handles, deletion from another tab, compaction, two tabs, page deletion, state, upgrades (step, failure, newer version, old connection)           |
| `local-data.test.ts`      | 18    | cookie-guarded creation, account switching, in-flight open closed on switch, unavailable IndexedDB, forged owner, sign-out (idempotent, unsynced kept/discarded, other tabs closed and their late writes failing, no recreation after sign-out, blocked deletion, marked store, unreadable store), retention |
| `auth-lifecycle.test.tsx` | 9     | the real AuthProvider and UserMenu: menu sign-out with and without unsynced changes, cancel, unconfirmed sign-out, broadcast sign-out, session end, account switch, retention at sign-in                                                                                                                     |

Mutation check: removing any one of the creation guard, the unsynced check at sign-out, the
synchronous close, the owner check, the acknowledgement recompute, the unsynced check on page
deletion, the read-keys-only compaction or the `deleting` marker makes tests fail.

Full web suite: 354/354. Typecheck, ESLint and Prettier pass.

### M2 — The editor stores and recovers through the local store (done)

**Files.**

- New:
  - `apps/web/src/lib/local/doc-persistence.ts`: one page's link between its Yjs document and the
    user's store;
  - tests: `doc-persistence.test.ts`, `lib/collab/session-local.test.ts`,
    `e2e/tests/local-persistence.spec.ts`.
- Changed:
  - `lib/local/user-store.ts`: `loadDoc` also returns the changes made on this device;
    `setAside(docId)` moves a page's rows and record to `<docId>#set-aside:<time>` (state
    `quarantined`, unsynced), in one strict transaction;
  - `lib/collab/session.ts`, `ack-tracker.ts`, `save-status.ts`;
  - `components/editor/save-indicator.tsx`, `document-editor.tsx`.

**How it works.**

1. **Storing.** Every Yjs update is queued and written in order, merged per batch, in one strict
   transaction with the page record. That includes the server's updates, so a reload can show
   the page. A change made here counts as stored only once its transaction has completed.
   - A failed write keeps the updates in memory and says so (`failed`, with the error kind). It
     is retried after 5 s, except on a closed store, which happens after sign-out.
   - Compaction runs after 200 rows.
2. **Recovering.** Before the provider attaches, the stored copy is read and applied with its own
   origin:
   - the acknowledgement tracker does not count it as new;
   - stored changes that the stored acknowledgement does not cover go back into the tracker as
     pending, so "Saved" waits for the server again;
   - only then does the provider attach. The sync exchange (client sync step 2, validated by the
     server like any update) sends the server only what it lacks, so nothing is sent twice. A
     large page is not re-sent whole either, which would trip the 1 MiB limit.

   If reading takes over 5 s, the page connects without the copy and does not apply it in this
   session: applying it after attaching would send it all as one change. It stays stored for the
   next load. The restored content shows read-only until the server's copy arrives. The page
   itself is reached only after the backend's document API has authorized it in this load: M2
   has no offline start.

3. **Acknowledgements.** Each `persisted` acknowledgement is recorded with the page; the latest
   one wins. `unsynced` is recomputed (M1).
4. **When the server ends the page:**
   - **lost access** (`access-revoked`, `not-found`, `document-deleted`): the copy is deleted.
     If it holds unacknowledged changes, it is set aside instead (plan §3.5: never deleted
     silently). Either way the next load starts from the server, and nothing set aside is ever
     sent again;
   - **`too-large`, `invalid-content`:** set aside (decision 6.6). Queued updates are written
     first;
   - **signed out:** kept for its owner.

   Pages set aside count as unsynced, so the sign-out warning sees them. They are kept up to 90
   days (6.5). Reading them is M4.

5. **Leaving the page.** The "leave page?" prompt appears only while some waiting change is not
   stored on this device. Without IndexedDB, or after a failed write, it behaves as before.

**Statuses.** Two independent dimensions:

- `data-status` (server, unchanged values, so existing tests and behaviour hold);
- `data-local`: `off` (no IndexedDB), `none` (nothing waiting), `saving`, `stored`, `failed`.

| Requirement           | Shown                                                                                                                                   |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Saving locally        | "Offline · saving on this device…" / "Reconnecting · saving on this device…" (`data-local="saving"`)                                    |
| Stored on this device | "Offline · stored on this device", "Reconnecting · stored on this device", "Connecting · stored on this device" (`data-local="stored"`) |
| Syncing with server   | "Syncing…" (was "Saving…")                                                                                                              |
| Saved to server       | "Saved": only when every change is covered by a `persisted` acknowledgement, whatever the device says                                   |
| Offline               | "Offline …"                                                                                                                             |
| Storage failed        | "Storage failed" (danger tone); detail says why (for example "storage on this device is full") and to keep the tab open                 |
| Sync failed           | "Sync failed" (was "Not saved"); detail says whether the changes are stored on this device                                              |

**Security and data-integrity review (M2):**

- **Server pipeline unchanged.** Restored changes reach the server only through the
  collaboration protocol: lease re-check, 1 MiB limit, content validation, read-only drop. No
  backend, API or migration change.
- **No false states.**
  - "Stored on this device" requires every local change's transaction to have completed.
  - "Saved" still requires the server's acknowledgement.
  - A failed or impossible write shows "Storage failed".
- **Nothing is lost silently.**
  - A failed write keeps the change in memory and retries.
  - Unacknowledged changes are never deleted on lost access, only set aside.
  - A copy that arrives too late is kept for the next load.
- **No resurrection.** A page set aside is never restored or sent again. Lost access removes the
  copy from where the page loads.
- **Isolation (M1) unchanged.** The page writes only to the signed-in user's store. After sign-out
  its writes fail as `closed` and recreate nothing.
- **Logging.** Only the operation and error kind are logged, never content or ids.
- **Accepted limits:**
  - A page set aside after lost access keeps all its stored rows, the content the user could
    already read included, not only the refused text. It is kept on the device that showed it,
    for its owner, until M4 reduces it to the refused text with a panel to read and dismiss it.
    Until then nothing in the UI shows it. Retention (90 days) removes it, and so does a
    sign-out the user confirmed after the unsynced-changes warning.
  - Downgraded to read-only with unsynced changes: the server drops them (unchanged) and the page
    shows "Sync failed" after 15 s. The copy is not set aside in M2, because an acknowledgement
    sent on connect could still cover it (M4).
  - A copy that always takes over 5 s to read is never applied (it is kept). Load timings from
    M0 put 20 MB at under 1 s.
  - Restored content merges with the server's state as Yjs does. A server-side restore of an
    older version does not remove it (version history is not in M0–M2).
  - Several tabs on one page each store what they see; rows are duplicated and compaction merges
    them. Sync between tabs is not built (out of scope).
- **Not claimed:** protection against disk failure or browser eviction. A store cleared by the
  browser is just absent; the page loads from the server.

**Tests (M2):** 34 new web tests, all on fake-indexeddb, and 7 new browser tests.

| File                                  | Tests          | Covers                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `doc-persistence.test.ts`             | 16             | storing (local vs server updates, updates before the store opens, no store, store failing to open, compaction), write failure kept and retried, closed store not retried, restore (own origin, unacknowledged changes, all saved, nothing stored, too late, read failure), lost access (saved copy deleted; unsynced set aside, queued changes included), refusal set aside, acknowledgements |
| `session-local.test.ts`               | 13             | the real `CollabSession`: stored is never saved, saved only after acknowledgement, storage failure shown, no IndexedDB as before, restore before attaching with changes pending, saved page restores clean, slow copy skipped and kept, lost access (deleted / set aside), too large set aside, signed out kept, leave-page prompt                                                            |
| `save-status.test.ts`                 | +4             | `deriveLocal`; "Saved" never derived from the device                                                                                                                                                                                                                                                                                                                                          |
| `editor.test.tsx`                     | +1 (1 changed) | indicator labels and `data-local`; "Saving…" became "Syncing…"                                                                                                                                                                                                                                                                                                                                |
| `e2e/tests/local-persistence.spec.ts` | 7              | reload with the collaboration server cut (edits restored, read-only until the server answers, then saved once); tab closed and reopened; browser restart (persistent profile, remember-me); sign-out deletes the store and the next account sees none of it; sign-out with unsynced edits asks first; storage failure shown and the server still saves; lost access deletes the copy          |

The storage-failure browser test injects `QuotaExceededError` into the object store's writes:
Chromium did not refuse small writes under an overridden quota. The real quota was reached in the
M0 spike.

Mutation check: breaking any one of these 9 rules makes tests fail:

- restore before attach;
- restored updates not counted as new;
- a late copy not applied;
- "stored" only after the write completes;
- the leave-page prompt;
- unsynced changes kept on lost access;
- set aside on refusal;
- acknowledgements recorded;
- queued updates written once the store opens.

**Full suites at the end of M2 (2026-12-21, this machine, Edge 160):**

| Suite                                                 | Result                                                                                                                                                                                                                                                            |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Web (Vitest)                                          | 388/388, 50 files; typecheck clean; production build ok                                                                                                                                                                                                           |
| ESLint, Prettier, e2e typecheck                       | clean                                                                                                                                                                                                                                                             |
| Backend `mvnw verify`                                 | 480/480, 0 skipped                                                                                                                                                                                                                                                |
| Collab unit                                           | 408/408; typecheck clean; coverage gate passed (100 % statements 1680/1680, branches 929/929, functions, lines)                                                                                                                                                   |
| Collab integration                                    | 140/141 in the full run. The failure was "2,000 small updates keep the stored log bounded by compaction": 65.2 s against its 60 s budget, while browser tests ran on the same machine. Rerun alone: 3/3 for that file (37.1 s). No collab code changed in Phase 6 |
| Collab load smoke                                     | passed: all 19 scenarios ran; the 12 that check convergence converged; none reported missing or unacknowledged edits                                                                                                                                              |
| E2E (Playwright, Edge, full suite, production builds) | 86/86 (79 existing + 7 new), none skipped, retried or flaky, 20.5 min                                                                                                                                                                                             |

### Pre-review audit (before the PR)

The four commits (`6736337` plan, `506fb46` M0, `3b88ca5` M1, `80940ec` M2) were reviewed against
this plan for correctness, security and data loss before the branch was pushed. The plan commit
is identical to the approved planning branch (`93c165f`). The branch is based on `origin/main`
`44058b3`. It changes nothing in `backend`, `apps/collab` or `packages`.

**Gaps found and fixed (one commit after M2):**

1. **Identity was not enforced in the store layer** (plan §4 M1, test "opening user B's store
   while A is signed in is refused"). `localData.storeFor(B)` closed A's store and opened B's,
   provided some session cookie existed. Only the signed-in user's own page called it, so no
   path exposed data, but isolation depended on the UI calling correctly.
   - Now the auth layer sets the signed-in user synchronously where the session changes
     (`setSignedIn`): on sign-in, restore, token loss, broadcast sign-out and sign-out.
   - `storeFor` rejects (`closed`) for anyone else.
   - The creation check also requires the requested user to be the signed-in one.
   - Another user signing in closes the open store at once.

   Two new tests.

2. **Unreadable stored rows** (plan §4 M2 failure scenario: "store corrupt for one page → that
   page loads from the server, local copy quarantined"). Restore applied the readable rows and
   skipped the rest, which could show a page missing changes; compaction then stalled on it. Now
   nothing is applied, the whole copy is set aside (nothing deleted), and the page loads from the
   server. One new test.
3. **No property test** (plan §4 M2 acceptance: "Saved never shown without a server
   acknowledgement covering every local change (property test over random sequences)").
   - Added in `session-local.test.ts`: 25 seeded sequences of 30 steps over a real
     `CollabSession` and a model server, mixing edits, deletions, deliveries, latest and stale
     acknowledgements, disconnects and reloads.
   - After every step: "Saved" implies the server holds exactly the page's text and nothing is
     pending.
   - Counters show the property is exercised: "Saved", reloads, stale acknowledgements and
     restored pending changes all occur.
   - A tracker that clears changes without checking the acknowledgement fails it on seed 1.

**Deviations from the plan's M1–M2 text, left as they are (for the owner):**

- **Status names.** The owner's M2 brief listed seven states, and they are implemented under
  those names (§10 M2). The plan's `sync-pending` is "Connecting/Syncing · stored on this device";
  its `local-unavailable` is "Storage failed".
- **No "Restored N unsynced changes" notice.** The indicator says the changes are stored on this
  device and still waiting.
- **No `quota.ts`.** `storage.estimate()` and `navigator.storage.persist()` are not called.
  `persist()` can prompt in Firefox, so whether and when to ask is a product decision. Without it,
  browsers may evict the store under storage pressure, and Safari after 7 days unused. Nothing
  claims otherwise.
- **`lastVerifiedAt` not stored.** It belongs to revalidation in M3.
- **File names differ** (`idb.ts`, `user-store.ts`, `local-data.ts`, `doc-persistence.ts` instead
  of `db.ts`, `doc-store.ts`, `meta.ts`, `identity.ts`). The responsibilities are the same.
- **Compaction without a Web Lock.** M0 decided this (§10 M0, item 3).

**The collab integration failure in the M2 run, investigated.**

- **What happened.** In the full run (19:53:23–20:06:18), "2,000 small updates keep the stored
  log bounded by compaction" took 65.2 s and failed its 60 s budget. Its other assertions
  (content, log bound, compactions, snapshot) passed. The other 140 tests passed.
- **The test.** It types 2,000 one-character updates and waits for the server's
  `persisted` acknowledgement after every second one, with a 5 ms persistence debounce: about
  1,000 sequential write round trips to Postgres. Its time is dominated by database latency, so
  it tracks machine load.
- **Load at the time.** Phase 4 recorded 31 s for it (PROGRESS, Phase 4 M8). During that run,
  this session started a 5-minute Playwright run (production servers, Edge) after 19:52:53. The
  overlap with the run is certain; with this test specifically it is likely but not provable,
  because Vitest does not timestamp files.
- **Not caused by Phase 6.** Phase 6 changes no code that the collab server or its tests run.
- **Reruns.**
  - Right after the M2 suites, alone: 3/3, 37.1 s.
  - Full integration suite on a quiet machine (20:46:42, 491 s): **141/141**; this test took
    31.4 s.
  - Three more runs of the file alone: 31.3 s, 31.2 s and 31.3 s, each 3/3.

  Times on a quiet machine match the Phase 4 baseline (31 s), with about 29 s of margin.

- **Status.** The initial failure stands as recorded in §10 M2. This test's budget has little
  margin on a shared machine. Widening it is not proposed here (it would weaken a test).

**Suites after the audit fixes (2026-12-21, Edge 160):**

| Suite                                      | Result                                                                                                                       |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| Web (Vitest)                               | 392/392, 50 files (4 new: identity 2, unreadable rows 1, property 1); typecheck, ESLint, Prettier clean; production build ok |
| E2E (full suite, fresh web build)          | 86/86, 16.2 min, none skipped, retried or flaky                                                                              |
| Collab integration (full, quiet machine)   | 141/141                                                                                                                      |
| Backend, collab unit, coverage, load smoke | not rerun: no backend, collab or shared code changed since the M2 run (480/480; 408/408; 100 %; passed)                      |

### M3 — Offline while the app is open, identity, account switching, session expiry

The owner's M3 brief (2026-12-23) covers offline behaviour **while the app is already open**. Two
points differ from §4 M3 and §9, both agreed with the owner:

- "Offline start of a cached page" stays with M7 (service worker). It is **deferred, not passed**.
- Decision 6.5: another user's store with unsynced changes is **never** deleted by age (was: after
  90 days). Only its owner can give those changes up.

**What was built** (web client only; no backend, collab, API, migration or dependency change):

1. **Connectivity** (`lib/net/connectivity.ts`): `online`, `offline`, `verifying`.
   - Offline is immediate: the browser's event, or a request that could not reach the server.
   - Online again only after the health endpoint answers **and** the server confirmed the session.
   - While offline the only request is that health probe (no credentials), and only if the browser
     reports a network. The API client refuses authenticated calls. Queries wait. Mutations are never
     parked, so none can run later under another user.
2. **Interface:** the banner "Offline: not verified". Actions that need the server stay visible,
   do nothing and say why (`ServerButton`, `ServerMenuItem`, `ConfirmDialog`). Uploads by paste, drop
   or picker are refused. The page title is read-only. A failed refetch no longer closes an open
   editor; only a refusal (4xx) does. Links to routes this tab never opened are stopped and explained.
3. **One tab, one user** (`lib/auth/token-store.ts`, `session.ts`, `lib/api/client.ts`):
   - The access token is bound to its user. A refresh that answers for another account ends this
     tab's session ("switched"); that token is never used.
   - Answers, and the later steps of an upload, are dropped once the session changed.
   - The query cache is emptied at the moment the session ends.
   - A `CollabSession` belongs to one user and never gets another user's token.
4. **Expiry:** when the session cookies are gone, the app locks in place: no content on screen, store
   closed, edits kept. Sign-in opens once back online. The same user's edits then come back and sync.
5. **Edits not stored yet when the session ends:** the last write starts before the store closes.
   What still can't be stored is held in the tab's memory for that user only
   (`lib/local/held-edits.ts`), with a warning before the tab closes, and returned at their sign-in.
6. **Signing out offline** always asks, deletes this device's copy and makes this browser unable to
   restore the session, even after a reload.

**Gaps found in the existing code and closed here:**

- a refresh could give a tab showing user A the token of user B, and A's page could then sync as B;
- an upload finishing after a user change was confirmed as the new user;
- late answers could land in the next user's cache;
- edits queued for IndexedDB, or that had failed to store, were lost when the session ended;
- a sign-out that could not reach the server was undone by a reload;
- a sign-out in one tab left the token in memory in the others.

**Limits:**

- The server's session outlives an offline sign-out until it expires or is ended elsewhere: the
  HttpOnly cookie can't be removed by script.
- Edits held only in memory are lost if the tab is closed despite the warning.
- An offline device keeps showing a page whose access was revoked until it reconnects (decision 6.4).
- A page reopened offline is read-only until the server answers (as in M2). The page that was open
  stays editable.
- If the backend is down but the web app is up, its proxy answers 500, which is an answer: the
  banner does not appear because of it. Edits are still stored and reported truthfully.
- Reloading or starting offline is M7; reading pages set aside is M4.

**Tests added:** 36 web tests (identity, connectivity, held edits, collaboration session identity, the
offline interface, upload identity) and 6 browser tests (`e2e/tests/offline.spec.ts`). Breaking each of
12 safety rules in turn makes a test fail (checked); one of them needed a new test first. One M1 test
changed with the owner's retention decision. One M2 test polls more often: it took 13 s of its 15 s
limit before M3 as well, and its assertions are unchanged.

**Suites** (Windows, Edge, 2026-12-23 to 2026-12-29):

| Suite                             | Result                                                                    |
| --------------------------------- | ------------------------------------------------------------------------- |
| Web (Vitest)                      | 428/428, 55 files; typecheck, ESLint, Prettier clean; production build ok |
| Shared                            | 124/124                                                                   |
| Backend (`./mvnw verify`)         | 477/477, none skipped                                                     |
| Collab unit                       | 418/419, then 419/419 on the rerun and 419/419 in the coverage gate       |
| Collab integration                | 145/145; load smoke completed                                             |
| E2E (full suite, fresh web build) | 92/92, 15.1 min, none skipped or retried                                  |

- **Collab unit failure:** `recovery.test.ts` E6 expected two instances to still differ after a short
  wait, but they had already converged. M3 changes no collab code. It looks timing-related; the
  cause was not investigated.
- **Earlier E2E run, interrupted:** the PC slept during it (30 min, then 11 h) and two editor tests
  failed around those gaps. Both pass in the full run above.

### M4 — Revoked access and refused edits

**What was built** (web client only; no backend, collab server, API, migration or dependency
change; the collab server gained one test):

1. **What counts as lost access.** Two things only:
   - the collaboration server closing the page with `access-revoked`, `not-found` or
     `document-deleted`;
   - the API answering 404 with `DOCUMENT_NOT_FOUND` or `WORKSPACE_NOT_FOUND`.

   No answer, any other error, a 404 without those codes, or an ended session deletes nothing.

2. **Asking the server** (`lib/local/revalidate.ts`, `use-revalidation.ts`): at start, each time the
   app is back online with its session confirmed, and when the API says a page or workspace is gone.
   - Every page with a local copy is asked about, one tab at a time. One `WORKSPACE_NOT_FOUND`
     covers all pages of that workspace.
   - Open pages are left to their own connection.
   - An answer is dropped if the session changed, or if the copy was stored to since.
   - What could not be asked is retried after 30 s, doubling to 5 min.
3. **Setting edits aside** (`LocalUserStore.refuse`): in one transaction the page's copy is deleted,
   the user's own unsaved changes are kept apart, and which changes were refused is recorded.
   - Kept: those changes, the user's text in page order, title, workspace, reason and time. The rest
     of the page is **not** kept. This closes the M2 limit where whole pages stayed; older whole
     copies are reduced when the server says the page is gone.
   - When only some edits are refused, unrelated edits from another tab stay and are sent.
   - If this device can't store them, they stay in the tab's memory for that user, with a warning
     before the tab closes.
4. **View only.** The server answers each write it drops with "not applied". That answer, with edits
   waiting, is the refusal; no timer is involved. Edits the server already had are not refused.
5. **Never sent again.** A session whose edits were refused never reconnects. Before every handshake
   a session checks whether its unsaved edits were refused before, in any tab. That record outlives
   the content, so it also holds after the user deleted it, and when access is given back.
6. **Recovery panel** (`components/recovery/`): a notice in the app while anything is set aside, and
   a panel to read, copy and (after confirming) delete it. The page itself shows refused edits in a
   marked box instead of the editor, with "Open the current page". Text is shown as plain text.
7. **Retention.**
   - 30 days: other users' stores, only without unsynced changes. The 90-day rule was already
     removed in M3. Set-aside edits count as unsynced: no age deletes them.
   - Checking and marking a store for deletion are now one transaction. Before, a store its owner
     had just opened or written to in another tab could be deleted.

**Not done here:** decision 6.4's 30-day limit on showing an unverified copy. It matters once the
app can start offline, so it belongs to M7, with `lastVerifiedAt`.

**Limits:**

- An offline device keeps a revoked page until it reconnects.
- Deletions and formatting among refused edits are reported, not shown: without the page there is
  nothing to show them on. Images and files are named, not kept.
- The recovered text of a paragraph edited in the middle is a fragment: the text around it is not
  kept.
- If the record of refused edits can't be read (a failing disk), unsaved edits wait unsent instead of
  syncing: see "Fail closed" below.
- If the device can store nothing at all, refused edits are lost when the tab closes despite the
  warning.
- A copy compacted before M4 without any acknowledgement can't tell the user's text from the page's:
  all of it is then kept as theirs.
- Another tab's edits typed on top of refused ones are set aside with them.

**Tests added:** 57 web tests, 5 browser tests (`e2e/tests/refused-edits.spec.ts`) and 1 collab
integration test (a stale client replaying old updates after revocation: refused, nothing stored).
Breaking each of 18 safety rules in turn makes a test fail; two needed sharper tests first. No
existing test was changed.

**Suites** (Windows, Edge, 2026-12-29):

| Suite                        | Result                                                                    |
| ---------------------------- | ------------------------------------------------------------------------- |
| Web (Vitest)                 | 485/485, 60 files; typecheck, ESLint, Prettier clean; production build ok |
| Shared                       | 124/124                                                                   |
| Backend (`./mvnw verify`)    | 477/477, 0 skipped                                                        |
| Collab unit                  | 419/419                                                                   |
| Collab fan-out coverage gate | 419/419; 100 % of statements, branches, functions and lines               |
| Collab integration           | 145/146, then 146/146 on a full rerun (see below)                         |
| Load smoke                   | completed                                                                 |
| E2E                          | 97/97, 15.9 min, none skipped, failed or retried                          |

**The integration failure in the first run** is a timing gap in a Phase 5 test (`fanout.test.ts`,
"a schema-invalid update signed with the key", V6), in code M4 doesn't touch. The test counts the
stored rows once instance A has saved, but instance B saves its own copy of the same valid text on
its own timer, and that row can land after the count. Delaying B's timer in a throwaway copy of the
test reproduces the failure; both rows then hold only the valid text, and the invalid content is not
stored. The test is unchanged: fixing it is for the owner to decide.

**Found by CI after that** (run #38, one new M4 test): whether another tab had stored to a page while
the server was asked was judged by a timestamp, so a change in the same millisecond went unnoticed.
The page's copy could then be deleted without asking again; unsaved edits were still set aside. The
test's fake clock never reached the store, which hid this locally. Now the keys of the stored rows
are compared: the database never uses one twice, so no clock or size matters. Tests cover the same
millisecond, a clock set back, equal size, and two tabs at once. Web tests afterwards: 491/491.

**Fail closed when the record can't be read** (approved by the owner on 2026-12-30; a separate change
after M4). Until then an unreadable record counted as "nothing was refused", so another tab could
send refused edits once edit access was back. Now:

- Before every handshake, unsaved edits are sent only if the record was read and doesn't hold them. An
  error, no answer within 3 s, or a store that was closed and can't be opened again is not a yes.
- The read is tried 3 times. Then the page disconnects, turns read-only and says so, with the text to
  copy. It tries again every 15 s, when back online, and on request, and goes on by itself once the
  record can be read. There is no "send anyway".
- The user can set the edits aside instead (reason `unverified`) and open the current page. If they
  can't be stored either, they stay in the tab and the page opens without this device's copy.
- Edits kept in the tab from an ended session wait for the store too. Before, they were sent unchecked
  when the store took more than 5 s to open.
- Not held back: pages without unsaved edits; devices that store nothing; and, while the store can't
  be opened, edits that provably never reached it (typed in this session, or in one that ended with
  every write failing), because no other tab can have had them. The browser suite found that last
  case: without it, a full disk and an expired session would have broken the M3 guarantee that such
  edits sync after signing in again.

The cost: on a device whose storage fails, unsaved edits wait for the user.
