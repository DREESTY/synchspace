import { randomBytes } from 'node:crypto';
import type { Limits } from '../../src/fanout/envelope.js';
import { Keyring } from '../../src/fanout/keys.js';

/** Small limits so size rules can be exercised cheaply. */
export const LIMITS: Limits = { maxUpdateBytes: 4_096, maxDocumentBytes: 16_384 };
/** The production defaults. */
export const PROD_LIMITS: Limits = { maxUpdateBytes: 1_048_576, maxDocumentBytes: 5_242_880 };

export const ROOM =
  'ws:00000000-0000-4000-8000-000000000001:doc:00000000-0000-4000-8000-000000000002';
export const OTHER_ROOM =
  'ws:00000000-0000-4000-8000-000000000001:doc:00000000-0000-4000-8000-000000000003';

export function secret(): Buffer {
  return randomBytes(32);
}

export function keyring(active = secret(), accepted: Buffer[] = []): Keyring {
  return Keyring.of(active, accepted);
}

/** A seeded PRNG (mulberry32): fuzz runs are reproducible from their seed. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export function randomInt(rand: () => number, max: number): number {
  return Math.floor(rand() * max);
}

export function randomBuffer(rand: () => number, n: number): Buffer {
  const b = Buffer.alloc(n);
  for (let i = 0; i < n; i++) b[i] = randomInt(rand, 256);
  return b;
}
