import { createHash, createPrivateKey, createPublicKey, type KeyObject, verify } from 'node:crypto';
import { inspect } from 'node:util';
import { z } from 'zod';
import { REVOCATION_CHANNEL, RevocationEvent } from './revocation-events.js';

/**
 * Authenticated revocation messages (Phase 5 M2r; docs/PHASE_5_FANOUT_SPEC_DRAFT.md §12).
 *
 * The backend signs every message on `collab:revocations` with Ed25519; this server holds only
 * public keys, so neither its configuration nor a compromised collab instance can forge one. A
 * message is four dot-separated parts:
 *
 *     SSRV1.<keyId>.<payload>.<signature>
 *
 * - `keyId`: base64url of the first 8 bytes of SHA-256 over the public key (SPKI DER);
 * - `payload`: base64url of UTF-8 JSON `{v: 1, instance, seq, sentAt, event}`;
 * - `signature`: base64url Ed25519 signature over
 *   `"syncspace-revocation-v1" 0x00 "collab:revocations" 0x00 keyId "." payload`.
 *
 * {@link RevocationVerifier} checks size, shape, key and signature, then the payload's schema;
 * {@link SequenceTracker} then checks freshness and order per backend instance and reports what
 * may have been missed. Nothing that fails either step reaches access control: it can neither
 * refresh the channel's trust nor trigger re-checks.
 */

export const MESSAGE_PREFIX = 'SSRV1';
export const MAX_MESSAGE_BYTES = 64 * 1024;
const SIGNING_TAG = `syncspace-revocation-v1\0${REVOCATION_CHANNEL}\0`;

/** A heartbeat is evidence only while it is this fresh (by the backend's clock vs ours). */
export const HEARTBEAT_MAX_AGE_MS = 1_500;
/** …and at most this far in the future (the backend's clock ahead of ours). */
export const HEARTBEAT_MAX_FUTURE_MS = 1_000;
/** Messages from a backend instance not seen before must be this fresh (older: a replay). */
export const NEW_INSTANCE_MAX_SKEW_MS = 30_000;

// ---- keys ----------------------------------------------------------------------------------------

/**
 * The development key pair: derived from a published label, so it is public by construction and
 * no key material is stored anywhere. Accepted only outside production; production refuses it on
 * both sides (backend RevocationSigner, collab {@link parseVerifyKeys}).
 */
export const DEV_KEY_LABEL = 'syncspace/dev-only/revocation-signing-key/v1';
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

export function devPrivateKey(): KeyObject {
  const seed = createHash('sha256').update(DEV_KEY_LABEL, 'utf8').digest();
  return createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  });
}

export function devPublicKeyDer(): Buffer {
  return createPublicKey(devPrivateKey()).export({ format: 'der', type: 'spki' });
}

/** The key id of a public key (SPKI DER): base64url of the first 8 bytes of its SHA-256. */
export function keyIdOf(spkiDer: Buffer): string {
  return createHash('sha256').update(spkiDer).digest().subarray(0, 8).toString('base64url');
}

/** One accepted verification key. Prints as its key id only. */
export class VerifyKey {
  constructor(
    readonly id: string,
    readonly key: KeyObject,
  ) {}

  toString(): string {
    return `VerifyKey(${this.id})`;
  }

  toJSON(): { keyId: string } {
    return { keyId: this.id };
  }

  [inspect.custom](): string {
    return this.toString();
  }
}

export class RevocationKeyError extends Error {
  constructor(rule: string) {
    super(`Invalid collab configuration: COLLAB_REVOCATION_VERIFY_KEYS ${rule}`);
    this.name = 'RevocationKeyError';
  }
}

/** The development key's id (derived from a published label: anyone can sign with it). */
export const DEV_REVOCATION_KEY_ID = '80_i5y1Y0MQ';

/**
 * Ids of every key whose private half is public: the development key and the committed test
 * vectors (packages/shared/test-vectors/revocation-v1.json). Refused in production.
 */
export const PUBLIC_TEST_KEY_IDS: ReadonlySet<string> = new Set([
  DEV_REVOCATION_KEY_ID,
  'aNQ4zePg9O0',
]);

