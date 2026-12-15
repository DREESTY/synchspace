import {
  createHash,
  createPrivateKey,
  createPublicKey,
  type KeyObject,
  randomUUID,
  sign,
} from 'node:crypto';
import type { Redis } from 'ioredis';
import { devPrivateKey, keyIdOf } from '../../src/extensions/revocation-auth.js';
import { REVOCATION_CHANNEL } from '../../src/extensions/revocation-events.js';

/**
 * The backend's side of the signed revocation channel, for tests: the same format as the backend's
 * RevocationSigner (the shared known-answer vectors pin both). Keys are derived from labels, so no
 * key material is stored.
 */
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

export function keyFromLabel(label: string): KeyObject {
  const seed = createHash('sha256').update(label, 'utf8').digest();
  return createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  });
}

export function spkiOf(key: KeyObject): Buffer {
  return createPublicKey(key).export({ format: 'der', type: 'spki' });
}

/** The value COLLAB_REVOCATION_VERIFY_KEYS takes for this private key's public half. */
export function verifyKeyValue(key: KeyObject): string {
  return spkiOf(key).toString('base64');
}

/** Signs a payload given as its exact JSON text. */
export function signPayload(payloadJson: string, key: KeyObject = devPrivateKey()): string {
  const keyId = keyIdOf(spkiOf(key));
  const payload = Buffer.from(payloadJson, 'utf8').toString('base64url');
  const input = Buffer.from(
    `syncspace-revocation-v1\0${REVOCATION_CHANNEL}\0${keyId}.${payload}`,
    'utf8',
  );
  return `SSRV1.${keyId}.${payload}.${sign(null, input, key).toString('base64url')}`;
}

export interface Envelope {
  v?: number;
  instance: string;
  seq: number;
  sentAt: number;
  event: Record<string, unknown>;
}

export function signEnvelope(e: Envelope, key: KeyObject = devPrivateKey()): string {
  return signPayload(
    JSON.stringify({
      v: e.v ?? 1,
      instance: e.instance,
      seq: e.seq,
      sentAt: e.sentAt,
      event: e.event,
    }),
    key,
  );
}

/** One backend instance: numbers, signs and publishes like the backend's RevocationPublisher. */
export class TestRevocationPublisher {
  instance = randomUUID();
  seq = 0;
  failures = 0;
  /** Added to Date.now() for sentAt (the backend's clock vs ours). */
  skewMs = 0;
  key: KeyObject = devPrivateKey();
  /** Every message published, for replay tests. */
  readonly sent: string[] = [];

  constructor(private readonly redis: Redis) {}

  message(event: Record<string, unknown>, at = Date.now() + this.skewMs): string {
    return signEnvelope({ instance: this.instance, seq: ++this.seq, sentAt: at, event }, this.key);
  }

  async publish(event: Record<string, unknown>, at?: number): Promise<number> {
    const m = this.message(event, at);
    this.sent.push(m);
    return this.redis.publish(REVOCATION_CHANNEL, m);
  }

  heartbeat(at?: number): Promise<number> {
    return this.publish(
      { scope: 'HEARTBEAT', instance: this.instance, failures: this.failures },
      at,
    );
  }

  /** A message the backend failed to publish: its number is used up (a hole), failures counted. */
  lose(): void {
    this.seq++;
    this.failures++;
  }

  /** The backend restarted: new instance, numbers from 1. */
  restart(): void {
    this.instance = randomUUID();
    this.seq = 0;
    this.failures = 0;
  }

  raw(message: string): Promise<number> {
    return this.redis.publish(REVOCATION_CHANNEL, message);
  }
}
