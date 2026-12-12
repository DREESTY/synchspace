import type {
  beforeHandleAwarenessPayload,
  Extension,
  onDisconnectPayload,
} from '@hocuspocus/server';
import { sessionOf, type RoomSession } from './access-control.js';

/** Fields a client may publish in its presence state; everything else is dropped. */
const COLOR = /^#[0-9a-f]{6}$/i;

/**
 * Presence (Yjs awareness) that other people can trust.
 *
 * A client publishes its cursor and a colour. Who it is comes from the server: every state is
 * stamped with the connection's verified user id (`user.id`), whatever the client wrote there, and
 * the web app shows the name and avatar it already has for that id. So nobody can appear under
 * someone else's name, and display names never travel through the document channel.
 *
 * A Yjs client id belongs to the first connection that uses it in a room: another connection can
 * neither overwrite nor remove that presence. States carry only `user` and `cursor`.
 *
 * Read-only connections (VIEW, COMMENT) keep their presence: readers show up as present.
 */
export class Presence implements Extension {
  readonly priority = 900;
  /** Room name → Yjs client id → the session that owns it. */
  private readonly owners = new Map<string, Map<number, RoomSession>>();

  async beforeHandleAwareness(data: beforeHandleAwarenessPayload): Promise<void> {
    const s = sessionOf(data.context);
    if (!s) return; // server-internal
    const room = this.room(data.documentName);

    for (const [clientId, state] of [...data.states]) {
      const owner = room.get(clientId);
      if (owner && owner !== s && !owner.closed) {
        data.states.delete(clientId);
        continue;
      }
      room.set(clientId, s);
      data.states.set(clientId, stamp(s, state));
    }
    for (const clientId of [...data.removedClients]) {
      const owner = room.get(clientId);
      if (owner && owner !== s && !owner.closed) data.removedClients.delete(clientId);
      else room.delete(clientId);
    }
  }

  async onDisconnect(data: onDisconnectPayload): Promise<void> {
    const s = sessionOf(data.context);
    const room = this.owners.get(data.documentName);
    if (!s || !room) return;
    for (const [clientId, owner] of room) if (owner === s) room.delete(clientId);
    if (room.size === 0) this.owners.delete(data.documentName);
  }

  private room(name: string): Map<number, RoomSession> {
    let room = this.owners.get(name);
    if (!room) {
      room = new Map();
      this.owners.set(name, room);
    }
    return room;
  }
}

function stamp(s: RoomSession, state: Record<string, unknown>): Record<string, unknown> {
  const claimed = state.user as { color?: unknown } | undefined;
  const color =
    typeof claimed?.color === 'string' && COLOR.test(claimed.color) ? claimed.color : undefined;
  return {
    user: { id: s.userId, ...(color ? { color } : {}) },
    ...(isCursor(state.cursor) ? { cursor: state.cursor } : {}),
  };
}

/** The Collaboration Caret extension's cursor: two relative positions (plain JSON) or null. */
function isCursor(value: unknown): boolean {
  if (value === null) return true;
  if (typeof value !== 'object' || value === undefined) return false;
  const c = value as Record<string, unknown>;
  const keys = Object.keys(c);
  return (
    keys.length === 2 &&
    keys.includes('anchor') &&
    keys.includes('head') &&
    JSON.stringify(c).length <= 1024
  );
}
