import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CONTROL_CHANNEL,
  channelFor,
  type Envelope,
  MAC_BYTES,
  MessageType,
  openEnvelopeUnguarded,
  type Rejection,
  sealEnvelope,
} from '../../src/fanout/envelope.js';
import type { FanoutKey } from '../../src/fanout/keys.js';
import {
  decodePayloadUnguarded,
  encodeHeartbeat,
  encodeSyncReply,
  encodeSyncRequest,
} from '../../src/fanout/payloads.js';
import { parseRoomName } from '../../src/rooms.js';
import { keyring, LIMITS, prng, randomBuffer, randomInt, ROOM } from './support.js';

/**
 * Fuzzing of everything that reads bytes off Redis (M2b; spec §2.7, §8.4).
 *
 * Seeded and reproducible (a failure prints its seed and case). The unguarded entry points are
 * used, so a missing bounds check shows up as an exception here instead of being turned into
 * `malformed` by the catch-all. Over 100 000 inputs in total:
 *
 * - random bytes, some starting like an envelope;
 * - single and multiple mutations of valid envelopes (never accepted);
 * - random field values re-signed with a valid key, as a key holder could send them (they reach
 *   the parsing after the MAC, and every accepted one must be well-formed);
 * - random and mutated payloads for every message type.
 */

const SEED = 0x5f0f_2026;
const REASONS: ReadonlySet<Rejection> = new Set([
  'oversize',
  'malformed',
  'unsupported-version',
  'unsupported-type',
  'unknown-key',
  'bad-mac',
  'wrong-room',
]);
const TYPES = Object.values(MessageType);

function resign(bytes: Buffer, key: FanoutKey, channel: string): Buffer {
  if (bytes.length < MAC_BYTES) return bytes;
  const end = bytes.length - MAC_BYTES;
  createHmac('sha256', key.macKey)
    .update(Buffer.from('SSFO/v1\0', 'ascii'))
    .update(Buffer.from(channel, 'utf8'))
    .update(Buffer.of(0))
    .update(bytes.subarray(0, end))
    .digest()
    .copy(bytes, end);
  return bytes;
}

function validPayload(rand: () => number, type: MessageType): Buffer {
  switch (type) {
    case MessageType.UPDATE:
    case MessageType.AWARENESS:
      return randomBuffer(rand, 1 + randomInt(rand, 64));
    case MessageType.SYNC_REQUEST:
      return encodeSyncRequest(Buffer.of(1, randomInt(rand, 120), randomInt(rand, 120)));
    case MessageType.SYNC_REPLY:
      return encodeSyncReply(
        randomBuffer(rand, 16),
        randomBuffer(rand, 1 + randomInt(rand, 64)),
        Buffer.alloc(0),
      );
    case MessageType.HEARTBEAT:
      return encodeHeartbeat([randomBuffer(rand, 8)]);
    default:
      return Buffer.alloc(0);
  }
}

function sealRandom(rand: () => number, key: FanoutKey): { bytes: Buffer; channel: string } {
  const type = TYPES[randomInt(rand, TYPES.length)]!;
  const control = type >= 16;
  const room = control ? '' : ROOM;
  const channel = control ? CONTROL_CHANNEL : channelFor(ROOM);
  const bytes = sealEnvelope(
    {
      type,
      senderId: randomBuffer(rand, 16),
      seq: 1 + randomInt(rand, 1e9),
      sentAt: randomInt(rand, 2e12),
      room,
      payload: validPayload(rand, type),
    },
    key,
    channel,
    LIMITS,
  );
  return { bytes, channel };
}

function mutate(rand: () => number, src: Buffer): Buffer {
  let b = Buffer.from(src);
  const n = 1 + randomInt(rand, 3);
  for (let i = 0; i < n; i++) {
    switch (randomInt(rand, 7)) {
      case 0: // flip a bit
        if (b.length) b[randomInt(rand, b.length)]! ^= 1 << randomInt(rand, 8);
        break;
      case 1: // set a byte
        if (b.length) b[randomInt(rand, b.length)] = randomInt(rand, 256);
        break;
      case 2: // truncate
        b = b.subarray(0, randomInt(rand, b.length + 1));
        break;
      case 3: // insert bytes
        {
          const at = randomInt(rand, b.length + 1);
          b = Buffer.concat([
            b.subarray(0, at),
            randomBuffer(rand, 1 + randomInt(rand, 8)),
            b.subarray(at),
          ]);
        }
        break;
      case 4: // overwrite a length field with an extreme value
        if (b.length >= 54) {
          const roomLen = b.readUInt16BE(48);
          const choice = randomInt(rand, 4);
          if (choice === 0) b.writeUInt16BE([0, 1, 128, 129, 0xffff][randomInt(rand, 5)]!, 48);
          else if (b.length >= 54 + roomLen) {
            b.writeUInt32BE(
              [0, 1, 0x7fffffff, 0xffffffff, b.length][randomInt(rand, 5)]! >>> 0,
              50 + roomLen,
            );
          }
        }
        break;
      case 5: // overwrite seq / sentAt with extremes
        if (b.length >= 48) {
          const at = randomInt(rand, 2) ? 32 : 40;
          b.writeBigUInt64BE(
            [0n, 1n, 2n ** 53n - 1n, 2n ** 53n, 2n ** 64n - 1n][randomInt(rand, 5)]!,
            at,
          );
        }
        break;
      default: {
        // duplicate a slice
        const at = randomInt(rand, b.length + 1);
        b = Buffer.concat([b, b.subarray(at, at + randomInt(rand, 16))]);
      }
    }
  }
  return b;
}

