import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { REVOCATION_CHANNEL } from '../../src/extensions/revocation-events.js';
import { DocumentStore } from '../../src/persistence/store.js';
import { sleep, TestClient, waitFor, contentString } from '../support/client.js';
import { admin, COLLAB_URL, fixture, newId, REDIS_URL, type Fixture } from '../support/db.js';
import { FakeBackend } from '../support/fake-backend.js';
import { startCollab, type Started } from '../support/harness.js';
import { TestRevocationPublisher } from '../support/revocation-signing.js';

const backend = new FakeBackend();
const pub = new Redis(REDIS_URL);
/** Signs and numbers events as the backend does (Phase 5 M2r). */
const rev = new TestRevocationPublisher(pub);
let running: Started[] = [];
let clients: TestClient[] = [];

beforeAll(() => backend.start());
afterAll(async () => {
  await backend.stop();
  await admin.end();
  pub.disconnect();
});
afterEach(async () => {
  for (const c of clients) await c.disconnect().catch(() => {});
  for (const s of running) await s.stop().catch(() => {});
  clients = [];
  running = [];
  backend.down = false;
  backend.calls.length = 0;
});

async function start(env: Record<string, string> = {}): Promise<Started> {
  const s = await startCollab(backend, env);
  running.push(s);
  return s;
}

/** Waits until the server's subscription is live (a probe event reaches at least one subscriber). */
async function subscribed(): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const receivers = await rev.publish({ scope: 'USER', userId: randomUUID() });
    if (receivers > 0) return;
    await sleep(25);
  }
  throw new Error('collab server never subscribed');
}

function publish(event: Record<string, unknown>): Promise<number> {
  return rev.publish(event);
}

async function join(
  s: Started,
  f: Fixture,
  access: 'VIEW' | 'COMMENT' | 'EDIT' = 'EDIT',
  userId = newId(),
  sessionId = randomUUID(),
): Promise<TestClient> {
  backend.document(f.workspaceId, f.documentId);
  backend.setAccess(userId, f.documentId, access);
  const c = await TestClient.open(
    s.url,
    s.room(f.workspaceId, f.documentId),
    backend.token(userId, { sessionId }),
  );
  clients.push(c);
  expect(c.state).toBe('authenticated');
  return c;
}

function userOf(c: TestClient): string {
  return JSON.parse(Buffer.from(c.token.split('.')[1]!, 'base64url').toString()).sub as string;
}

function serverText(s: Started, f: Fixture): string {
  const d = s.app.server.hocuspocus.documents.get(s.room(f.workspaceId, f.documentId));
  return d ? contentString(d) : '';
}

async function storedText(documentId: string): Promise<string> {
  const pool = new pg.Pool({ connectionString: COLLAB_URL, max: 1 });
  try {
    const stored = await new DocumentStore(pool).load(documentId);
    const doc = new Y.Doc();
    for (const u of stored.updates) Y.applyUpdate(doc, u);
    return contentString(doc);
  } finally {
    await pool.end();
  }
}

