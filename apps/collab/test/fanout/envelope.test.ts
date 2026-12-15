import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CONTROL_CHANNEL,
  channelFor,
  envelopeLimit,
  FIXED_OVERHEAD,
  MAC_BYTES,
  MessageType,
  openEnvelope,
  type SealInput,
  sealEnvelope,
} from '../../src/fanout/envelope.js';
import { FanoutKey, Keyring } from '../../src/fanout/keys.js';
import { encodeHeartbeat } from '../../src/fanout/payloads.js';
import { keyring, LIMITS, OTHER_ROOM, PROD_LIMITS, ROOM, secret } from './support.js';

const SENDER = Buffer.alloc(16, 0xab);

function input(overrides: Partial<SealInput> = {}): SealInput {
  return {
    type: MessageType.UPDATE,
    senderId: SENDER,
    seq: 7,
    sentAt: 1_765_800_000_000,
    room: ROOM,
    payload: Buffer.from([1, 2, 3]),
    ...overrides,
  };
}

/** Re-signs bytes as a key holder would: a valid MAC over arbitrary fields. */
function resign(bytes: Buffer, key: FanoutKey, channel: string): Buffer {
  const out = Buffer.from(bytes);
  const end = out.length - MAC_BYTES;
  createHmac('sha256', key.macKey)
    .update(Buffer.from('SSFO/v1\0', 'ascii'))
    .update(Buffer.from(channel, 'utf8'))
    .update(Buffer.of(0))
    .update(out.subarray(0, end))
    .digest()
    .copy(out, end);
  return out;
}

const SEQUENTIAL = Buffer.from(Array.from({ length: 32 }, (_, i) => i));

