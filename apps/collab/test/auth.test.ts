import { describe, expect, it } from 'vitest';
import { JwksCache } from '../src/auth/jwks.js';
import { TokenError, verifyAccessToken } from '../src/auth/jwt.js';
import { loadConfig } from '../src/config.js';
import {
  affects,
  parseRevocationEvent,
  type RevocationEvent,
} from '../src/extensions/revocation-events.js';
import { parseRoomName, roomName } from '../src/rooms.js';
import { keyFromLabel, verifyKeyValue } from './support/revocation-signing.js';
import { AUDIENCE, FakeBackend, ISSUER } from './support/fake-backend.js';

const USER = '0192f0b4-1e2a-7c3d-8e4f-5a6b7c8d9e0f';
const SID = '0192f0b4-1e2a-7c3d-8e4f-000000000001';

/** A JWKS served from memory, as the backend's endpoint would. */
function keysOf(backend: FakeBackend, opts: { fail?: () => boolean } = {}) {
  let fetches = 0;
  const cache = new JwksCache('http://backend.test/.well-known/jwks.json', {
    minRefreshMs: 0,
    fetchImpl: async () => {
      fetches++;
      if (opts.fail?.()) return new Response(null, { status: 503 });
      return Response.json({
        keys: backend.keys.map((k) => ({
          ...k.publicKey.export({ format: 'jwk' }),
          kid: k.kid,
          use: 'sig',
        })),
      });
    },
  });
  return { cache, fetches: () => fetches };
}

async function problem(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'accepted';
  } catch (e) {
    if (e instanceof TokenError) return e.problem;
    throw e;
  }
}

describe('verifyAccessToken', () => {
  const backend = new FakeBackend();
  const { cache } = keysOf(backend);
  const verify = (token: string, nowMs?: number) =>
    verifyAccessToken(token, {
      keys: cache,
      issuer: ISSUER,
      audience: AUDIENCE,
      ...(nowMs ? { nowMs } : {}),
    });

  it('accepts a valid RS256 token and returns its subject, session and expiry', async () => {
    const claims = await verify(backend.token(USER, { sessionId: SID }));
    expect(claims.sub).toBe(USER);
    expect(claims.sid).toBe(SID);
    expect(claims.exp).toBeGreaterThan(Date.now() / 1000);
  });

  it('refuses bad signatures, other keys, wrong issuer or audience, and other algorithms', async () => {
    const good = backend.token(USER, { sessionId: SID });
    const [h, p, sig] = good.split('.') as [string, string, string];
    const flipped = `${h}.${p}.${(sig[0] === 'A' ? 'B' : 'A') + sig.slice(1)}`;
    const hs256 = `${Buffer.from(JSON.stringify({ alg: 'HS256', kid: backend.keys[0]!.kid })).toString('base64url')}.${p}.${sig}`;
    const none = `${Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url')}.${p}.`;
    const crit = `${Buffer.from(JSON.stringify({ alg: 'RS256', kid: backend.keys[0]!.kid, crit: ['x'] })).toString('base64url')}.${p}.${sig}`;
    for (const [label, token] of Object.entries({
      flipped,
      'foreign key, same kid': backend.token(USER, {
        key: FakeBackend.foreignKey(backend.keys[0]!.kid),
      }),
      'unknown kid': backend.token(USER, { key: FakeBackend.foreignKey() }),
      'wrong issuer': backend.token(USER, { issuer: 'https://evil.example' }),
      'wrong audience': backend.token(USER, { audience: 'nope' }),
      hs256,
      none,
      crit,
      'two parts': `${h}.${p}`,
      'not json': `${h}.bm90IGpzb24.${sig}`,
      oversized: 'a'.repeat(9000),
    })) {
      expect(await problem(verify(token)), label).toBe('invalid');
    }
  });

  it('treats expiry with a small leeway', async () => {
    const token = backend.token(USER, { ttlSeconds: 60 });
    expect(await problem(verify(token, Date.now() + 80_000))).toBe('accepted'); // within 30 s
    expect(await problem(verify(token, Date.now() + 100_000))).toBe('expired');
  });

  it('refuses a token whose subject or session is not a UUID', async () => {
    expect(await problem(verify(backend.token('admin', { sessionId: SID })))).toBe('invalid');
    expect(await problem(verify(backend.token(USER, { sessionId: 'x' })))).toBe('invalid');
  });
});

