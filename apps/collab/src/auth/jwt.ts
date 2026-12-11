import { verify } from 'node:crypto';
import { JwksUnavailableError, type JwksCache } from './jwks.js';

/** The claims the collab server relies on (see backend AccessTokenService). */
export interface AccessClaims {
  /** User id. */
  sub: string;
  /** Session id. */
  sid: string;
  /** Expiry, seconds since the epoch. */
  exp: number;
}

export type TokenProblem = 'invalid' | 'expired' | 'unavailable';

export class TokenError extends Error {
  constructor(
    readonly problem: TokenProblem,
    message: string,
  ) {
    super(message);
  }
}

export interface VerifyOptions {
  keys: JwksCache;
  issuer: string;
  audience: string;
  nowMs?: number;
  leewaySeconds?: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function json(segment: string): Record<string, unknown> {
  const value: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('not an object');
  return value as Record<string, unknown>;
}

/**
 * Verifies a backend access token locally: RS256 only, a key from the backend's JWKS, our issuer
 * and audience, unexpired. This only filters out tokens that are certainly bad before the backend is
 * asked; the backend's authorize call stays the authority (it also checks the session and the
 * token version, which no signature can show).
 */
export async function verifyAccessToken(
  token: string,
  options: VerifyOptions,
): Promise<AccessClaims> {
  if (typeof token !== 'string' || token.length === 0 || token.length > 8192) {
    throw new TokenError('invalid', 'missing or oversized token');
  }
  const parts = token.split('.');
  if (parts.length !== 3) throw new TokenError('invalid', 'not a JWS');
  const [h, p, s] = parts as [string, string, string];

  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try {
    header = json(h);
    payload = json(p);
  } catch {
    throw new TokenError('invalid', 'malformed token');
  }
  // Only RS256 with a key id; "none", HMAC and anything with critical extensions are refused.
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || header.crit !== undefined) {
    throw new TokenError('invalid', 'unsupported token header');
  }

  let key;
  try {
    key = await options.keys.key(header.kid);
  } catch (e) {
    if (e instanceof JwksUnavailableError) throw new TokenError('unavailable', e.message);
    throw e;
  }
  if (!key) throw new TokenError('invalid', 'unknown key id');
  const signed = Buffer.from(`${h}.${p}`, 'ascii');
  const signature = Buffer.from(s, 'base64url');
  if (signature.length === 0 || !verify('RSA-SHA256', signed, key, signature)) {
    throw new TokenError('invalid', 'bad signature');
  }

  const now = (options.nowMs ?? Date.now()) / 1000;
  const leeway = options.leewaySeconds ?? 30;
  if (payload.iss !== options.issuer) throw new TokenError('invalid', 'wrong issuer');
  const aud = payload.aud;
  const audiences = Array.isArray(aud) ? aud : [aud];
  if (!audiences.includes(options.audience)) throw new TokenError('invalid', 'wrong audience');
  if (typeof payload.exp !== 'number') throw new TokenError('invalid', 'no expiry');
  if (now > payload.exp + leeway) throw new TokenError('expired', 'token expired');
  if (typeof payload.nbf === 'number' && now + leeway < payload.nbf) {
    throw new TokenError('invalid', 'token not yet valid');
  }
  if (typeof payload.sub !== 'string' || !UUID.test(payload.sub))
    throw new TokenError('invalid', 'bad subject');
  if (typeof payload.sid !== 'string' || !UUID.test(payload.sid))
    throw new TokenError('invalid', 'bad session');
  return { sub: payload.sub, sid: payload.sid, exp: payload.exp };
}
