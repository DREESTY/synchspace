import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { isCaretCursor, isPresenceColor } from '@syncspace/shared';

/**
 * Presence received from other instances (Phase 5 M2c; docs/PHASE_5_FANOUT_SPEC_DRAFT.md §4.4).
 *
 * The sending instance's Presence extension stamped every state with its connection's verified
 * user id and kept only `user` and `cursor`. A receiver checks that shape again, entry by entry,
 * and drops anything else, so a peer (or a fan-out key holder) can't push states the web app
 * doesn't expect. Whether an entry may be applied at all (who owns its client id) is the fan-out
 * extension's decision.
 */

export interface AwarenessEntry {
  clientId: number;
  clock: number;
  /** null: the client's presence is removed. */
  state: Record<string, unknown> | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ENTRIES = 256;

/** Decodes a y-protocols awareness update. Null if it is not exactly one well-formed update. */
export function decodeAwareness(update: Uint8Array): AwarenessEntry[] | null {
  try {
    const d = decoding.createDecoder(update);
    const count = decoding.readVarUint(d);
    if (count > MAX_ENTRIES) return null;
    const entries: AwarenessEntry[] = [];
    for (let i = 0; i < count; i++) {
      const clientId = decoding.readVarUint(d);
      const clock = decoding.readVarUint(d);
      const raw: unknown = JSON.parse(decoding.readVarString(d));
      if (raw !== null && (typeof raw !== 'object' || Array.isArray(raw))) return null;
      entries.push({ clientId, clock, state: raw as Record<string, unknown> | null });
    }
    if (decoding.hasContent(d)) return null;
    return entries;
  } catch {
    return null;
  }
}

export function encodeAwareness(entries: AwarenessEntry[]): Uint8Array {
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, entries.length);
  for (const entry of entries) {
    encoding.writeVarUint(e, entry.clientId);
    encoding.writeVarUint(e, entry.clock);
    encoding.writeVarString(e, JSON.stringify(entry.state));
  }
  return encoding.toUint8Array(e);
}

/**
 * Whether a remote state is what a peer's Presence produces: `user` with a UUID `id` and at most a
 * known colour, and at most a well-formed caret cursor. Nothing else.
 */
export function isStampedState(state: Record<string, unknown>): boolean {
  for (const key of Object.keys(state)) if (key !== 'user' && key !== 'cursor') return false;
  const user = state.user;
  if (typeof user !== 'object' || user === null || Array.isArray(user)) return false;
  const u = user as Record<string, unknown>;
  for (const key of Object.keys(u)) if (key !== 'id' && key !== 'color') return false;
  if (typeof u.id !== 'string' || !UUID.test(u.id)) return false;
  if ('color' in u && !isPresenceColor(u.color)) return false;
  if ('cursor' in state && !isCaretCursor(state.cursor)) return false;
  return true;
}
