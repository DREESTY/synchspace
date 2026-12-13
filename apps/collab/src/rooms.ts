/** A document room: `ws:{workspaceId}:doc:{documentId}`, both canonical lower-case UUIDs. */
export interface Room {
  workspaceId: string;
  documentId: string;
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const ROOM = new RegExp(`^ws:(${UUID}):doc:(${UUID})$`);

/**
 * Parses a room name, or null. Only the canonical spelling is accepted: one document must never
 * be loaded under two names (two in-memory copies would each persist and broadcast on their own).
 */
export function parseRoomName(name: string): Room | null {
  const m = ROOM.exec(name);
  return m ? { workspaceId: m[1]!, documentId: m[2]! } : null;
}

export function roomName(workspaceId: string, documentId: string): string {
  return `ws:${workspaceId}:doc:${documentId}`;
}
