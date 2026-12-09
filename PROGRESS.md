# SyncSpace — Project Progress

_Last updated: 2026-12-10_

## Milestones
| Phase | Status |
|---|---|
| 0 Architecture & planning | ✅ Plan written — **awaiting owner approval** |
| 1 Foundation | ⏳ Pending |
| 2 Authentication | ⏳ Pending |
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

## Implemented features
None yet (folder skeleton only).

## Test results
None yet — no code exists.

## Outstanding issues / blockers
1. **Build environment:** the current cloud workspace blocks Maven Central and Docker Hub. Java backend and Docker stack cannot be compiled/run here. Needs owner decision (see Phase 0 checkpoint).
2. No GitHub remote configured yet.

## Architecture decisions
See `docs/ARCHITECTURE.md` §9. Deviations from the original brief:
- y-indexeddb (not Dexie) for Yjs document state; Dexie for metadata/outbox.
- SSE (not Spring WebSocket/STOMP) for notification push.
- Next.js `/api` rewrite proxy so refresh cookies are first-party.
- Revisions stored as full state + ProseMirror JSON; diffs computed on JSON, not Yjs snapshots.

## Open questions for the owner
1. Where to build (this workspace with allowlisted hosts vs. local machine).
2. Private-doc visibility for workspace OWNER/ADMIN (proposed: no read access; may delete/transfer, audited).
3. Hosting budget for Phase 11.

## Next steps
Phase 1 — monorepo foundation, three services with health endpoints, Flyway V1, Compose, CI.
