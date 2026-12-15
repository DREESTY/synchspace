import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import {
  DEV_KEY_LABEL,
  devPublicKeyDer,
  keyIdOf,
  MAX_MESSAGE_BYTES,
  parseVerifyKeys,
  RevocationKeyError,
  RevocationVerifier,
  SequenceTracker,
  type SignedMessage,
  DEV_REVOCATION_KEY_ID,
  PUBLIC_TEST_KEY_IDS,
} from '../src/extensions/revocation-auth.js';
import {
  keyFromLabel,
  signEnvelope,
  signPayload,
  spkiOf,
  verifyKeyValue,
} from './support/revocation-signing.js';

/** Phase 5 M2r: verification of signed revocation messages (B1, R1, R3, R6, R7, R9–R12). */

interface Vectors {
  keys: { label: string; publicKeySpki: string; keyId: string }[];
  vectors: {
    key: number;
    instance: string;
    seq: number;
    sentAt: number;
    event: Record<string, unknown>;
    payloadJson: string;
    message: string;
  }[];
}

const VECTORS = JSON.parse(
  readFileSync(
    new URL('../../../packages/shared/test-vectors/revocation-v1.json', import.meta.url),
    'utf8',
  ),
) as Vectors;

const INSTANCE = '3f1c9a52-6d1e-4c7b-9a0e-2b7d5f8c1e40';
const NOW = 1_765_000_000_000;
const dev = parseVerifyKeys(undefined, false);

function msg(
  over: Partial<{
    seq: number;
    sentAt: number;
    event: Record<string, unknown>;
    instance: string;
  }> = {},
) {
  return signEnvelope({
    instance: over.instance ?? INSTANCE,
    seq: over.seq ?? 1,
    sentAt: over.sentAt ?? NOW,
    event: over.event ?? { scope: 'USER', userId: 'u1' },
  });
}

describe('known-answer vectors shared with the backend (B1)', () => {
  it('keys derive from their labels; the first is the development key', () => {
    expect(VECTORS.keys[0]!.label).toBe(DEV_KEY_LABEL);
    for (const k of VECTORS.keys) {
      const spki = spkiOf(keyFromLabel(k.label));
      expect(spki.toString('base64')).toBe(k.publicKeySpki);
      expect(keyIdOf(spki)).toBe(k.keyId);
    }
    expect(keyIdOf(devPublicKeyDer())).toBe(VECTORS.keys[0]!.keyId);
  });

  it('this side signs every vector to the same bytes and verifies it to the same fields', () => {
    const verifier = new RevocationVerifier(
      parseVerifyKeys(VECTORS.keys.map((k) => k.publicKeySpki).join(','), false),
    );
    expect(VECTORS.vectors.length).toBeGreaterThanOrEqual(5);
    for (const v of VECTORS.vectors) {
      const key = keyFromLabel(VECTORS.keys[v.key]!.label);
      expect(signPayload(v.payloadJson, key)).toBe(v.message);
      expect(
        JSON.stringify({
          v: 1,
          instance: v.instance,
          seq: v.seq,
          sentAt: v.sentAt,
          event: v.event,
        }),
      ).toBe(v.payloadJson);
      const r = verifier.verify(v.message);
      expect(r).toEqual({
        ok: true,
        message: {
          keyId: VECTORS.keys[v.key]!.keyId,
          instance: v.instance,
          seq: v.seq,
          sentAt: v.sentAt,
          event: v.event,
        },
      });
    }
  });
});

