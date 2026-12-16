import { createHmac, timingSafeEqual } from 'node:crypto';
import { parseRoomName } from '../rooms.js';
import { type FanoutKey, KEY_ID_BYTES, type Keyring } from './keys.js';

/**
 * The fan-out envelope, v1 (Phase 5 M2b; docs/PHASE_5_FANOUT_SPEC_DRAFT.md §2).
 *
 * Every message between collab instances is one binary envelope (big-endian):
 *
 * | offset | size | field                                                     |
 * |--------|------|-----------------------------------------------------------|
 * | 0      | 4    | magic `SSFO`                                              |
 * | 4      | 1    | version (1)                                               |
 * | 5      | 1    | type                                                      |
 * | 6      | 2    | flags (0)                                                 |
 * | 8      | 8    | key id                                                    |
 * | 16     | 16   | sender id (random per process start)                      |
 * | 32     | 8    | seq (u64, 1.., per sender, ≤ 2^53−1)                      |
 * | 40     | 8    | sentAt (u64, Unix ms, ≤ 2^53−1)                           |
 * | 48     | 2    | room length (1–128; 0 on the control channel)             |
 * | 50     | n    | room (UTF-8)                                              |
 * | …      | 4    | payload length                                            |
 * | …      | m    | payload                                                   |
 * | end−32 | 32   | HMAC-SHA256                                               |
 *
 * The MAC covers a domain tag, the Redis channel and every byte before it, so a message can't be
 * moved to another channel. {@link openEnvelope} checks, in this order and without ever throwing:
 * size, structure, version and type, the payload size for the type, key, MAC (constant time),
 * then the room against the channel. Replay and freshness are {@link ReplayGuard}'s (replay.ts); the payload's
 * own format is payloads.ts's.
 */

export const MAGIC = Buffer.from('SSFO', 'ascii');
export const VERSION = 1;
export const MAC_BYTES = 32;
export const SENDER_ID_BYTES = 16;
export const MAX_ROOM_BYTES = 128;
const HEADER_BYTES = 50;
/** Header + room length prefix … payload length + MAC, without room and payload. */
export const FIXED_OVERHEAD = HEADER_BYTES + 4 + MAC_BYTES;

export const MessageType = {
  UPDATE: 1,
  SYNC_REQUEST: 2,
  SYNC_REPLY: 3,
  AWARENESS: 4,
  AWARENESS_QUERY: 5,
  HEARTBEAT: 16,
  INSTANCE_LEAVING: 17,
} as const;
export type MessageType = (typeof MessageType)[keyof typeof MessageType];

const DOCUMENT_TYPES: ReadonlySet<number> = new Set([1, 2, 3, 4, 5]);
const CONTROL_TYPES: ReadonlySet<number> = new Set([16, 17]);

export const CHANNEL_PREFIX = 'syncspace:collab:fanout:v1:';
export const CONTROL_CHANNEL = `${CHANNEL_PREFIX}_control`;
const DOMAIN = Buffer.from('SSFO/v1\0', 'ascii');

/** The Redis channel of a document room. */
export function channelFor(room: string): string {
  return CHANNEL_PREFIX + room;
}

export interface Limits {
  /** Largest `UPDATE` payload: the client update limit (COLLAB_MAX_UPDATE_BYTES). */
  maxUpdateBytes: number;
  /** Largest `SYNC_REPLY` diff: the document limit (COLLAB_MAX_DOCUMENT_BYTES). */
  maxDocumentBytes: number;
}

export const STATE_VECTOR_LIMIT = 64 * 1024;
export const AWARENESS_LIMIT = 64 * 1024;
const CONTROL_LIMIT = 4 * 1024;

/** Largest payload of each type, given the configured limits (§2.4). */
export function payloadLimit(type: MessageType, limits: Limits): number {
  switch (type) {
    case MessageType.UPDATE:
      return limits.maxUpdateBytes;
    case MessageType.SYNC_REQUEST:
      return 4 + STATE_VECTOR_LIMIT;
    case MessageType.SYNC_REPLY:
      return SENDER_ID_BYTES + 4 + limits.maxDocumentBytes + 4 + STATE_VECTOR_LIMIT;
    case MessageType.AWARENESS:
      return AWARENESS_LIMIT;
    case MessageType.AWARENESS_QUERY:
    case MessageType.INSTANCE_LEAVING:
      return 0;
    case MessageType.HEARTBEAT:
      return CONTROL_LIMIT;
  }
}