/** Checks one accepted envelope is what the rules promise. */
function assertWellFormed(e: Envelope, channel: string): void {
  expect(TYPES).toContain(e.type);
  expect(Number.isSafeInteger(e.seq) && e.seq >= 1).toBe(true);
  expect(Number.isSafeInteger(e.sentAt) && e.sentAt >= 0).toBe(true);
  expect(e.senderId).toHaveLength(16);
  if (e.type >= 16) {
    expect(e.room).toBe('');
    expect(channel).toBe(CONTROL_CHANNEL);
  } else {
    expect(parseRoomName(e.room)).not.toBeNull();
    expect(channel).toBe(channelFor(e.room));
  }
}

describe('fan-out fuzzing (M2b)', () => {
  const ring = keyring();
  const key = ring.active;
  const counts = { random: 0, mutated: 0, resigned: 0, payloads: 0, accepted: 0 };

  it('random bytes: never throw, never accepted', () => {
    const rand = prng(SEED);
    for (let i = 0; i < 30_000; i++) {
      const prefix = randomInt(rand, 3) === 0 ? Buffer.from('SSFO\x01', 'latin1') : Buffer.alloc(0);
      const bytes = Buffer.concat([prefix, randomBuffer(rand, randomInt(rand, 300))]);
      const channel = randomInt(rand, 2) ? channelFor(ROOM) : CONTROL_CHANNEL;
      const r = openEnvelopeUnguarded(bytes, channel, ring, LIMITS);
      expect(r.ok, `seed ${SEED} case ${i}`).toBe(false);
      if (!r.ok) expect(REASONS.has(r.reason)).toBe(true);
      counts.random++;
    }
  });

  it('mutated valid envelopes: never throw, never accepted', () => {
    const rand = prng(SEED + 1);
    for (let i = 0; i < 40_000; i++) {
      const { bytes, channel } = sealRandom(rand, key);
      const m = mutate(rand, bytes);
      if (m.equals(bytes)) continue;
      const r = openEnvelopeUnguarded(m, channel, ring, LIMITS);
      expect(r.ok, `seed ${SEED + 1} case ${i}: ${m.toString('hex')}`).toBe(false);
      if (!r.ok) expect(REASONS.has(r.reason)).toBe(true);
      counts.mutated++;
    }
  });

  it('mutations re-signed by a key holder: never throw; whatever is accepted is well-formed', () => {
    const rand = prng(SEED + 2);
    for (let i = 0; i < 40_000; i++) {
      const { bytes, channel } = sealRandom(rand, key);
      const m = resign(mutate(rand, bytes), key, channel);
      const r = openEnvelopeUnguarded(m, channel, ring, LIMITS);
      if (r.ok) {
        counts.accepted++;
        assertWellFormed(r.envelope, channel);
        const p = decodePayloadUnguarded(r.envelope, LIMITS);
        if (p.ok) expect(p.payload.type).toBe(r.envelope.type);
      } else {
        expect(REASONS.has(r.reason)).toBe(true);
      }
      counts.resigned++;
    }
  });

  it('payload decoders: random and mutated payloads for every type never throw', () => {
    const rand = prng(SEED + 3);
    for (let i = 0; i < 24_000; i++) {
      const type = TYPES[i % TYPES.length]!;
      const payload =
        randomInt(rand, 2) === 0
          ? randomBuffer(rand, randomInt(rand, 200))
          : mutate(rand, validPayload(rand, type));
      const r = decodePayloadUnguarded(
        {
          type,
          keyId: Buffer.alloc(8),
          senderId: Buffer.alloc(16),
          seq: 1,
          sentAt: 0,
          room: type >= 16 ? '' : ROOM,
          payload,
        },
        LIMITS,
      );
      if (!r.ok) expect(r.reason).toBe('malformed');
      counts.payloads++;
    }
  });

  it('ran at least 100 000 inputs', () => {
    const total = counts.random + counts.mutated + counts.resigned + counts.payloads;
    console.info(`fan-out fuzz: ${JSON.stringify({ ...counts, total })}`);
    expect(total).toBeGreaterThanOrEqual(100_000);
    // The re-signed set must actually reach the post-MAC parsing, not stop at the MAC.
    expect(counts.accepted).toBeGreaterThan(1_000);
  });
});