describe('the verifier refuses anything not signed by a configured key (R1)', () => {
  const verifier = new RevocationVerifier(dev);
  const good = msg();
  const [p, k, body, sig] = good.split('.') as [string, string, string, string];

  it('accepts a good message', () => {
    expect(verifier.verify(good).ok).toBe(true);
  });

  it.each([
    ['empty', '', 'malformed'],
    ['Phase 4 JSON', JSON.stringify({ scope: 'USER', userId: 'u1' }), 'malformed'],
    ['three parts', `${p}.${k}.${body}`, 'malformed'],
    ['five parts', `${good}.x`, 'malformed'],
    ['other prefix', `XXXX1.${k}.${body}.${sig}`, 'malformed'],
    ['future version', `SSRV2.${k}.${body}.${sig}`, 'unsupported-version'],
    ['key id too short', `${p}.${k.slice(1)}.${body}.${sig}`, 'malformed'],
    ['bad characters', `${p}.${k}.${body}+.${sig}`, 'malformed'],
    ['unknown key id', `${p}.AAAAAAAAAAA.${body}.${sig}`, 'unknown-key'],
    ['short signature', `${p}.${k}.${body}.${sig.slice(0, 40)}`, 'bad-signature'],
    [
      'signature, other spelling',
      `${p}.${k}.${body}.${sig.slice(0, -1)}${sig.endsWith('A') ? 'B' : 'A'}`,
      'bad-signature',
    ],
    [
      'payload changed',
      `${p}.${k}.${Buffer.from('{"v":1}').toString('base64url')}.${sig}`,
      'bad-signature',
    ],
    ['oversize', 'S'.repeat(MAX_MESSAGE_BYTES + 1), 'oversize'],
    ['oversize in bytes', 'é'.repeat(MAX_MESSAGE_BYTES / 2 + 1), 'oversize'],
  ])('%s → %s', (_name, message, reason) => {
    expect(verifier.verify(message)).toEqual({ ok: false, reason });
  });

  it('signed by a key that is not configured → unknown-key', () => {
    expect(
      verifier.verify(
        signEnvelope({ instance: INSTANCE, seq: 1, sentAt: NOW, event: {} }, keyFromLabel('other')),
      ),
    ).toEqual({
      ok: false,
      reason: 'unknown-key',
    });
  });

  it('authentic but malformed payloads are refused (strict schema)', () => {
    for (const json of [
      'not json',
      '[]',
      '{"v":1}',
      JSON.stringify({ v: 2, instance: INSTANCE, seq: 1, sentAt: NOW, event: {} }),
      JSON.stringify({ v: 1, instance: 'not-a-uuid', seq: 1, sentAt: NOW, event: {} }),
      JSON.stringify({ v: 1, instance: INSTANCE, seq: 0, sentAt: NOW, event: {} }),
      JSON.stringify({ v: 1, instance: INSTANCE, seq: 1.5, sentAt: NOW, event: {} }),
      JSON.stringify({ v: 1, instance: INSTANCE, seq: 2 ** 53, sentAt: NOW, event: {} }),
      JSON.stringify({ v: 1, instance: INSTANCE, seq: 1, sentAt: -1, event: {} }),
      JSON.stringify({ v: 1, instance: INSTANCE, seq: 1, sentAt: NOW, event: [] }),
      JSON.stringify({ v: 1, instance: INSTANCE, seq: 1, sentAt: NOW, event: {}, extra: 1 }),
    ]) {
      expect(verifier.verify(signPayload(json)), json).toEqual({ ok: false, reason: 'malformed' });
    }
    // Invalid UTF-8 inside a signed payload.
    const raw = Buffer.from([0x7b, 0xff, 0x7d]).toString('base64url');
    const forged = signPayload('x').split('.');
    expect(verifier.verify(`${forged[0]}.${forged[1]}.${raw}.${forged[3]}`).ok).toBe(false);
  });

  it('an authentic event of an unknown scope verifies, with event null (R6: re-check all)', () => {
    const r = verifier.verify(msg({ event: { scope: 'SOMETHING_NEW', x: 1 } }));
    expect(r).toMatchObject({ ok: true, message: { event: null } });
  });
});