describe('revocation', () => {
  it("removes a revoked user's presence for everyone else", async () => {
    const f = await fixture();
    const s = await start();
    await subscribed();
    const owner = await join(s, f, 'EDIT');
    const grantee = await join(s, f, 'EDIT');
    grantee.sendPresence([{ clock: 1, state: { user: {}, cursor: null } }]);
    await owner.waitPresence((p) => !!p.get(grantee.doc.clientID), 'grantee presence');

    backend.setAccess(userOf(grantee), f.documentId, null);
    await publish({
      scope: 'GRANT',
      workspaceId: f.workspaceId,
      documentId: f.documentId,
      userId: userOf(grantee),
    });
    expect(await grantee.waitClosed(1_000)).toBe('access-revoked');
    await owner.waitPresence(
      (p) => p.get(grantee.doc.clientID) === null,
      'presence removed',
      2_000,
    );
  });

  it('closes a connection within a second of its grant being revoked', async () => {
    const f = await fixture();
    const s = await start();
    await subscribed();
    const owner = await join(s, f, 'EDIT');
    const grantee = await join(s, f, 'EDIT');
    grantee.type('mine ');
    await owner.waitText('mine ');

    backend.setAccess(userOf(grantee), f.documentId, null);
    const t0 = Date.now();
    await publish({
      scope: 'GRANT',
      workspaceId: f.workspaceId,
      documentId: f.documentId,
      userId: userOf(grantee),
    });
    expect(await grantee.waitClosed(1_000)).toBe('access-revoked');
    expect(Date.now() - t0).toBeLessThan(1_000);
    // The owner is untouched.
    expect(owner.state).toBe('authenticated');
    expect(s.app.access.openSessions()).toHaveLength(1);
  });

  it('applies nothing a revoked user sends after the event arrives, even while the backend is still deciding', async () => {
    const f = await fixture();
    const s = await start();
    await subscribed();
    const owner = await join(s, f, 'EDIT');
    const mallory = await join(s, f, 'EDIT');
    mallory.type('before ');
    await owner.waitText('before ');
    await mallory.waitPersisted();

    // The backend has committed the revocation; its answer to the re-check is held back.
    backend.setAccess(userOf(mallory), f.documentId, null);
    const release = backend.hold();
    const events = s.app.metrics.revocationEvents;
    await publish({ scope: 'MEMBER', workspaceId: f.workspaceId, userId: userOf(mallory) });
    await waitFor(() => s.app.metrics.revocationEvents > events, 2_000, 'event received');
    await waitFor(() => backend.calls.some((c) => c.purpose === 'RECHECK'), 2_000, 'recheck asked');

    // Writes sent while the re-check is in flight: queued behind it, never applied.
    mallory.type('AFTER-1 ', 7);
    mallory.type('AFTER-2 ', 15);
    await sleep(300);
    expect(serverText(s, f)).toBe('before ');
    expect(owner.text()).toBe('before ');

    release();
    expect(await mallory.waitClosed()).toBe('access-revoked');
    mallory.type('AFTER-3 ', 23);
    await sleep(300);
    expect(serverText(s, f)).toBe('before ');
    expect(owner.text()).toBe('before ');
    owner.type('!', owner.text().length);
    await owner.waitPersisted();
    expect(await storedText(f.documentId)).toBe('before !');
  });

  it('switches a downgraded connection to read-only at once, without closing it', async () => {
    const f = await fixture();
    const s = await start();
    await subscribed();
    const owner = await join(s, f, 'EDIT');
    const user = await join(s, f, 'EDIT');
    user.type('edit ');
    await owner.waitText('edit ');

    backend.setAccess(userOf(user), f.documentId, 'VIEW'); // e.g. demoted to workspace VIEWER
    await publish({ scope: 'MEMBER', workspaceId: f.workspaceId, userId: userOf(user) });
    await waitFor(() => user.stateless.some((m) => m.type === 'access'), 2_000, 'access message');
    expect(user.stateless.find((m) => m.type === 'access')).toMatchObject({
      access: 'VIEW',
      readOnly: true,
    });
    expect(user.state).toBe('authenticated');

    const refusals = user.syncStatus.filter((x) => !x).length;
    user.type('ignored ', 5);
    await waitFor(() => user.syncStatus.filter((x) => !x).length > refusals, 2_000, 'refusal');
    expect(serverText(s, f)).toBe('edit ');
    owner.type('more', 5);
    // Merged with its own refused local text, in an order that depends on client ids.
    await waitFor(() => user.text().includes('more'), 2_000, 'still receives');

    // And back: an upgrade is applied the same way.
    backend.setAccess(userOf(user), f.documentId, 'EDIT');
    await publish({
      scope: 'GRANT',
      workspaceId: f.workspaceId,
      documentId: f.documentId,
      userId: userOf(user),
    });
    await waitFor(
      () => user.stateless.filter((m) => m.type === 'access').length === 2,
      2_000,
      'upgrade',
    );
    expect(user.stateless.filter((m) => m.type === 'access')[1]).toMatchObject({
      access: 'EDIT',
      readOnly: false,
    });
  });

  it('a stale client replaying its old updates after revocation is refused, and nothing is stored (Phase 6 M4)', async () => {
    const f = await fixture();
    const s = await start();
    await subscribed();
    const owner = await join(s, f, 'EDIT');
    const stale = await join(s, f, 'EDIT');
    stale.type('before ');
    await stale.waitPersisted();
    // Its device goes offline; edits are made there, and access is withdrawn meanwhile.
    await stale.disconnect();
    stale.type('offline ', 7);
    const replay = Y.encodeStateAsUpdate(stale.doc);
    backend.setAccess(userOf(stale), f.documentId, null);
    await publish({
      scope: 'GRANT',
      workspaceId: f.workspaceId,
      documentId: f.documentId,
      userId: userOf(stale),
    });

    // Back with everything it has, sent in every way the protocol knows, without waiting for
    // permission: refused, before and after.
    const back = new TestClient(s.url, stale.name, stale.token, stale.doc);
    clients.push(back);
    await back.connect();
    expect(back.state).toBe('denied');
    expect(back.deniedReason).toBe('not-found'); // what a new connection is told of any page it may not read
    back.sendSyncStep2(replay);
    back.sendUpdate(replay);
    await sleep(300);
    expect(serverText(s, f)).toBe('before ');
    expect(owner.text()).toBe('before ');

    // Read access only: connected, the replay is answered "not applied", twice.
    backend.setAccess(userOf(stale), f.documentId, 'VIEW');
    const viewer = new TestClient(s.url, stale.name, stale.token, new Y.Doc());
    clients.push(viewer);
    await viewer.connect();
    expect(viewer.scope).toBe('readonly');
    viewer.syncStatus.length = 0;
    viewer.sendSyncStep2(replay);
    viewer.sendUpdate(replay);
    await waitFor(() => viewer.syncStatus.length >= 2, 2_000, 'both answered');
    expect(viewer.syncStatus).toEqual([false, false]);

    owner.type('!', owner.text().length);
    await owner.waitPersisted();
    expect(await storedText(f.documentId)).toBe('before !');
  });

  it('scopes each kind of event to the connections it can affect', async () => {
    const f = await fixture();
    const g = await fixture(); // another workspace
    const s = await start();
    await subscribed();
    const user = newId();
    const sidA = randomUUID();
    const sidB = randomUUID();
    const a1 = await join(s, f, 'EDIT', user, sidA);
    const a2 = await join(s, f, 'EDIT', user, sidB);
    const bystander = await join(s, f, 'EDIT');
    const elsewhere = await join(s, g, 'EDIT', user, sidB);

    // SESSION: only that session's connections.
    backend.revokedSessions.add(sidA);
    await publish({ scope: 'SESSION', userId: user, sessionId: sidA });
    expect(await a1.waitClosed()).toBe('unauthenticated');
    await sleep(200);
    expect([a2.state, bystander.state, elsewhere.state]).toEqual([
      'authenticated',
      'authenticated',
      'authenticated',
    ]);

    // WORKSPACE: everyone in that workspace, nobody elsewhere.
    backend.setAccess(userOf(bystander), f.documentId, null);
    backend.setAccess(user, f.documentId, null);
    await publish({ scope: 'WORKSPACE', workspaceId: f.workspaceId });
    expect(await a2.waitClosed()).toBe('access-revoked');
    expect(await bystander.waitClosed()).toBe('access-revoked');
    await sleep(200);
    expect(elsewhere.state).toBe('authenticated');

    // USER: every connection of that user (a password change bumps the token version).
    backend.revokedSessions.add(sidB);
    await publish({ scope: 'USER', userId: user });
    expect(await elsewhere.waitClosed()).toBe('unauthenticated');
  });

  it('closes every connection to a document that is trashed or purged', async () => {
    const f = await fixture();
    const s = await start();
    await subscribed();
    const a = await join(s, f, 'EDIT');
    const b = await join(s, f, 'VIEW');
    backend.setAccess(userOf(a), f.documentId, null);
    backend.setAccess(userOf(b), f.documentId, null);
    await publish({
      scope: 'DOCUMENT',
      workspaceId: f.workspaceId,
      documentIds: [newId(), f.documentId],
    });
    expect(await a.waitClosed()).toBe('access-revoked');
    expect(await b.waitClosed()).toBe('access-revoked');
  });

  it('does not let a user in on an answer that predates a revocation (event during the connect check)', async () => {
    const f = await fixture();
    const s = await start();
    await subscribed();
    const user = newId();
    backend.document(f.workspaceId, f.documentId);
    backend.setAccess(user, f.documentId, 'EDIT');

    const release = backend.hold();
    const pending = TestClient.open(
      s.url,
      s.room(f.workspaceId, f.documentId),
      backend.token(user),
    );
    await waitFor(() => backend.calls.length === 1, 2_000, 'connect check');
    // The revocation commits and its event arrives while the connect check is in flight.
    const events = s.app.metrics.revocationEvents;
    await publish({
      scope: 'GRANT',
      workspaceId: f.workspaceId,
      documentId: f.documentId,
      userId: user,
    });
    await waitFor(() => s.app.metrics.revocationEvents > events, 2_000, 'event');
    // The in-flight call answers as of before the revocation ("yes"); any later one as of after.
    backend.beforeAnswer = (_call, index) => {
      if (index >= 1) backend.setAccess(user, f.documentId, null);
    };
    release();
    const c = await pending;
    clients.push(c);
    backend.beforeAnswer = undefined;

    expect(backend.calls.map((x) => x.purpose)).toEqual(['CONNECT', 'RECHECK']);
    expect(c.state).toBe('denied');
    expect(c.deniedReason).toBe('not-found');
    expect(c.synced).toBe(false);
    expect(s.app.access.openSessions()).toHaveLength(0);
  });

  it('closes revoked connections by periodic re-check when Redis is down', async () => {
    const f = await fixture();
    const s = await start({ REDIS_URL: 'redis://127.0.0.1:1', COLLAB_RECHECK_INTERVAL_MS: '200' });
    const user = await join(s, f, 'EDIT');
    user.type('ok');
    await user.waitPersisted();
    backend.setAccess(userOf(user), f.documentId, null); // no event can arrive
    expect(await user.waitClosed(2_000)).toBe('access-revoked');
  });

  it('re-checks every room after the subscription reconnects, in case an event was lost', async () => {
    const f = await fixture();
    const s = await start();
    await subscribed();
    const user = await join(s, f, 'EDIT');
    backend.setAccess(userOf(user), f.documentId, null); // the event for this is "lost"
    await sleep(300);
    expect(user.state).toBe('authenticated');
    // Drop the server's subscriber connection; ioredis reconnects and re-subscribes.
    await pub.call('CLIENT', 'KILL', 'TYPE', 'pubsub');
    expect(await user.waitClosed(5_000)).toBe('access-revoked');
  });

  it('fails closed on event-driven re-checks and open on periodic ones when the backend is unreachable', async () => {
    const f = await fixture();
    const s = await start({ COLLAB_RECHECK_INTERVAL_MS: '200' });
    await subscribed();
    const a = await join(s, f, 'EDIT');
    const b = await join(s, f, 'EDIT');
    backend.down = true;
    await sleep(700); // several periodic re-checks fail: nobody is closed for a backend blip
    expect([a.state, b.state]).toEqual(['authenticated', 'authenticated']);
    await publish({
      scope: 'GRANT',
      workspaceId: f.workspaceId,
      documentId: f.documentId,
      userId: userOf(a),
    });
    expect(await a.waitClosed()).toBe('unavailable');
    expect(b.state).toBe('authenticated');
  });

  it('re-checks everything on a message it does not understand', async () => {
    const f = await fixture();
    const s = await start();
    await subscribed();
    const user = await join(s, f, 'EDIT');
    backend.setAccess(userOf(user), f.documentId, null);
    await rev.publish({ scope: 'SOMETHING_NEW' }); // authentic, from a newer backend
    expect(await user.waitClosed()).toBe('access-revoked');
  });

  it('ignores messages that are not signed by the backend: no re-check, no backend call (R1, R5)', async () => {
    const f = await fixture();
    const s = await start();
    await subscribed();
    const user = await join(s, f, 'EDIT');
    backend.setAccess(userOf(user), f.documentId, null);
    const calls = backend.calls.length;
    const forged = [
      '{"scope":"SOMETHING_NEW"}',
      JSON.stringify({ scope: 'WORKSPACE', workspaceId: f.workspaceId }),
      JSON.stringify({ scope: 'USER', userId: userOf(user) }),
      'garbage',
    ];
    for (let i = 0; i < 250; i++) await pub.publish(REVOCATION_CHANNEL, forged[i % forged.length]!);
    // A real event after them still works (they consumed nothing, not even a sequence number).
    await sleep(200);
    expect(backend.calls.length).toBe(calls);
    expect(user.state).toBe('authenticated');
    expect(s.app.metrics.revocationRejected['malformed']).toBe(250);
    await publish({ scope: 'USER', userId: userOf(user) });
    expect(await user.waitClosed()).toBe('access-revoked');
  });
});
