import { createHash, createSecretKey, hkdfSync, type KeyObject } from 'node:crypto';
import { inspect } from 'node:util';

/**
 * Fan-out keys (Phase 5 M2b; docs/PHASE_5_FANOUT_SPEC_DRAFT.md §3).
 *
 * A configured secret (≥32 random bytes, base64 or base64url) is never used directly: the MAC key
 * is derived from it with HKDF-SHA256, and the key is known everywhere else by an 8-byte one-way
 * fingerprint, its *key id*, the only key-related value that may ever be logged.
 *
 * Nothing here logs, and no error message, `inspect`, `toString` or `toJSON` output contains a
 * secret, its decoded bytes or the derived key.
 */

export const MIN_SECRET_BYTES = 32;
export const KEY_ID_BYTES = 8;
/** At most this many keys accepted besides the active one (rotation, §3.4). */
export const MAX_ACCEPTED_KEYS = 2;

const HKDF_SALT = Buffer.from('syncspace/collab-fanout', 'utf8');
const HKDF_INFO = Buffer.from('v1/hmac', 'utf8');
const KEY_ID_TAG = Buffer.from('syncspace/collab-fanout/v1/key-id', 'utf8');

/**
 * The development fan-out secret: 32 bytes spelling out what it is. Accepted only outside
 * production (like the development service token); production refuses it.
 */
export const DEV_FANOUT_SECRET = Buffer.from('dev-only-fanout-secret-change-me', 'utf8').toString(
  'base64',
);

/** A configuration error. Its message names the variable and the broken rule, never a value. */
export class FanoutConfigError extends Error {
  constructor(variable: string, rule: string) {
    super(`Invalid collab configuration: ${variable} ${rule}`);
    this.name = 'FanoutConfigError';
  }
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/**
 * Decodes a configured secret, enforcing the format and strength rules (§3.3). `variable` names
 * the setting in error messages; the value never appears in them.
 */
export function decodeSecret(variable: string, value: string): Buffer {
  const text = value.trim();
  let bytes: Buffer;
  if (BASE64.test(text) && text.length % 4 === 0) {
    bytes = Buffer.from(text, 'base64');
  } else if (BASE64URL.test(text) && text.length % 4 !== 1) {
    bytes = Buffer.from(text, 'base64url');
  } else {
    throw new FanoutConfigError(variable, 'must be base64 or base64url');
  }
  if (bytes.length < MIN_SECRET_BYTES) {
    throw new FanoutConfigError(
      variable,
      `must decode to at least ${MIN_SECRET_BYTES} random bytes (generate with: openssl rand -base64 32)`,
    );
  }
  if (bytes.every((b) => b === bytes[0])) {
    throw new FanoutConfigError(variable, 'must not be a single repeated byte');
  }
  return bytes;
}

/** One derived fan-out key. The MAC key lives in a KeyObject and is never exposed. */
export class FanoutKey {
  /** 8-byte fingerprint, safe to log and put on the wire. */
  readonly id: Buffer;
  readonly macKey: KeyObject;

  private constructor(id: Buffer, macKey: KeyObject) {
    this.id = id;
    this.macKey = macKey;
  }

  /** Derives the MAC key and the key id from decoded secret bytes. */
  static derive(secret: Buffer): FanoutKey {
    const raw = Buffer.from(hkdfSync('sha256', secret, HKDF_SALT, HKDF_INFO, 32));
    const id = createHash('sha256')
      .update(KEY_ID_TAG)
      .update(raw)
      .digest()
      .subarray(0, KEY_ID_BYTES);
    const key = new FanoutKey(Buffer.from(id), createSecretKey(raw));
    raw.fill(0);
    return key;
  }

  get idHex(): string {
    return this.id.toString('hex');
  }

  toString(): string {
    return `FanoutKey(${this.idHex})`;
  }

  toJSON(): { keyId: string } {
    return { keyId: this.idHex };
  }

  [inspect.custom](): string {
    return this.toString();
  }
}

/** The active key (signs, and is accepted) and up to two more accepted keys (§3.4). */
export class Keyring {
  readonly active: FanoutKey;
  private readonly byId: Map<string, FanoutKey>;

  private constructor(active: FanoutKey, accepted: FanoutKey[]) {
    this.active = active;
    this.byId = new Map([active, ...accepted].map((k) => [k.idHex, k]));
  }

  /**
   * Builds the keyring from configured values (already-decoded secrets), enforcing the
   * rotation rules: at most {@link MAX_ACCEPTED_KEYS} accepted keys and no key given twice.
   */
  static of(active: Buffer, accepted: Buffer[] = []): Keyring {
    if (accepted.length > MAX_ACCEPTED_KEYS) {
      throw new FanoutConfigError(
        'COLLAB_FANOUT_SECRETS_ACCEPTED',
        `must list at most ${MAX_ACCEPTED_KEYS} secrets`,
      );
    }
    const activeKey = FanoutKey.derive(active);
    const seen = new Set([activeKey.idHex]);
    const acceptedKeys = accepted.map((secret) => {
      const k = FanoutKey.derive(secret);
      if (seen.has(k.idHex)) {
        throw new FanoutConfigError(
          'COLLAB_FANOUT_SECRETS_ACCEPTED',
          'must not repeat a secret (or the active COLLAB_FANOUT_SECRET)',
        );
      }
      seen.add(k.idHex);
      return k;
    });
    return new Keyring(activeKey, acceptedKeys);
  }

  /** The key with this id, or undefined. `id` comes off the wire: any length is handled. */
  get(id: Uint8Array): FanoutKey | undefined {
    if (id.length !== KEY_ID_BYTES) return undefined;
    return this.byId.get(Buffer.from(id.buffer, id.byteOffset, id.byteLength).toString('hex'));
  }

  /** Ids of every accepted key (the active one first): for heartbeats, health and logs. */
  get ids(): string[] {
    return [...this.byId.keys()];
  }

  toString(): string {
    return `Keyring(active ${this.active.idHex}; accepted ${this.ids.join(', ')})`;
  }

  toJSON(): { active: string; accepted: string[] } {
    return { active: this.active.idHex, accepted: this.ids };
  }

  [inspect.custom](): string {
    return this.toString();
  }
}
