import { createHmac } from 'node:crypto';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  DEV_FANOUT_SECRET,
  decodeSecret,
  FanoutConfigError,
  FanoutKey,
  Keyring,
} from '../../src/fanout/keys.js';
import { secret } from './support.js';

/** RFC 5869 HKDF-SHA256, written out independently of node:crypto's hkdfSync. */
function hkdf(ikm: Buffer, salt: Buffer, info: Buffer, length: number): Buffer {
  const prk = createHmac('sha256', salt).update(ikm).digest();
  const blocks: Buffer[] = [];
  let prev = Buffer.alloc(0);
  for (let i = 1; Buffer.concat(blocks).length < length; i++) {
    prev = createHmac('sha256', prk).update(prev).update(info).update(Buffer.of(i)).digest();
    blocks.push(prev);
  }
  return Buffer.concat(blocks).subarray(0, length);
}

const SEQUENTIAL = Buffer.from(Array.from({ length: 32 }, (_, i) => i));

describe('fan-out keys (M2b)', () => {
  describe('decodeSecret', () => {
    it('accepts base64, padded base64 and base64url of at least 32 bytes', () => {
      const raw = Buffer.from(Array.from({ length: 33 }, (_, i) => 255 - i));
      expect(decodeSecret('X', raw.toString('base64'))).toEqual(raw);
      expect(decodeSecret('X', raw.toString('base64url'))).toEqual(raw);
      expect(decodeSecret('X', SEQUENTIAL.toString('base64'))).toEqual(SEQUENTIAL);
      expect(decodeSecret('X', `  ${SEQUENTIAL.toString('base64')}\n`)).toEqual(SEQUENTIAL);
      expect(decodeSecret('X', DEV_FANOUT_SECRET)).toHaveLength(32);
    });

    it.each([
      ['not base64', 'this is not base64!!'],
      ['wrong padding', `${SEQUENTIAL.toString('base64')}=`],
      ['impossible length', 'a'.repeat(45)],
      ['empty', ''],
    ])('refuses %s', (_, value) => {
      expect(() => decodeSecret('COLLAB_FANOUT_SECRET', value)).toThrow(
        /must be base64 or base64url/,
      );
    });

    it('refuses fewer than 32 bytes and a single repeated byte', () => {
      expect(() => decodeSecret('V', Buffer.alloc(31, 7).toString('base64'))).toThrow(
        /at least 32/,
      );
      expect(() =>
        decodeSecret('V', Buffer.from(Array.from({ length: 31 }, (_, i) => i)).toString('base64')),
      ).toThrow(/at least 32/);
      expect(() => decodeSecret('V', Buffer.alloc(32, 0).toString('base64'))).toThrow(
        /repeated byte/,
      );
      expect(() => decodeSecret('V', Buffer.alloc(64, 0xff).toString('base64url'))).toThrow(
        /repeated byte/,
      );
    });

    it('names the variable and the rule, never the value', () => {
      const value = Buffer.alloc(20, 9).toString('base64');
      try {
        decodeSecret('COLLAB_FANOUT_SECRET', value);
        expect.unreachable();
      } catch (e) {
        expect(e).toBeInstanceOf(FanoutConfigError);
        const message = (e as Error).message;
        expect(message).toContain('COLLAB_FANOUT_SECRET');
        expect(message).not.toContain(value);
        expect(message).not.toContain(Buffer.from(value, 'base64').toString('hex'));
      }
    });
  });

  describe('FanoutKey', () => {
    it('derives the MAC key with HKDF-SHA256 (salt, info) as specified', () => {
      const key = FanoutKey.derive(SEQUENTIAL);
      const expected = hkdf(
        SEQUENTIAL,
        Buffer.from('syncspace/collab-fanout'),
        Buffer.from('v1/hmac'),
        32,
      );
      expect(key.macKey.export()).toEqual(expected);
    });

    it('known-answer vector (frozen: a change here breaks compatibility between instances)', () => {
      const key = FanoutKey.derive(SEQUENTIAL);
      expect(key.macKey.export().toString('hex')).toBe(
        '5290daaa480a8625429c19555b4705286bf08f7332a3d38b156d9bdff0d32a65',
      );
      expect(key.idHex).toBe('6b078ec20eeec7c9');
      expect(key.id).toHaveLength(8);
    });

    it('different secrets give different keys and ids; the same secret the same', () => {
      const s = secret();
      expect(FanoutKey.derive(s).idHex).toBe(FanoutKey.derive(Buffer.from(s)).idHex);
      expect(FanoutKey.derive(secret()).idHex).not.toBe(FanoutKey.derive(s).idHex);
    });

    it('prints only its key id', () => {
      const key = FanoutKey.derive(SEQUENTIAL);
      const mac = key.macKey.export();
      for (const text of [
        String(key),
        inspect(key),
        JSON.stringify(key),
        inspect({ key }, { depth: 5 }),
      ]) {
        expect(text).toContain(key.idHex);
        expect(text).not.toContain(mac.toString('hex'));
        expect(text).not.toContain(mac.toString('base64'));
        expect(text).not.toContain(SEQUENTIAL.toString('base64'));
      }
    });
  });

  describe('Keyring', () => {
    it('finds the active and accepted keys by id, nothing else', () => {
      const a = secret();
      const b = secret();
      const ring = Keyring.of(a, [b]);
      expect(ring.get(FanoutKey.derive(a).id)?.idHex).toBe(ring.active.idHex);
      expect(ring.get(FanoutKey.derive(b).id)?.idHex).toBe(FanoutKey.derive(b).idHex);
      expect(ring.get(FanoutKey.derive(secret()).id)).toBeUndefined();
      expect(ring.get(Buffer.alloc(7))).toBeUndefined();
      expect(ring.get(Buffer.alloc(9))).toBeUndefined();
      expect(ring.get(new Uint8Array(0))).toBeUndefined();
      // A view into a larger buffer is read at its own offset.
      const wide = Buffer.concat([Buffer.alloc(3), FanoutKey.derive(b).id, Buffer.alloc(3)]);
      expect(ring.get(wide.subarray(3, 11))).toBeDefined();
      expect(ring.ids).toEqual([FanoutKey.derive(a).idHex, FanoutKey.derive(b).idHex]);
    });

    it('allows at most two accepted keys and no repeats', () => {
      expect(() => Keyring.of(secret(), [secret(), secret()])).not.toThrow();
      expect(() => Keyring.of(secret(), [secret(), secret(), secret()])).toThrow(/at most 2/);
      const s = secret();
      expect(() => Keyring.of(s, [Buffer.from(s)])).toThrow(/must not repeat/);
      const t = secret();
      expect(() => Keyring.of(secret(), [t, Buffer.from(t)])).toThrow(/must not repeat/);
    });

    it('prints only key ids', () => {
      const a = secret();
      const b = secret();
      const ring = Keyring.of(a, [b]);
      const material = [a, b, ring.active.macKey.export()].flatMap((m) => [
        m.toString('hex'),
        m.toString('base64'),
        m.toString('base64url'),
      ]);
      for (const text of [
        String(ring),
        inspect(ring),
        JSON.stringify(ring),
        inspect({ ring }, { depth: 9 }),
      ]) {
        for (const m of material) expect(text).not.toContain(m);
        expect(text).toContain(ring.active.idHex);
      }
    });
  });
});
