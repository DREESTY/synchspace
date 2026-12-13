import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { JwksCache } from '../../src/auth/jwks.js';
import { sleep, TestClient, waitFor, contentString } from '../support/client.js';
import { admin, fixture, newId, type Fixture } from '../support/db.js';
import { FakeBackend } from '../support/fake-backend.js';
import { startCollab, type Started } from '../support/harness.js';

const backend = new FakeBackend();
let running: Started[] = [];
let clients: TestClient[] = [];

beforeAll(() => backend.start());
afterAll(async () => {
  await backend.stop();
  await admin.end();
});
afterEach(async () => {
  for (const c of clients) await c.disconnect().catch(() => {});
  for (const s of running) await s.stop().catch(() => {});
  clients = [];
  running = [];
  backend.down = false;
  backend.jwksDown = false;
  backend.calls.length = 0;
});

async function start(env: Record<string, string> = {}, deps = {}): Promise<Started> {
  const s = await startCollab(backend, env, deps);
  running.push(s);
  return s;
}

async function open(s: Started, name: string, token: string): Promise<TestClient> {
  const c = await TestClient.open(s.url, name, token);
  clients.push(c);
  return c;
}

function room(s: Started, f: Fixture): string {
  return s.room(f.workspaceId, f.documentId);
}