describe('fan-out envelope (M2b)', () => {
  it('round-trips every field', () => {
    const ring = keyring();
    const sealed = sealEnvelope(input(), ring.active, channelFor(ROOM), LIMITS);
    const opened = openEnvelope(sealed, channelFor(ROOM), ring, LIMITS);
    expect(opened).toEqual({
      ok: true,
      envelope: {
        type: MessageType.UPDATE,
        keyId: ring.active.id,
        senderId: SENDER,
        seq: 7,
        sentAt: 1_765_800_000_000,
        room: ROOM,
        payload: Buffer.from([1, 2, 3]),
      },
    });
    expect(sealed.length).toBe(FIXED_OVERHEAD + Buffer.byteLength(ROOM) + 3);
  });

  it('known-answer vector: the v1 byte layout and MAC (frozen)', () => {
    const key = FanoutKey.derive(SEQUENTIAL);
    const sealed = sealEnvelope(input(), key, channelFor(ROOM), LIMITS);
    expect(sealed.toString('hex')).toBe(
      '5353464f010100006b078ec20eeec7c9abababababababababababababababab00000000000000070000019b21e1ba00005077733a30303030303030302d303030302d343030302d383030302d3030303030303030303030313a646f633a30303030303030302d303030302d343030302d383030302d30303030303030303030303200000003010203da709b9045420a383dd6b10441fa477e0b5f93ab4b20edc936ca2a093914e134',
    );
    // The MAC is HMAC-SHA256(key, "SSFO/v1\0" ‖ channel ‖ 0x00 ‖ everything before it).
    expect(resign(sealed, key, channelFor(ROOM))).toEqual(sealed);
  });

  it('accepts a message signed with any key of the ring; refuses other keys', () => {
    const old = secret();
    const next = secret();
    const receiver = Keyring.of(next, [old]);
    const fromOld = sealEnvelope(input(), Keyring.of(old).active, channelFor(ROOM), LIMITS);
    expect(openEnvelope(fromOld, channelFor(ROOM), receiver, LIMITS).ok).toBe(true);
    const stranger = sealEnvelope(input(), keyring().active, channelFor(ROOM), LIMITS);
    expect(openEnvelope(stranger, channelFor(ROOM), receiver, LIMITS)).toEqual({
      ok: false,
      reason: 'unknown-key',
    });
  });

  it('a key id copied from a real key does not help without the key (bad-mac)', () => {
    const ring = keyring();
    const forged = sealEnvelope(input(), keyring().active, channelFor(ROOM), LIMITS);
    ring.active.id.copy(forged, 8);
    expect(openEnvelope(forged, channelFor(ROOM), ring, LIMITS)).toEqual({
      ok: false,
      reason: 'bad-mac',
    });
  });

  it('binds the channel: a valid message moved to another document channel is refused', () => {
    const ring = keyring();
    const sealed = sealEnvelope(input(), ring.active, channelFor(ROOM), LIMITS);
    expect(openEnvelope(sealed, channelFor(OTHER_ROOM), ring, LIMITS)).toEqual({
      ok: false,
      reason: 'bad-mac',
    });
    // Re-signed for the other channel by a key holder, the room inside still has to match.
    const moved = resign(sealed, ring.active, channelFor(OTHER_ROOM));
    expect(openEnvelope(moved, channelFor(OTHER_ROOM), ring, LIMITS)).toEqual({
      ok: false,
      reason: 'wrong-room',
    });
  });

  it('every single-bit change anywhere is refused', () => {
    const ring = keyring();
    const sealed = sealEnvelope(input(), ring.active, channelFor(ROOM), LIMITS);
    for (let i = 0; i < sealed.length; i++) {
      for (let bit = 0; bit < 8; bit++) {
        const copy = Buffer.from(sealed);
        copy[i]! ^= 1 << bit;
        expect(openEnvelope(copy, channelFor(ROOM), ring, LIMITS).ok, `byte ${i} bit ${bit}`).toBe(
          false,
        );
      }
    }
  });

  it('truncation and extension are refused', () => {
    const ring = keyring();
    const sealed = sealEnvelope(input(), ring.active, channelFor(ROOM), LIMITS);
    for (let n = 0; n < sealed.length; n++) {
      expect(openEnvelope(sealed.subarray(0, n), channelFor(ROOM), ring, LIMITS).ok).toBe(false);
    }
    expect(
      openEnvelope(Buffer.concat([sealed, Buffer.of(0)]), channelFor(ROOM), ring, LIMITS),
    ).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });

  describe('refusal reasons, in pipeline order', () => {
    const ring = keyring();
    const ch = channelFor(ROOM);
    const good = () => sealEnvelope(input(), ring.active, ch, LIMITS);
    const reason = (b: Buffer) => {
      const r = openEnvelope(b, ch, ring, LIMITS);
      return r.ok ? 'ok' : r.reason;
    };

    it('oversize: larger than the envelope limit, before anything is parsed', () => {
      const huge = Buffer.alloc(envelopeLimit(LIMITS) + 1, 0x41);
      expect(reason(huge)).toBe('oversize');
    });

    it('oversize: a payload over its type limit is refused before the MAC', () => {
      const big = Buffer.alloc(LIMITS.maxUpdateBytes + 1, 1);
      const sealed = sealEnvelope(
        input({ type: MessageType.SYNC_REPLY, payload: big }),
        ring.active,
        ch,
        LIMITS,
      );
      sealed.writeUInt8(MessageType.UPDATE, 5); // now an UPDATE with a payload over its limit
      expect(reason(sealed)).toBe('oversize');
      for (const t of [MessageType.AWARENESS_QUERY]) {
        const b = sealEnvelope(input({ type: MessageType.UPDATE }), ring.active, ch, LIMITS);
        b.writeUInt8(t, 5);
        expect(reason(resign(b, ring.active, ch))).toBe('oversize');
      }
    });

    it('malformed: magic, flags, length fields', () => {
      const magic = good();
      magic.write('XXXX', 0, 'ascii');
      expect(reason(magic)).toBe('malformed');
      const flags = good();
      flags.writeUInt16BE(1, 6);
      expect(reason(resign(flags, ring.active, ch))).toBe('malformed');
      const roomLen = good();
      roomLen.writeUInt16BE(129, 48);
      expect(reason(roomLen)).toBe('malformed');
      const roomPastEnd = good();
      roomPastEnd.writeUInt16BE(128, 48);
      expect(reason(roomPastEnd)).toBe('malformed');
      const payloadLen = good();
      payloadLen.writeUInt32BE(4, 50 + Buffer.byteLength(ROOM));
      expect(reason(payloadLen)).toBe('malformed');
      expect(reason(Buffer.alloc(FIXED_OVERHEAD - 1))).toBe('malformed');
    });

    it('unsupported-version and unsupported-type', () => {
      const v = good();
      v.writeUInt8(2, 4);
      expect(reason(v)).toBe('unsupported-version');
      for (const t of [0, 6, 15, 18, 255]) {
        const b = good();
        b.writeUInt8(t, 5);
        expect(reason(resign(b, ring.active, ch)), `type ${t}`).toBe('unsupported-type');
      }
    });

    it('unknown-key and bad-mac', () => {
      const k = good();
      k.fill(0, 8, 16);
      expect(reason(k)).toBe('unknown-key');
      const m = good();
      m[m.length - 1]! ^= 1;
      expect(reason(m)).toBe('bad-mac');
    });

    it('authenticated but malformed: seq 0, seq or sentAt above 2^53−1, invalid UTF-8 room', () => {
      const seq0 = good();
      seq0.writeBigUInt64BE(0n, 32);
      expect(reason(resign(seq0, ring.active, ch))).toBe('malformed');
      const seqBig = good();
      seqBig.writeBigUInt64BE(2n ** 53n, 32);
      expect(reason(resign(seqBig, ring.active, ch))).toBe('malformed');
      const sentBig = good();
      sentBig.writeBigUInt64BE(2n ** 64n - 1n, 40);
      expect(reason(resign(sentBig, ring.active, ch))).toBe('malformed');
      const utf = good();
      utf[50] = 0xff;
      expect(reason(resign(utf, ring.active, ch))).toBe('malformed');
      // A room spelled with a leading BOM is a different byte string: not the channel's room.
      const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(ROOM)]);
      const withBom = sealEnvelope(input(), ring.active, ch, LIMITS);
      const forgedBom = Buffer.concat([
        withBom.subarray(0, 48),
        Buffer.from([0, bom.length]),
        bom,
        withBom.subarray(50 + Buffer.byteLength(ROOM)),
      ]);
      expect(reason(resign(forgedBom, ring.active, ch))).toBe('wrong-room');
      const maxSafe = good();
      maxSafe.writeBigUInt64BE(2n ** 53n - 1n, 32);
      expect(reason(resign(maxSafe, ring.active, ch))).toBe('ok');
    });

    it('wrong-room: non-canonical rooms, control types on document channels and vice versa', () => {
      const upper = ROOM.replace('ws:', 'WS:'); // same length, not the canonical spelling
      expect(() =>
        sealEnvelope(input({ room: upper }), ring.active, channelFor(upper), LIMITS),
      ).toThrow();
      // Built by a key holder anyway: refused on receipt.
      const forged = good();
      forged.write(upper, 50, 'utf8');
      expect(
        openEnvelope(
          resign(forged, ring.active, channelFor(upper)),
          channelFor(upper),
          ring,
          LIMITS,
        ),
      ).toEqual({
        ok: false,
        reason: 'wrong-room',
      });
      const control = good();
      control.writeUInt8(MessageType.HEARTBEAT, 5);
      expect(reason(resign(control, ring.active, ch))).toBe('wrong-room');
      const hb = sealEnvelope(
        input({
          type: MessageType.HEARTBEAT,
          room: '',
          payload: encodeHeartbeat([ring.active.id]),
        }),
        ring.active,
        CONTROL_CHANNEL,
        LIMITS,
      );
      expect(openEnvelope(hb, CONTROL_CHANNEL, ring, LIMITS).ok).toBe(true);
      hb.writeUInt8(MessageType.UPDATE, 5);
      expect(
        openEnvelope(resign(hb, ring.active, CONTROL_CHANNEL), CONTROL_CHANNEL, ring, LIMITS),
      ).toEqual({
        ok: false,
        reason: 'wrong-room',
      });
    });
  });

  it('sealEnvelope refuses caller errors', () => {
    const ring = keyring();
    const ch = channelFor(ROOM);
    expect(() => sealEnvelope(input({ type: 9 as never }), ring.active, ch, LIMITS)).toThrow(
      /unknown type/,
    );
    expect(() =>
      sealEnvelope(input({ senderId: Buffer.alloc(15) }), ring.active, ch, LIMITS),
    ).toThrow(/16 bytes/);
    expect(() => sealEnvelope(input({ seq: 0 }), ring.active, ch, LIMITS)).toThrow(/seq/);
    expect(() => sealEnvelope(input({ seq: 1.5 }), ring.active, ch, LIMITS)).toThrow(/seq/);
    expect(() => sealEnvelope(input({ sentAt: -1 }), ring.active, ch, LIMITS)).toThrow(/sentAt/);
    expect(() => sealEnvelope(input(), ring.active, channelFor(OTHER_ROOM), LIMITS)).toThrow(
      /channel/,
    );
    expect(() => sealEnvelope(input({ room: '' }), ring.active, channelFor(''), LIMITS)).toThrow(
      /channel/,
    );
    expect(() =>
      sealEnvelope(
        input({ payload: Buffer.alloc(LIMITS.maxUpdateBytes + 1) }),
        ring.active,
        ch,
        LIMITS,
      ),
    ).toThrow(/limit/);
    expect(() =>
      sealEnvelope(input({ type: MessageType.HEARTBEAT, room: '' }), ring.active, ch, LIMITS),
    ).toThrow(/channel/);
  });

  it('handles messages up to the production envelope limit', () => {
    const ring = keyring();
    const ch = channelFor(ROOM);
    const diff = Buffer.alloc(PROD_LIMITS.maxDocumentBytes, 7);
    const payload = Buffer.concat([SENDER, Buffer.alloc(4), diff, Buffer.alloc(4)]);
    payload.writeUInt32BE(diff.length, 16);
    const sealed = sealEnvelope(
      input({ type: MessageType.SYNC_REPLY, payload }),
      ring.active,
      ch,
      PROD_LIMITS,
    );
    expect(sealed.length).toBeLessThanOrEqual(envelopeLimit(PROD_LIMITS));
    expect(openEnvelope(sealed, ch, ring, PROD_LIMITS).ok).toBe(true);
  });

  it('openEnvelope accepts a Uint8Array view at an offset', () => {
    const ring = keyring();
    const sealed = sealEnvelope(input(), ring.active, channelFor(ROOM), LIMITS);
    const wide = new Uint8Array(sealed.length + 10);
    wide.set(sealed, 5);
    expect(
      openEnvelope(wide.subarray(5, 5 + sealed.length), channelFor(ROOM), ring, LIMITS).ok,
    ).toBe(true);
  });

  it('static: the MAC is compared with timingSafeEqual, never with equals/compare', () => {
    const src = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'fanout', 'envelope.ts'),
      'utf8',
    );
    expect(src).toMatch(/timingSafeEqual\(expected, b\.subarray\(signedEnd\)\)/);
    expect(src).not.toMatch(/expected\.(equals|compare)\(/);
  });
});

describe('safety nets', () => {
  it('openEnvelope turns an unexpected exception into malformed (never throws)', () => {
    const ring = keyring();
    const sealed = sealEnvelope(input(), ring.active, channelFor(ROOM), LIMITS);
    const throwing = {
      get() {
        throw new Error('unexpected');
      },
    } as unknown as Keyring;
    expect(openEnvelope(sealed, channelFor(ROOM), throwing, LIMITS)).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });
});