/**
 * Parses `COLLAB_REVOCATION_VERIFY_KEYS`: 1–2 Ed25519 public keys, base64 SPKI DER, comma
 * separated (two during a rotation). Outside production it defaults to the development key;
 * production requires the setting and refuses the development key. Errors name the rule only.
 */
export function parseVerifyKeys(value: string | undefined, production: boolean): VerifyKey[] {
  const items = (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (items.length === 0) {
    if (production)
      throw new RevocationKeyError('must be set in production (the backend’s public key)');
    const der = devPublicKeyDer();
    return [
      new VerifyKey(keyIdOf(der), createPublicKey({ key: der, format: 'der', type: 'spki' })),
    ];
  }
  if (items.length > 2) throw new RevocationKeyError('must list at most 2 keys');
  const devId = keyIdOf(devPublicKeyDer());
  const keys: VerifyKey[] = [];
  for (const item of items) {
    if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(item)) {
      throw new RevocationKeyError('must be base64 SPKI DER Ed25519 public keys');
    }
    let key: KeyObject;
    let der: Buffer;
    try {
      key = createPublicKey({ key: Buffer.from(item, 'base64'), format: 'der', type: 'spki' });
      der = key.export({ format: 'der', type: 'spki' });
    } catch {
      throw new RevocationKeyError('must be base64 SPKI DER Ed25519 public keys');
    }
    if (key.asymmetricKeyType !== 'ed25519') {
      throw new RevocationKeyError('must be Ed25519 public keys');
    }
    const id = keyIdOf(der);
    if (production && id === devId) {
      throw new RevocationKeyError('must not be the development key in production');
    }
    if (production && PUBLIC_TEST_KEY_IDS.has(id)) {
      throw new RevocationKeyError('must not be a published test key in production');
    }
    if (keys.some((k) => k.id === id)) throw new RevocationKeyError('must not repeat a key');
    keys.push(new VerifyKey(id, key));
  }
  return keys;
}

// ---- verification --------------------------------------------------------------------------------

const Payload = z
  .object({
    v: z.literal(1),
    instance: z.uuid(),
    seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    sentAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    event: z.record(z.string(), z.unknown()),
  })
  .strict();

export type VerifyRejection =
  'oversize' | 'malformed' | 'unsupported-version' | 'unknown-key' | 'bad-signature';

export interface SignedMessage {
  keyId: string;
  instance: string;
  seq: number;
  sentAt: number;
  /** The event, or null when it is authentic but not one this server knows (re-check all). */
  event: RevocationEvent | null;
}

export type Verified =
  { ok: true; message: SignedMessage } | { ok: false; reason: VerifyRejection };

const B64URL = /^[A-Za-z0-9_-]+$/;
const KEY_ID = /^[A-Za-z0-9_-]{11}$/;

export class RevocationVerifier {
  private readonly keys: Map<string, VerifyKey>;

  constructor(keys: VerifyKey[]) {
    this.keys = new Map(keys.map((k) => [k.id, k]));
  }

  get keyIds(): string[] {
    return [...this.keys.keys()];
  }

  /** Checks one message. Never throws. */
  verify(message: string): Verified {
    try {
      return this.check(message);
    } catch {
      return { ok: false, reason: 'malformed' };
    }
  }

  /** {@link verify} without its catch-all, for the fuzz tests. */
  verifyUnguarded(message: string): Verified {
    return this.check(message);
  }

