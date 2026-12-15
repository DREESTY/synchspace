import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { type Envelope, MessageType } from '../../src/fanout/envelope.js';
import {
  decodePayload,
  encodeHeartbeat,
  encodeSyncReply,
  encodeSyncRequest,
} from '../../src/fanout/payloads.js';
import { LIMITS, ROOM } from './support.js';

function env(type: MessageType, payload: Buffer): Envelope {
  return {
    type,
    keyId: Buffer.alloc(8),
    senderId: Buffer.alloc(16, 1),
    seq: 1,
    sentAt: 0,
    room: type >= 16 ? '' : ROOM,
    payload,
  };
}

function stateVector(): Buffer {
  const d = new Y.Doc();
  d.getText('t').insert(0, 'abc');
  const e = new Y.Doc();
  e.getText('t').insert(0, 'x');
  Y.applyUpdate(d, Y.encodeStateAsUpdate(e));
  return Buffer.from(Y.encodeStateVector(d));
}

const decode = (type: MessageType, payload: Buffer) => decodePayload(env(type, payload), LIMITS);

describe('fan-out payloads (M2b)', () => {
  it('UPDATE and AWARENESS: non-empty bytes within their limits', () => {
    expect(decode(MessageType.UPDATE, Buffer.of(1))).toEqual({
      ok: true,
      payload: { type: MessageType.UPDATE, update: Buffer.of(1) },
    });
    expect(decode(MessageType.UPDATE, Buffer.alloc(0)).ok).toBe(false);
    expect(decode(MessageType.UPDATE, Buffer.alloc(LIMITS.maxUpdateBytes + 1)).ok).toBe(false);
    expect(decode(MessageType.AWARENESS, Buffer.of(1)).ok).toBe(true);
    expect(decode(MessageType.AWARENESS, Buffer.alloc(0)).ok).toBe(false);
    expect(decode(MessageType.AWARENESS, Buffer.alloc(64 * 1024 + 1)).ok).toBe(false);
  });

  it('SYNC_REQUEST: one canonical state vector, nothing more', () => {
    const sv = stateVector();
    expect(decode(MessageType.SYNC_REQUEST, encodeSyncRequest(sv))).toEqual({
      ok: true,
      payload: { type: MessageType.SYNC_REQUEST, stateVector: sv },
    });
    const empty = Buffer.from(Y.encodeStateVector(new Y.Doc()));
    expect(decode(MessageType.SYNC_REQUEST, encodeSyncRequest(empty)).ok).toBe(true);
    // Trailing bytes after the vector, inside it, or a non-canonical (over-long) integer.
    expect(
      decode(MessageType.SYNC_REQUEST, Buffer.concat([encodeSyncRequest(sv), Buffer.of(0)])).ok,
    ).toBe(false);
    expect(
      decode(MessageType.SYNC_REQUEST, encodeSyncRequest(Buffer.concat([sv, Buffer.of(0)]))).ok,
    ).toBe(false);
    expect(decode(MessageType.SYNC_REQUEST, encodeSyncRequest(Buffer.of(0x80, 0x00))).ok).toBe(
      false,
    );
    expect(decode(MessageType.SYNC_REQUEST, encodeSyncRequest(Buffer.of(0x05))).ok).toBe(false);
    expect(decode(MessageType.SYNC_REQUEST, Buffer.of(0, 0, 0)).ok).toBe(false);
    const tooLong = Buffer.alloc(4);
    tooLong.writeUInt32BE(64 * 1024 + 1);
    expect(decode(MessageType.SYNC_REQUEST, tooLong).ok).toBe(false);
  });

  it('SYNC_REPLY: target, non-empty diff, optional canonical state vector', () => {
    const target = Buffer.alloc(16, 9);
    const sv = stateVector();
    const ok = decode(MessageType.SYNC_REPLY, encodeSyncReply(target, Buffer.of(1, 2), sv));
    expect(ok).toEqual({
      ok: true,
      payload: { type: MessageType.SYNC_REPLY, target, diff: Buffer.of(1, 2), stateVector: sv },
    });
    expect(
      decode(MessageType.SYNC_REPLY, encodeSyncReply(target, Buffer.of(1), Buffer.alloc(0))).ok,
    ).toBe(true);
    expect(decode(MessageType.SYNC_REPLY, encodeSyncReply(target, Buffer.alloc(0), sv)).ok).toBe(
      false,
    );
    expect(
      decode(MessageType.SYNC_REPLY, encodeSyncReply(target, Buffer.of(1), Buffer.of(7))).ok,
    ).toBe(false);
    const whole = encodeSyncReply(target, Buffer.of(1), sv);
    expect(decode(MessageType.SYNC_REPLY, whole.subarray(0, whole.length - 1)).ok).toBe(false);
    expect(decode(MessageType.SYNC_REPLY, Buffer.concat([whole, Buffer.of(0)])).ok).toBe(false);
    expect(decode(MessageType.SYNC_REPLY, target.subarray(0, 10)).ok).toBe(false);
    const bigDiff = Buffer.concat([target, Buffer.alloc(4)]);
    bigDiff.writeUInt32BE(LIMITS.maxDocumentBytes + 1, 16);
    expect(decode(MessageType.SYNC_REPLY, bigDiff).ok).toBe(false);
    expect(() => encodeSyncReply(Buffer.alloc(15), Buffer.of(1), sv)).toThrow(/16-byte/);
  });

  it('AWARENESS_QUERY and INSTANCE_LEAVING: empty only', () => {
    expect(decode(MessageType.AWARENESS_QUERY, Buffer.alloc(0))).toEqual({
      ok: true,
      payload: { type: MessageType.AWARENESS_QUERY },
    });
    expect(decode(MessageType.INSTANCE_LEAVING, Buffer.alloc(0)).ok).toBe(true);
    expect(decode(MessageType.AWARENESS_QUERY, Buffer.of(0)).ok).toBe(false);
    expect(decode(MessageType.INSTANCE_LEAVING, Buffer.of(0)).ok).toBe(false);
  });

  it('HEARTBEAT: 1–3 key ids of 8 bytes, exact length', () => {
    const ids = [Buffer.alloc(8, 1), Buffer.alloc(8, 2)];
    expect(decode(MessageType.HEARTBEAT, encodeHeartbeat(ids))).toEqual({
      ok: true,
      payload: { type: MessageType.HEARTBEAT, acceptedKeyIds: ids },
    });
    expect(decode(MessageType.HEARTBEAT, Buffer.of(0)).ok).toBe(false);
    expect(decode(MessageType.HEARTBEAT, Buffer.concat([Buffer.of(4), Buffer.alloc(32)])).ok).toBe(
      false,
    );
    expect(decode(MessageType.HEARTBEAT, Buffer.concat([Buffer.of(2), Buffer.alloc(15)])).ok).toBe(
      false,
    );
    expect(decode(MessageType.HEARTBEAT, Buffer.concat([Buffer.of(1), Buffer.alloc(9)])).ok).toBe(
      false,
    );
    expect(decode(MessageType.HEARTBEAT, Buffer.alloc(0)).ok).toBe(false);
    expect(() => encodeHeartbeat([])).toThrow();
    expect(() =>
      encodeHeartbeat([Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8)]),
    ).toThrow();
    expect(() => encodeHeartbeat([Buffer.alloc(7)])).toThrow(/8 bytes/);
  });
});

describe('safety nets', () => {
  it('decodePayload turns an unexpected exception into malformed (never throws)', () => {
    const broken = {
      ...env(MessageType.UPDATE, Buffer.of(1)),
      payload: null,
    } as unknown as Envelope;
    expect(decodePayload(broken, LIMITS)).toEqual({ ok: false, reason: 'malformed' });
  });
});