describe('authentication', () => {
  it('opens read-write for EDIT and MANAGE, read-only for VIEW and COMMENT', async () => {
    const f = await fixture();
    const s = await start();
    backend.document(f.workspaceId, f.documentId);
    for (const [access, scope] of [
      ['EDIT', 'read-write'],
      ['MANAGE', 'read-write'],
      ['VIEW', 'readonly'],
      ['COMMENT', 'readonly'],
    ] as const) {
      const user = newId();
      backend.setAccess(user, f.documentId, access);
      const c = await open(s, room(s, f), backend.token(user));
      expect(c.state, access).toBe('authenticated');
      expect(c.scope, access).toBe(scope);
    }
  });

  it('refuses bad tokens locally, before asking the backend', async () => {
    const f = await fixture();
    const s = await start();
    const user = newId();
    backend.document(f.workspaceId, f.documentId);
    backend.setAccess(user, f.documentId, 'EDIT');
    const real = backend.token(user);
    const [h, p] = real.split('.') as [string, string, string];
    const none = `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${p}.`;
    const bad = {
      garbage: 'not-a-token',
      empty: '',
      'foreign key, same kid': backend.token(user, {
        key: FakeBackend.foreignKey(backend.keys[0]!.kid),
      }),
      'unknown kid': backend.token(user, { key: FakeBackend.foreignKey() }),
      expired: backend.token(user, { ttlSeconds: -120 }),
      'wrong issuer': backend.token(user, { issuer: 'https://evil.example' }),
      'wrong audience': backend.token(user, { audience: 'other-app' }),
      'alg none': none,
      'tampered payload': `${h}.${Buffer.from(JSON.stringify({ sub: newId() })).toString('base64url')}.${real.split('.')[2]}`,
    };
    for (const [label, token] of Object.entries(bad)) {
      const c = await open(s, room(s, f), token);
      expect(c.state, label).toBe('denied');
      expect(c.deniedReason, label).toBe('unauthenticated');
      expect(c.text(), label).toBe('');
    }
    expect(backend.calls).toHaveLength(0);
    expect(s.app.metrics.connectionsRefused.unauthenticated).toBe(Object.keys(bad).length);
    // The real token still works.
    expect((await open(s, room(s, f), real)).state).toBe('authenticated');
  });

  it('follows a JWKS key rotation', async () => {
    const f = await fixture();
    const s = await start();
    const user = newId();
    backend.document(f.workspaceId, f.documentId);
    backend.setAccess(user, f.documentId, 'EDIT');
    expect((await open(s, room(s, f), backend.token(user))).state).toBe('authenticated');
    const fetches = backend.jwksFetches;
    const next = backend.rotate();
    const c = await open(s, room(s, f), backend.token(user, { key: next }));
    expect(c.state).toBe('authenticated');
    expect(backend.jwksFetches).toBe(fetches + 1);
    // A key the backend dropped is dropped here at the next refresh.
    const old = backend.keys[1]!;
    backend.keys = [next];
    await open(s, room(s, f), backend.token(user, { key: FakeBackend.foreignKey() })); // unknown kid: refetch
    const stale = await open(s, room(s, f), backend.token(user, { key: old }));
    expect(stale.deniedReason).toBe('unauthenticated');
  });

  it('rate-limits JWKS refetches caused by unknown key ids', async () => {
    let fetches = 0;
    const keys = new JwksCache(`${backend.url}/.well-known/jwks.json`, {
      minRefreshMs: 60_000,
      fetchImpl: (input, init) => {
        fetches++;
        return fetch(input, init);
      },
    });
    await keys.key('a');
    for (let i = 0; i < 20; i++) await keys.key(randomUUID());
    expect(fetches).toBe(1);
  });

  it('accepts only canonical room names and asks the backend about exactly that room', async () => {
    const f = await fixture();
    const s = await start();
    const user = newId();
    backend.document(f.workspaceId, f.documentId);
    backend.setAccess(user, f.documentId, 'EDIT');
    const token = backend.token(user);
    for (const name of [
      'anything',
      `ws:${f.workspaceId}:doc:${f.documentId}:extra`,
      `ws:${f.workspaceId.toUpperCase()}:doc:${f.documentId}`,
      `doc:${f.documentId}`,
      `ws:${f.workspaceId}:doc:../${f.documentId}`,
    ]) {
      const c = await open(s, name, token);
      expect(c.deniedReason, name).toBe('not-found');
    }
    expect(backend.calls).toHaveLength(0);

    // The right document under another workspace's name: the backend says no.
    const other = await fixture();
    const crossed = await open(s, s.room(other.workspaceId, f.documentId), token);
    expect(crossed.deniedReason).toBe('not-found');
    expect(backend.calls.at(-1)).toMatchObject({
      workspaceId: other.workspaceId,
      documentId: f.documentId,
    });
  });

  it('never sends any content to a user the backend refuses (a workspace admin and a private page)', async () => {
    const f = await fixture();
    const s = await start();
    const owner = newId();
    const admin = newId();
    backend.document(f.workspaceId, f.documentId);
    backend.setAccess(owner, f.documentId, 'MANAGE');
    const o = await open(s, room(s, f), backend.token(owner));
    o.type('private diary entry');
    await o.waitPersisted();

    // The backend answers 404 for an admin on someone else's private page (decision C).
    const a = await open(s, room(s, f), backend.token(admin));
    expect(a.state).toBe('denied');
    expect(a.deniedReason).toBe('not-found');
    await sleep(300);
    expect(a.synced).toBe(false);
    expect(a.text()).toBe('');
    // And nothing it sends reaches the document.
    a.type('admin was here');
    await sleep(300);
    expect(o.text()).toBe('private diary entry');
  });

  it('treats a session the backend no longer accepts as unauthenticated', async () => {
    const f = await fixture();
    const s = await start();
    const user = newId();
    const sid = randomUUID();
    backend.document(f.workspaceId, f.documentId);
    backend.setAccess(user, f.documentId, 'EDIT');
    backend.revokedSessions.add(sid);
    const c = await open(s, room(s, f), backend.token(user, { sessionId: sid }));
    expect(c.deniedReason).toBe('unauthenticated');
  });

  it('fails closed when the backend or its keys are unavailable', async () => {
    const f = await fixture();
    const user = newId();
    backend.document(f.workspaceId, f.documentId);
    backend.setAccess(user, f.documentId, 'EDIT');

    const s = await start();
    backend.down = true;
    expect((await open(s, room(s, f), backend.token(user))).deniedReason).toBe('unavailable');
    backend.down = false;

    backend.jwksDown = true;
    const fresh = await start(); // nothing cached yet
    expect((await open(fresh, room(fresh, f), backend.token(user))).deniedReason).toBe(
      'unavailable',
    );
    backend.jwksDown = false;
  });

  it('closes a connection whose token expires without a fresh one', async () => {
    const f = await fixture();
    const s = await start({}, { tokenRefreshLeadMs: 1_000 });
    const user = newId();
    backend.document(f.workspaceId, f.documentId);
    backend.setAccess(user, f.documentId, 'EDIT');
    const c = await open(s, room(s, f), backend.token(user, { ttlSeconds: 2 }));
    expect(c.state).toBe('authenticated');
    await waitFor(() => c.tokenRequests > 0, 3_000, 'token request');
    expect(await c.waitClosed(4_000)).toBe('token-expired');
    // After the close nothing it sends is applied.
    c.type('late');
    await sleep(200);
    expect(
      (() => {
        const d = s.app.server.hocuspocus.documents.get(room(s, f));
        return d ? contentString(d) : '';
      })(),
    ).toBe('');
  });

  it('keeps a connection open when the client answers the token request with a fresh token', async () => {
    const f = await fixture();
    const s = await start({}, { tokenRefreshLeadMs: 1_000 });
    const user = newId();
    const sid = randomUUID();
    backend.document(f.workspaceId, f.documentId);
    backend.setAccess(user, f.documentId, 'EDIT');
    const c = await open(s, room(s, f), backend.token(user, { ttlSeconds: 2, sessionId: sid }));
    c.tokenSupplier = () => backend.token(user, { ttlSeconds: 600, sessionId: sid });
    await sleep(3_000);
    expect(c.state).toBe('authenticated');
    expect(c.tokenRequests).toBeGreaterThanOrEqual(1);
    c.type('still here');
    await c.waitPersisted();
    expect(s.app.access.openSessions()[0]!.expiresAt).toBeGreaterThan(Date.now() + 500_000);
  });

  it("closes a connection that switches to someone else's token", async () => {
    const f = await fixture();
    const s = await start();
    const user = newId();
    const other = newId();
    backend.document(f.workspaceId, f.documentId);
    backend.setAccess(user, f.documentId, 'EDIT');
    backend.setAccess(other, f.documentId, 'EDIT');
    const c = await open(s, room(s, f), backend.token(user));
    c.sendToken(backend.token(other));
    expect(await c.waitClosed()).toBe('unauthenticated');
  });
});