  private check(message: string): Verified {
    // Length in UTF-16 units bounds the bytes from below; refuse early, then exactly.
    if (
      message.length > MAX_MESSAGE_BYTES ||
      Buffer.byteLength(message, 'utf8') > MAX_MESSAGE_BYTES
    ) {
      return { ok: false, reason: 'oversize' };
    }
    const parts = message.split('.');
    if (parts.length !== 4) return { ok: false, reason: 'malformed' };
    const [prefix, keyId, payload, signature] = parts as [string, string, string, string];
    if (prefix !== MESSAGE_PREFIX) {
      return { ok: false, reason: prefix.startsWith('SSRV') ? 'unsupported-version' : 'malformed' };
    }
    if (!KEY_ID.test(keyId) || !B64URL.test(payload) || !B64URL.test(signature)) {
      return { ok: false, reason: 'malformed' };
    }
    const key = this.keys.get(keyId);
    if (!key) return { ok: false, reason: 'unknown-key' };
    const sig = Buffer.from(signature, 'base64url');
    // Exactly one spelling of the signature is accepted (no trailing bits, no padding variants).
    if (sig.length !== 64 || sig.toString('base64url') !== signature) {
      return { ok: false, reason: 'bad-signature' };
    }
    const signed = Buffer.from(`${SIGNING_TAG}${keyId}.${payload}`, 'utf8');
    if (!verify(null, signed, key.key, sig)) return { ok: false, reason: 'bad-signature' };

    // Authentic from here: the backend wrote it. Still parsed strictly.
    const bytes = Buffer.from(payload, 'base64url');
    if (bytes.toString('base64url') !== payload) return { ok: false, reason: 'malformed' };
    let json: unknown;
    try {
      json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
      return { ok: false, reason: 'malformed' };
    }
    const parsed = Payload.safeParse(json);
    if (!parsed.success) return { ok: false, reason: 'malformed' };
    const event = RevocationEvent.safeParse(parsed.data.event);
    return {
      ok: true,
      message: {
        keyId,
        instance: parsed.data.instance,
        seq: parsed.data.seq,
        sentAt: parsed.data.sentAt,
        event: event.success ? event.data : null,
      },
    };
  }
}

// ---- freshness and order -------------------------------------------------------------------------

/** Why everything must be re-checked: something may have been missed. */
export type GapReason = 'first-message' | 'new-instance' | 'missing-message';

export type Ordered =
  | {
      ok: true;
      /** Set when messages may have been missed before this one. */
      gap: GapReason | null;
      /** For a heartbeat: whether it is fresh enough to count as evidence. */
      fresh: boolean;
    }
  | { ok: false; reason: 'replay' | 'stale' };

interface InstanceState {
  lastSeq: number;
  seenAt: number;
}

/**
 * Per backend instance: the last seq accepted, so a replayed message is refused and a missing one
 * is noticed at once. The backend publishes every message (events and heartbeats) under one lock
 * with seq + 1, so any seq above the last + 1 means a message was lost (or suppressed).
 *
 * `wallNow` is used only to compare a message's `sentAt` with this server's clock; instance
 * expiry runs on `monoNow`, so wall-clock jumps can't make old state disappear early.
 */
export class SequenceTracker {
  private readonly instances = new Map<string, InstanceState>();
  private any = false;

  constructor(
    private readonly maxInstances = 16,
    private readonly idleMs = 2 * NEW_INSTANCE_MAX_SKEW_MS + 1_000,
  ) {}

  accept(m: SignedMessage, wallNow: number, monoNow: number): Ordered {
    const age = wallNow - m.sentAt;
    const fresh =
      m.event?.scope === 'HEARTBEAT' &&
      age <= HEARTBEAT_MAX_AGE_MS &&
      age >= -HEARTBEAT_MAX_FUTURE_MS;
    const state = this.instances.get(m.instance);
    if (state) {
      if (m.seq <= state.lastSeq) return { ok: false, reason: 'replay' };
      const gap: GapReason | null = m.seq > state.lastSeq + 1 ? 'missing-message' : null;
      state.lastSeq = m.seq;
      state.seenAt = monoNow;
      this.instances.delete(m.instance);
      this.instances.set(m.instance, state);
      return { ok: true, gap, fresh };
    }
    // An instance not seen (or forgotten): only if recent, else it is a replay of old traffic.
    if (Math.abs(age) > NEW_INSTANCE_MAX_SKEW_MS) return { ok: false, reason: 'stale' };
    this.expire(monoNow);
    if (this.instances.size >= this.maxInstances) {
      const oldest = this.instances.keys().next().value as string;
      this.instances.delete(oldest);
    }
    this.instances.set(m.instance, { lastSeq: m.seq, seenAt: monoNow });
    const gap: GapReason = this.any ? 'new-instance' : 'first-message';
    this.any = true;
    return { ok: true, gap, fresh };
  }

  private expire(monoNow: number): void {
    for (const [id, s] of this.instances) {
      if (monoNow - s.seenAt <= this.idleMs) break;
      this.instances.delete(id);
    }
  }

  get size(): number {
    return this.instances.size;
  }
}