/** Largest whole envelope: checked first, before anything is parsed or hashed. */
export function envelopeLimit(limits: Limits): number {
  return FIXED_OVERHEAD + MAX_ROOM_BYTES + payloadLimit(MessageType.SYNC_REPLY, limits);
}

export interface Envelope {
  type: MessageType;
  keyId: Buffer;
  senderId: Buffer;
  seq: number;
  sentAt: number;
  /** The room, or '' for a control message. */
  room: string;
  payload: Buffer;
}

export type Rejection =
  | 'oversize'
  | 'malformed'
  | 'unsupported-version'
  | 'unsupported-type'
  | 'unknown-key'
  | 'bad-mac'
  | 'wrong-room';

export type Opened = { ok: true; envelope: Envelope } | { ok: false; reason: Rejection };

export interface SealInput {
  type: MessageType;
  senderId: Uint8Array;
  seq: number;
  sentAt: number;
  room: string;
  payload: Uint8Array;
}

/**
 * Builds and signs an envelope with `key` for `channel`. Throws on a caller error (wrong channel
 * for the type, room not canonical, payload over its limit, ids out of range): those are bugs, not
 * input from the network.
 */
export function sealEnvelope(
  input: SealInput,
  key: FanoutKey,
  channel: string,
  limits: Limits,
): Buffer {
  const { type, senderId, seq, sentAt, room, payload } = input;
  if (!DOCUMENT_TYPES.has(type) && !CONTROL_TYPES.has(type)) throw new Error('unknown type');
  if (senderId.length !== SENDER_ID_BYTES) throw new Error('sender id must be 16 bytes');
  if (!Number.isSafeInteger(seq) || seq < 1) throw new Error('seq out of range');
  if (!Number.isSafeInteger(sentAt) || sentAt < 0) throw new Error('sentAt out of range');
  if (channelError(type, room, channel)) throw new Error('room does not match the channel');
  if (payload.length > payloadLimit(type, limits)) throw new Error('payload over its limit');
  const roomBytes = Buffer.from(room, 'utf8');
  const size = FIXED_OVERHEAD + roomBytes.length + payload.length;
  const out = Buffer.alloc(size);
  MAGIC.copy(out, 0);
  out.writeUInt8(VERSION, 4);
  out.writeUInt8(type, 5);
  out.writeUInt16BE(0, 6);
  key.id.copy(out, 8);
  Buffer.from(senderId).copy(out, 16);
  out.writeBigUInt64BE(BigInt(seq), 32);
  out.writeBigUInt64BE(BigInt(sentAt), 40);
  out.writeUInt16BE(roomBytes.length, 48);
  roomBytes.copy(out, HEADER_BYTES);
  let o = HEADER_BYTES + roomBytes.length;
  out.writeUInt32BE(payload.length, o);
  o += 4;
  Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).copy(out, o);
  mac(key, channel, out.subarray(0, size - MAC_BYTES)).copy(out, size - MAC_BYTES);
  return out;
}

function mac(key: FanoutKey, channel: string, signed: Uint8Array): Buffer {
  return createHmac('sha256', key.macKey)
    .update(DOMAIN)
    .update(Buffer.from(channel, 'utf8'))
    .update(Buffer.of(0))
    .update(signed)
    .digest();
}

/** Whether `room` is what a message of `type` may carry on `channel` (null) or not. */
function channelError(type: number, room: string, channel: string): 'wrong-room' | null {
  if (CONTROL_TYPES.has(type))
    return channel === CONTROL_CHANNEL && room === '' ? null : 'wrong-room';
  if (room === '' || channel !== channelFor(room)) return 'wrong-room';
  return parseRoomName(room) ? null : 'wrong-room';
}