describe('JwksCache', () => {
  it('fetches once, refetches for a new key id (rotation), and drops keys the backend dropped', async () => {
    const backend = new FakeBackend();
    const { cache, fetches } = keysOf(backend);
    const first = backend.keys[0]!;
    expect(await cache.key(first.kid)).toBeDefined();
    expect(await cache.key(first.kid)).toBeDefined();
    expect(fetches()).toBe(1);
    const next = backend.rotate();
    expect(await cache.key(next.kid)).toBeDefined();
    expect(fetches()).toBe(2);
    backend.keys = [next];
    await cache.refresh();
    expect(await cache.key(first.kid)).toBeUndefined();
  });

  it('reports the JWKS as unavailable rather than calling a token invalid', async () => {
    const backend = new FakeBackend();
    let down = true;
    const { cache } = keysOf(backend, { fail: () => down });
    const verify = (t: string) =>
      verifyAccessToken(t, { keys: cache, issuer: ISSUER, audience: AUDIENCE });
    expect(await problem(verify(backend.token(USER)))).toBe('unavailable');
    down = false;
    expect(await problem(verify(backend.token(USER)))).toBe('accepted');
  });
});

describe('room names', () => {
  const ws = '0192f0b4-1e2a-7c3d-8e4f-5a6b7c8d9e01';
  const doc = '0192f0b4-1e2a-7c3d-8e4f-5a6b7c8d9e02';

  it('parses only the canonical form', () => {
    expect(parseRoomName(roomName(ws, doc))).toEqual({ workspaceId: ws, documentId: doc });
    for (const bad of [
      `ws:${ws.toUpperCase()}:doc:${doc}`,
      `ws:${ws}:doc:${doc} `,
      `ws:${ws}:doc:${doc}:x`,
      `ws:${ws}:page:${doc}`,
      `ws::doc:${doc}`,
      '',
    ]) {
      expect(parseRoomName(bad), bad).toBeNull();
    }
  });
});

describe('revocation events', () => {
  const s = { userId: 'u1', sessionId: 's1', workspaceId: 'w1', documentId: 'd1' };

  it('parses the backend event shapes and nothing else', () => {
    expect(
      parseRevocationEvent('{"scope":"GRANT","workspaceId":"w1","documentId":"d1","userId":"u1"}'),
    ).toEqual({
      scope: 'GRANT',
      workspaceId: 'w1',
      documentId: 'd1',
      userId: 'u1',
    });
    expect(parseRevocationEvent('{"scope":"NEW"}')).toBeNull();
    expect(parseRevocationEvent('not json')).toBeNull();
    expect(parseRevocationEvent('{"scope":"MEMBER","workspaceId":"w1"}')).toBeNull();
  });

  it('matches each scope to the connections it can affect', () => {
    const yes: RevocationEvent[] = [
      { scope: 'DOCUMENT', workspaceId: 'w1', documentIds: ['x', 'd1'] },
      { scope: 'GRANT', workspaceId: 'w1', documentId: 'd1', userId: 'u1' },
      { scope: 'MEMBER', workspaceId: 'w1', userId: 'u1' },
      { scope: 'WORKSPACE', workspaceId: 'w1' },
      { scope: 'SESSION', userId: 'u1', sessionId: 's1' },
      { scope: 'USER', userId: 'u1' },
    ];
    const no: RevocationEvent[] = [
      { scope: 'DOCUMENT', workspaceId: 'w1', documentIds: ['x'] },
      { scope: 'GRANT', workspaceId: 'w1', documentId: 'd1', userId: 'u2' },
      { scope: 'GRANT', workspaceId: 'w1', documentId: 'd2', userId: 'u1' },
      { scope: 'MEMBER', workspaceId: 'w2', userId: 'u1' },
      { scope: 'WORKSPACE', workspaceId: 'w2' },
      { scope: 'SESSION', userId: 'u1', sessionId: 's2' },
      { scope: 'USER', userId: 'u2' },
    ];
    for (const e of yes) expect(affects(e, s), JSON.stringify(e)).toBe(true);
    for (const e of no) expect(affects(e, s), JSON.stringify(e)).toBe(false);
  });
});

describe('configuration', () => {
  it('refuses the development service token in production', () => {
    expect(() => loadConfig({ NODE_ENV: 'production' })).toThrow(/COLLAB_SERVICE_TOKEN/);
    expect(() => loadConfig({ NODE_ENV: 'production', COLLAB_SERVICE_TOKEN: 'short' })).toThrow(
      /COLLAB_SERVICE_TOKEN/,
    );
    expect(
      loadConfig({
        NODE_ENV: 'production',
        COLLAB_SERVICE_TOKEN: 'x'.repeat(40),
        // Production also needs the backend's revocation key (Phase 5 M2r; revocation-auth.test.ts).
        COLLAB_REVOCATION_VERIFY_KEYS: verifyKeyValue(keyFromLabel('prod-like')),
      }).COLLAB_SERVICE_TOKEN,
    ).toBe('x'.repeat(40));
    expect(loadConfig({}).COLLAB_SERVICE_TOKEN).toContain('dev-only');
  });
});