describe('order and freshness per backend instance (R3, R7, R9)', () => {
  const m = (seq: number, sentAt = NOW, scope = 'USER', instance = INSTANCE): SignedMessage => ({
    keyId: 'k',
    instance,
    seq,
    sentAt,
    event:
      scope === 'HEARTBEAT' ? { scope, instance, failures: 0 } : { scope: 'USER', userId: 'u' },
  });

  it('first message: a gap; next in order: none; a skipped number: missing-message', () => {
    const t = new SequenceTracker();
    expect(t.accept(m(1), NOW, 0)).toEqual({ ok: true, gap: 'first-message', fresh: false });
    expect(t.accept(m(2), NOW, 0)).toEqual({ ok: true, gap: null, fresh: false });
    expect(t.accept(m(4), NOW, 0)).toEqual({ ok: true, gap: 'missing-message', fresh: false });
    expect(t.accept(m(5, NOW, 'HEARTBEAT'), NOW, 0)).toEqual({ ok: true, gap: null, fresh: true });
  });

  it('a number already seen, or lower, is a replay', () => {
    const t = new SequenceTracker();
    t.accept(m(5), NOW, 0);
    expect(t.accept(m(5), NOW, 0)).toEqual({ ok: false, reason: 'replay' });
    expect(t.accept(m(3), NOW, 0)).toEqual({ ok: false, reason: 'replay' });
    expect(t.accept(m(6), NOW, 0).ok).toBe(true);
  });

  it('a second instance is a new-instance gap; each keeps its own numbers', () => {
    const t = new SequenceTracker();
    const other = 'a9e0d7c4-0f3b-4e6a-8d2c-7b1e5f9a3c60';
    t.accept(m(10), NOW, 0);
    expect(t.accept(m(1, NOW, 'USER', other), NOW, 0)).toMatchObject({ gap: 'new-instance' });
    expect(t.accept(m(11), NOW, 0)).toMatchObject({ ok: true, gap: null });
    expect(t.accept(m(2, NOW, 'USER', other), NOW, 0)).toMatchObject({ ok: true, gap: null });
  });

  it('heartbeat freshness: at most 1.5 s old, at most 1 s ahead', () => {
    const t = new SequenceTracker();
    const cases: [number, boolean][] = [
      [0, true],
      [1_500, true],
      [1_501, false],
      [-1_000, true],
      [-1_001, false],
      [10_000, false],
      [-10_000, false],
    ];
    let seq = 1;
    t.accept(m(seq), NOW, 0);
    for (const [age, fresh] of cases) {
      expect(t.accept(m(++seq, NOW - age, 'HEARTBEAT'), NOW, 0), `age ${age}`).toMatchObject({
        ok: true,
        fresh,
      });
    }
  });

  it('an unknown instance must be within 30 s (else a replay of old traffic); known ones need only order', () => {
    const t = new SequenceTracker();
    expect(t.accept(m(1, NOW - 30_001), NOW, 0)).toEqual({ ok: false, reason: 'stale' });
    expect(t.accept(m(1, NOW + 3_600_000), NOW, 0)).toEqual({ ok: false, reason: 'stale' });
    expect(t.accept(m(1, NOW - 30_000), NOW, 0).ok).toBe(true);
    // Known instance, authentic and new: acted on whatever the clocks say (re-checks are safe).
    expect(t.accept(m(2, NOW - 3_600_000), NOW, 0)).toEqual({ ok: true, gap: null, fresh: false });
  });

  it('idle instances are forgotten on the monotonic clock only; at most 16 kept', () => {
    const t = new SequenceTracker();
    t.accept(m(1), NOW, 0);
    // A wall clock jump does not expire anything.
    expect(t.accept(m(1), NOW + 3_600_000, 1_000)).toEqual({ ok: false, reason: 'replay' });
    // After 61 s of silence (monotonic), its state goes — and its old messages are stale anyway.
    const other = 'a9e0d7c4-0f3b-4e6a-8d2c-7b1e5f9a3c60';
    t.accept(m(1, NOW + 62_000, 'USER', other), NOW + 62_000, 62_000);
    expect(t.size).toBe(1);
    expect(t.accept(m(1), NOW + 62_000, 62_000)).toEqual({ ok: false, reason: 'stale' });
    const small = new SequenceTracker(2);
    for (let i = 0; i < 5; i++) {
      small.accept(m(1, NOW, 'USER', `00000000-0000-4000-8000-00000000000${i}`), NOW, 0);
    }
    expect(small.size).toBe(2);
  });
});

