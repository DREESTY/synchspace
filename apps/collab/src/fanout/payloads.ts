import * as Y from 'yjs';
import {
  AWARENESS_LIMIT,
  type Envelope,
  type Limits,
  MessageType,
  SENDER_ID_BYTES,
  STATE_VECTOR_LIMIT,
} from './envelope.js';
import { KEY_ID_BYTES, MAX_ACCEPTED_KEYS } from './keys.js';

/**
 * Payloads of the fan-out message types (Phase 5 M2b; docs/PHASE_5_FANOUT_SPEC_DRAFT.md §2.3).
 * Lengths are explicit u32 (big-endian) prefixes; every decoder consumes its payload exactly,
 * bounds-checks every read and never throws. Decoding says only that a payload is well-formed:
 * whether its content may be applied (content rules, awareness rules) is decided by the caller.
 *
 * | type             | payload                                                         |
 * |------------------|-----------------------------------------------------------------|
 * | UPDATE           | a Yjs update (v1), non-empty                                    |
 * | SYNC_REQUEST     | u32 n, state vector (n bytes, canonical)                        |
 * | SYNC_REPLY       | target sender id (16), u32 n, diff (n > 0), u32 m, state vector |
 * |                  | (m bytes, canonical; m = 0 means "nothing more to send back")   |
 * | AWARENESS        | a y-protocols awareness update, non-empty                       |
 * | AWARENESS_QUERY  | empty                                                           |
 * | HEARTBEAT        | u8 count (1–3), count × 8-byte key ids accepted by the sender   |
 * | INSTANCE_LEAVING | empty                                                           |
 */

export type Payload =
  | { type: typeof MessageType.UPDATE; update: Buffer }
  | { type: typeof MessageType.SYNC_REQUEST; stateVector: Buffer }
  | { type: typeof MessageType.SYNC_REPLY; target: Buffer; diff: Buffer; stateVector: Buffer }
  | { type: typeof MessageType.AWARENESS; update: Buffer }
  | { type: typeof MessageType.AWARENESS_QUERY }
  | { type: typeof MessageType.HEARTBEAT; acceptedKeyIds: Buffer[] }
  | { type: typeof MessageType.INSTANCE_LEAVING };

export type Decoded = { ok: true; payload: Payload } | { ok: false; reason: 'malformed' };

const MALFORMED = { ok: false, reason: 'malformed' } as const;

function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}

export function encodeSyncRequest(stateVector: Uint8Array): Buffer {
  return Buffer.concat([u32(stateVector.length), stateVector]);
}

export function encodeSyncReply(
  target: Uint8Array,
  diff: Uint8Array,
  stateVector: Uint8Array,
): Buffer {
  if (target.length !== SENDER_ID_BYTES) throw new Error('target must be a 16-byte sender id');
  return Buffer.concat([target, u32(diff.length), diff, u32(stateVector.length), stateVector]);
}

export function encodeHeartbeat(acceptedKeyIds: Uint8Array[]): Buffer {
  if (acceptedKeyIds.length < 1 || acceptedKeyIds.length > MAX_ACCEPTED_KEYS + 1) {
    throw new Error('a heartbeat lists 1–3 key ids');
  }
  if (acceptedKeyIds.some((id) => id.length !== KEY_ID_BYTES))
    throw new Error('key ids are 8 bytes');
  return Buffer.concat([Buffer.of(acceptedKeyIds.length), ...acceptedKeyIds]);
}

/** A bounds-checked reader over one payload. */
class Reader {
  private at = 0;
  constructor(private readonly b: Buffer) {}

  bytes(n: number): Buffer | null {
    if (n < 0 || this.at + n > this.b.length) return null;
    const out = this.b.subarray(this.at, this.at + n);
    this.at += n;
    return out;
  }

  u32(): number | null {
    const raw = this.bytes(4);
    return raw ? raw.readUInt32BE(0) : null;
  }

  /** u32 length, then that many bytes, at most `max`. */
  sized(max: number): Buffer | null {
    const n = this.u32();
    if (n === null || n > max) return null;
    return this.bytes(n);
  }

  get done(): boolean {
    return this.at === this.b.length;
  }
}

/**
 * Whether `bytes` is a state vector in its one canonical encoding (what `Y.encodeStateVector`
 * writes): no trailing bytes, no over-long integers.
 */
function canonicalStateVector(bytes: Buffer): boolean {
  try {
    const decoded = Y.decodeStateVector(bytes);
    return Buffer.from(Y.encodeStateVector(decoded)).equals(bytes);
  } catch {
    return false;
  }
}

/** Decodes an opened envelope's payload, by type. Never throws. */
export function decodePayload(envelope: Envelope, limits: Limits): Decoded {
  try {
    return decode(envelope, limits);
  } catch {
    return MALFORMED;
  }
}

/** {@link decodePayload} without its catch-all: for the fuzz tests (see openEnvelopeUnguarded). */
export function decodePayloadUnguarded(envelope: Envelope, limits: Limits): Decoded {
  return decode(envelope, limits);
}

function decode({ type, payload }: Envelope, limits: Limits): Decoded {
  switch (type) {
    case MessageType.UPDATE:
      if (payload.length === 0 || payload.length > limits.maxUpdateBytes) return MALFORMED;
      return { ok: true, payload: { type, update: payload } };

    case MessageType.SYNC_REQUEST: {
      const r = new Reader(payload);
      const sv = r.sized(STATE_VECTOR_LIMIT);
      if (!sv || !r.done || !canonicalStateVector(sv)) return MALFORMED;
      return { ok: true, payload: { type, stateVector: sv } };
    }

    case MessageType.SYNC_REPLY: {
      const r = new Reader(payload);
      const target = r.bytes(SENDER_ID_BYTES);
      const diff = r.sized(limits.maxDocumentBytes);
      const sv = r.sized(STATE_VECTOR_LIMIT);
      if (!target || !diff || diff.length === 0 || !sv || !r.done) return MALFORMED;
      if (sv.length > 0 && !canonicalStateVector(sv)) return MALFORMED;
      return { ok: true, payload: { type, target, diff, stateVector: sv } };
    }

    case MessageType.AWARENESS:
      if (payload.length === 0 || payload.length > AWARENESS_LIMIT) return MALFORMED;
      return { ok: true, payload: { type, update: payload } };

    case MessageType.AWARENESS_QUERY:
    case MessageType.INSTANCE_LEAVING:
      return payload.length === 0 ? { ok: true, payload: { type } } : MALFORMED;

    case MessageType.HEARTBEAT: {
      const r = new Reader(payload);
      const count = r.bytes(1)?.readUInt8(0);
      if (count === undefined || count < 1 || count > MAX_ACCEPTED_KEYS + 1) return MALFORMED;
      const ids: Buffer[] = [];
      for (let i = 0; i < count; i++) {
        const id = r.bytes(KEY_ID_BYTES);
        if (!id) return MALFORMED;
        ids.push(id);
      }
      if (!r.done) return MALFORMED;
      return { ok: true, payload: { type, acceptedKeyIds: ids } };
    }
  }
}
