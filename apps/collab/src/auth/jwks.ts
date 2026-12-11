import { createPublicKey, type JsonWebKey, type KeyObject } from 'node:crypto';

/** The JWKS could not be fetched and the key is not cached: the token can't be checked now. */
export class JwksUnavailableError extends Error {}

export interface JwksOptions {
  /** Shortest time between two fetches caused by an unknown `kid` (bounds fetch storms). */
  minRefreshMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * The backend's public signing keys (`/.well-known/jwks.json`), cached by key id. An unknown key
 * id triggers a refetch (key rotation), at most once per `minRefreshMs`; each fetch replaces the
 * whole set, so keys the backend dropped are dropped here too.
 */
export class JwksCache {
  private keys = new Map<string, KeyObject>();
  private lastFetch = 0;
  private lastFetchFailed = false;
  private inflight: Promise<void> | undefined;
  private readonly minRefreshMs: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly url: string,
    options: JwksOptions = {},
  ) {
    this.minRefreshMs = options.minRefreshMs ?? 10_000;
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /** The RSA key with this id, or undefined if the backend does not publish it. */
  async key(kid: string): Promise<KeyObject | undefined> {
    const cached = this.keys.get(kid);
    if (cached) return cached;
    if (this.lastFetch === 0 || Date.now() - this.lastFetch >= this.minRefreshMs) {
      await this.refresh();
    } else if (this.lastFetchFailed) {
      throw new JwksUnavailableError('JWKS unavailable');
    }
    return this.keys.get(kid);
  }

  refresh(): Promise<void> {
    this.inflight ??= this.fetchKeys().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  private async fetchKeys(): Promise<void> {
    let body: unknown;
    try {
      const res = await this.fetchImpl(this.url, { signal: AbortSignal.timeout(this.timeoutMs) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      body = await res.json();
    } catch (e) {
      // Keep what we have; a key we already know still verifies.
      this.lastFetch = Date.now();
      this.lastFetchFailed = true;
      throw new JwksUnavailableError(`JWKS fetch failed: ${(e as Error).message}`);
    }
    const next = new Map<string, KeyObject>();
    const list = (body as { keys?: unknown }).keys;
    if (Array.isArray(list)) {
      for (const jwk of list as Array<
        JsonWebKey & { kid?: unknown; use?: unknown; alg?: unknown }
      >) {
        if (jwk.kty !== 'RSA' || typeof jwk.kid !== 'string') continue;
        if (jwk.use !== undefined && jwk.use !== 'sig') continue;
        if (jwk.alg !== undefined && jwk.alg !== 'RS256') continue;
        try {
          next.set(jwk.kid, createPublicKey({ key: jwk, format: 'jwk' }));
        } catch {
          // A malformed entry is skipped, never fatal.
        }
      }
    }
    this.keys = next;
    this.lastFetch = Date.now();
    this.lastFetchFailed = false;
  }
}