describe('key configuration and rotation (R10, R12)', () => {
  const k1 = verifyKeyValue(keyFromLabel('prod-like-1'));
  const k2 = verifyKeyValue(keyFromLabel('prod-like-2'));
  const devValue = devPublicKeyDer().toString('base64');

  it('every committed test-vector key is on the list production refuses', () => {
    for (const k of VECTORS.keys) expect(PUBLIC_TEST_KEY_IDS.has(k.keyId)).toBe(true);
    expect(PUBLIC_TEST_KEY_IDS.has(DEV_REVOCATION_KEY_ID)).toBe(true);
    expect(keyIdOf(devPublicKeyDer())).toBe(DEV_REVOCATION_KEY_ID);
  });

  it('outside production, no setting means the development key', () => {
    expect(dev.map((k) => k.id)).toEqual([keyIdOf(devPublicKeyDer())]);
  });

  it('production requires keys and refuses the development key, more than two, repeats, junk, non-Ed25519', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 1024 })
      .publicKey.export({ format: 'der', type: 'spki' })
      .toString('base64');
    const x25519 = generateKeyPairSync('x25519')
      .publicKey.export({ format: 'der', type: 'spki' })
      .toString('base64');
    const bad: [string | undefined, RegExp][] = [
      [undefined, /must be set in production/],
      ['  ,  ', /must be set in production/],
      [devValue, /development key/],
      [`${k1},${devValue}`, /development key/],
      [verifyKeyValue(keyFromLabel(VECTORS.keys[1]!.label)), /published test key/],
      [`${k1},${k2},${verifyKeyValue(keyFromLabel('3'))}`, /at most 2/],
      [`${k1},${k1}`, /repeat/],
      ['not base64!', /base64 SPKI/],
      [randomBytes(44).toString('base64'), /base64 SPKI/],
      [rsa, /Ed25519/],
      [x25519, /Ed25519/],
    ];
    for (const [value, rule] of bad) {
      let err: unknown;
      try {
        parseVerifyKeys(value, true);
      } catch (e) {
        err = e;
      }
      expect(err, String(value)).toBeInstanceOf(RevocationKeyError);
      const message = (err as Error).message;
      expect(message).toMatch(rule);
      expect(message).toMatch(/^Invalid collab configuration: COLLAB_REVOCATION_VERIFY_KEYS /);
      if (value && value.trim().length > 4) expect(message).not.toContain(value.split(',')[0]);
    }
    expect(parseVerifyKeys(devValue, false)).toHaveLength(1); // fine in development
  });

  it('loadConfig refuses to start production without proper keys (R12)', () => {
    const base = {
      NODE_ENV: 'production',
      COLLAB_SERVICE_TOKEN: 'x'.repeat(40),
    } as NodeJS.ProcessEnv;
    expect(() => loadConfig(base)).toThrow(
      /COLLAB_REVOCATION_VERIFY_KEYS must be set in production/,
    );
    expect(() => loadConfig({ ...base, COLLAB_REVOCATION_VERIFY_KEYS: devValue })).toThrow(
      /development key/,
    );
    const ok = loadConfig({ ...base, COLLAB_REVOCATION_VERIFY_KEYS: `${k1}, ${k2}` });
    expect(ok.revocationVerifyKeys.map((k) => k.id)).toEqual([
      keyIdOf(Buffer.from(k1, 'base64')),
      keyIdOf(Buffer.from(k2, 'base64')),
    ]);
    // The keys print as their ids only.
    expect(JSON.stringify(ok.revocationVerifyKeys)).not.toContain(k1);
    expect(inspect(ok.revocationVerifyKeys)).not.toContain(k1);
    expect(String(ok.revocationVerifyKeys[0])).toBe(`VerifyKey(${ok.revocationVerifyKeys[0]!.id})`);
  });

  it('rotation: add the new public key, switch the backend, remove the old; a mismatch is refused', () => {
    const old = keyFromLabel('prod-like-1');
    const next = keyFromLabel('prod-like-2');
    const e = (key: typeof old, seq: number) =>
      signEnvelope(
        { instance: INSTANCE, seq, sentAt: NOW, event: { scope: 'USER', userId: 'u' } },
        key,
      );
    const before = new RevocationVerifier(parseVerifyKeys(k1, true));
    const during = new RevocationVerifier(parseVerifyKeys(`${k1},${k2}`, true));
    const after = new RevocationVerifier(parseVerifyKeys(k2, true));
    expect(before.verify(e(old, 1)).ok).toBe(true);
    expect(before.verify(e(next, 1))).toEqual({ ok: false, reason: 'unknown-key' }); // switched too early
    expect(during.verify(e(old, 1)).ok).toBe(true);
    expect(during.verify(e(next, 2)).ok).toBe(true);
    expect(after.verify(e(old, 1))).toEqual({ ok: false, reason: 'unknown-key' }); // old key retired
    expect(after.verify(e(next, 3)).ok).toBe(true);
  });
});

