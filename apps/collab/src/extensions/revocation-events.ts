import { z } from 'zod';

/** Redis channel the backend publishes on, after commit (backend RevocationPublisher). */
export const REVOCATION_CHANNEL = 'collab:revocations';

const id = z.string().min(1);

/** What may have lost access. An event carries no decision: the backend is asked again. */
export const RevocationEvent = z.discriminatedUnion('scope', [
  z.object({ scope: z.literal('DOCUMENT'), workspaceId: id, documentIds: z.array(id) }),
  z.object({ scope: z.literal('GRANT'), workspaceId: id, documentId: id, userId: id }),
  z.object({ scope: z.literal('MEMBER'), workspaceId: id, userId: id }),
  z.object({ scope: z.literal('WORKSPACE'), workspaceId: id }),
  z.object({ scope: z.literal('SESSION'), userId: id, sessionId: id }),
  z.object({ scope: z.literal('USER'), userId: id }),
  // Liveness of the channel (backend RevocationHeartbeat, every second): not a revocation. A new
  // `instance` or a changed `failures` count means events may have been lost.
  z.object({
    scope: z.literal('HEARTBEAT'),
    instance: id,
    failures: z.number().int().nonnegative(),
  }),
]);
export type RevocationEvent = z.infer<typeof RevocationEvent>;

export interface SessionKeys {
  userId: string;
  sessionId: string;
  workspaceId: string;
  documentId: string;
}

/** Whether an event may affect this connection. */
export function affects(e: RevocationEvent, s: SessionKeys): boolean {
  switch (e.scope) {
    case 'DOCUMENT':
      return e.documentIds.includes(s.documentId);
    case 'GRANT':
      return e.documentId === s.documentId && e.userId === s.userId;
    case 'MEMBER':
      return e.workspaceId === s.workspaceId && e.userId === s.userId;
    case 'WORKSPACE':
      return e.workspaceId === s.workspaceId;
    case 'SESSION':
      return e.userId === s.userId && e.sessionId === s.sessionId;
    case 'USER':
      return e.userId === s.userId;
    case 'HEARTBEAT':
      return false;
  }
}

/** Parses a channel message; null if it isn't a known event (the caller then re-checks everything). */
export function parseRevocationEvent(message: string): RevocationEvent | null {
  try {
    const parsed = RevocationEvent.safeParse(JSON.parse(message));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