// fatal: invalid UTF-8 is refused; ignoreBOM: a leading BOM is kept (and the room then fails to
// parse) rather than silently dropped, so exactly one byte string names a room.
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * Checks and opens one message received on `channel`. Never throws: anything unexpected is
 * `malformed`. A message is returned only if its MAC verifies with a key of `keyring`.
 */
export function openEnvelope(
  message: Uint8Array,
  channel: string,
  keyring: Keyring,
  limits: Limits,
): Opened {
  try {
    return open(message, channel, keyring, limits);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
}

/**
 * {@link openEnvelope} without its safety net. Every check above is explicit, so this is not
 * expected to throw either; the fuzz tests call it directly to prove that, rather than relying on
 * the catch-all.
 */
export function openEnvelopeUnguarded(
  message: Uint8Array,
  channel: string,
  keyring: Keyring,
  limits: Limits,
): Opened {
  return open(message, channel, keyring, limits);
}

function open(message: Uint8Array, channel: string, keyring: Keyring, limits: Limits): Opened {
  // 1. Size, before anything else.
  if (message.length > envelopeLimit(limits)) return { ok: false, reason: 'oversize' };
  if (message.length < FIXED_OVERHEAD) return { ok: false, reason: 'malformed' };
  const b = Buffer.from(message.buffer, message.byteOffset, message.byteLength);

  // 2. Fixed header: magic, version, type, flags.
  if (!b.subarray(0, 4).equals(MAGIC)) return { ok: false, reason: 'malformed' };
  if (b.readUInt8(4) !== VERSION) return { ok: false, reason: 'unsupported-version' };
  const type = b.readUInt8(5);
  if (!DOCUMENT_TYPES.has(type) && !CONTROL_TYPES.has(type)) {
    return { ok: false, reason: 'unsupported-type' };
  }
  if (b.readUInt16BE(6) !== 0) return { ok: false, reason: 'malformed' };

  // Lengths must add up exactly before the MAC can be located.
  const roomLen = b.readUInt16BE(48);
  if (roomLen > MAX_ROOM_BYTES) return { ok: false, reason: 'malformed' };
  const payloadAt = HEADER_BYTES + roomLen + 4;
  if (payloadAt + MAC_BYTES > b.length) return { ok: false, reason: 'malformed' };
  const payloadLen = b.readUInt32BE(HEADER_BYTES + roomLen);
  if (payloadAt + payloadLen + MAC_BYTES !== b.length) return { ok: false, reason: 'malformed' };
  // The type's own limit is structural too: no MAC is computed over an oversized payload.
  if (payloadLen > payloadLimit(type as MessageType, limits)) {
    return { ok: false, reason: 'oversize' };
  }

  // 3. Key.
  const keyId = b.subarray(8, 8 + KEY_ID_BYTES);
  const key = keyring.get(keyId);
  if (!key) return { ok: false, reason: 'unknown-key' };

  // 4. MAC, constant time (both sides are exactly 32 bytes).
  const signedEnd = b.length - MAC_BYTES;
  const expected = mac(key, channel, b.subarray(0, signedEnd));
  if (!timingSafeEqual(expected, b.subarray(signedEnd))) return { ok: false, reason: 'bad-mac' };

  // Authenticated from here on: the fields can be read as the sender wrote them.
  const seq = b.readBigUInt64BE(32);
  const sentAt = b.readBigUInt64BE(40);
  if (seq < 1n || seq > MAX_SAFE || sentAt > MAX_SAFE) return { ok: false, reason: 'malformed' };
  let room: string;
  try {
    room = utf8.decode(b.subarray(HEADER_BYTES, HEADER_BYTES + roomLen));
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  const roomError = channelError(type, room, channel);
  if (roomError) return { ok: false, reason: roomError };
  return {
    ok: true,
    envelope: {
      type: type as MessageType,
      keyId: Buffer.from(keyId),
      senderId: Buffer.from(b.subarray(16, 32)),
      seq: Number(seq),
      sentAt: Number(sentAt),
      room,
      payload: Buffer.from(b.subarray(payloadAt, payloadAt + payloadLen)),
    },
  };
}