describe('fuzz: never throws, accepts nothing unsigned (R11)', () => {
  it('≥100 000 mutated and random inputs', () => {
    const verifier = new RevocationVerifier(dev);
    const seeds = [
      msg(),
      msg({ event: { scope: 'HEARTBEAT', instance: INSTANCE, failures: 3 } }),
      msg({ event: { scope: 'DOCUMENT', workspaceId: 'w', documentIds: ['a', 'b'] } }),
      ...VECTORS.vectors.map((v) => v.message),
    ];
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.=+/ é\u0000';
    let rng = 0x2545f491;
    const rand = (n: number) => {
      rng ^= rng << 13;
      rng ^= rng >>> 17;
      rng ^= rng << 5;
      return (rng >>> 0) % n;
    };
    let accepted = 0;
    let total = 0;
    for (let i = 0; i < 100_000; i++) {
      const seed = seeds[rand(seeds.length)]!;
      let input: string;
      switch (rand(6)) {
        case 0: {
          // flip one character
          const pos = rand(seed.length);
          input = seed.slice(0, pos) + alphabet[rand(alphabet.length)] + seed.slice(pos + 1);
          break;
        }
        case 1: // truncate
          input = seed.slice(0, rand(seed.length));
          break;
        case 2: // splice two messages' parts
          input = seed
            .split('.')
            .map((part, j) => (rand(2) ? part : (seeds[rand(seeds.length)]!.split('.')[j] ?? part)))
            .join('.');
          break;
        case 3: // random string
          input = Array.from({ length: rand(200) }, () => alphabet[rand(alphabet.length)]).join('');
          break;
        case 4: // insert a character
          {
            const pos = rand(seed.length);
            input = seed.slice(0, pos) + alphabet[rand(alphabet.length)] + seed.slice(pos);
          }
          break;
        default: // the seed itself
          input = seed;
      }
      const r = verifier.verifyUnguarded(input); // throws → the test fails
      total++;
      if (r.ok) {
        accepted++;
        // Anything accepted must be byte-for-byte one of the signed messages.
        expect(seeds).toContain(input);
      }
    }
    expect(total).toBe(100_000);
    expect(accepted).toBeGreaterThan(0);
  }, 300_000); // most inputs reach an Ed25519 verification (~0.5 ms each)
});
