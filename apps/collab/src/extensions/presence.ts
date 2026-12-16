import type {
  beforeHandleAwarenessPayload,
  Extension,
  onDisconnectPayload,
} from '@hocuspocus/server';
import { isCaretCursor, isPresenceColor } from '@syncspace/shared';
import { sessionOf, type RoomSession } from './access-control.js';

/**
 * Yjs client ids one connection may hold in a room. A tab uses one; a few allow for a document
 * re-created in the same connection. More would let one person flood everyone with carets.
 */
export const MAX_CLIENTS_PER_CONNECTION = 4;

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
      if (owner !== s && this.held(room, s) >= MAX_CLIENTS_PER_CONNECTION) {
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

  /** Whether a live local connection owns this Yjs client id in the room (fan-out, M2c). */
  owns(documentName: string, clientId: number): boolean {
    const owner = this.owners.get(documentName)?.get(clientId);
    return owner !== undefined && !owner.closed;
  }

  /** The client ids live local connections own in the room. */
  ownedClients(documentName: string): number[] {
    const room = this.owners.get(documentName);
    if (!room) return [];
    return [...room].filter(([, owner]) => !owner.closed).map(([clientId]) => clientId);
  }

  async onDisconnect(data: onDisconnectPayload): Promise<void> {
    const s = sessionOf(data.context);
    const room = this.owners.get(data.documentName);
    if (!s || !room) return;
    for (const [clientId, owner] of room) if (owner === s) room.delete(clientId);
    if (room.size === 0) this.owners.delete(data.documentName);
  }

  private held(room: Map<number, RoomSession>, s: RoomSession): number {
    let n = 0;
    for (const owner of room.values()) if (owner === s) n++;
    return n;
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
  const color = isPresenceColor(claimed?.color) ? claimed.color : undefined;
  return {
    user: { id: s.userId, ...(color ? { color } : {}) },
    ...(isCaretCursor(state.cursor) ? { cursor: state.cursor } : {}),
  };
}
