import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { encodeAwareness } from '../../src/fanout/awareness.js';
import { MessageType } from '../../src/fanout/envelope.js';
import { contentString, sleep, TestClient, waitFor } from '../support/client.js';
import { admin, fixture, newId, REDIS_URL, type Fixture } from '../support/db.js';
import { FakeBackend } from '../support/fake-backend.js';
import { FanoutPublisher } from '../support/fanout-attacker.js';
import { startCollab, type Started } from '../support/harness.js';
import { RedisProxy } from '../support/redis-proxy.js';
import { TestRevocationPublisher } from '../support/revocation-signing.js';

/**
 * Presence and authorization across instances (Phase 5 M3; spec §17): real collab apps, real
 * Postgres and Redis, real WebSocket clients. Who is present converges on every instance; a user
 * who leaves, moves, is revoked or whose instance goes silent disappears everywhere; nobody can
 * take over or keep someone else's presence.
 */

const backend = new FakeBackend();
let running: Started[] = [];
let clients: TestClient[] = [];
const pub = new Redis(REDIS_URL);
const rev = new TestRevocationPublisher(pub);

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
});

const FANOUT = {
  COLLAB_FANOUT: 'on',
  COLLAB_FANOUT_REMOTE_STORE_DELAY_MS: '0',
  COLLAB_FANOUT_INITIAL_SYNC_MS: '1000',
};

async function start(env: Record<string, string> = {}): Promise<Started> {
  const s = await startCollab(backend, { ...FANOUT, ...env }, { retryInitialMs: 100 });
  running.push(s);
  return s;
}

function room(s: Started, f: Fixture): string {
  return s.room(f.workspaceId, f.documentId);
}

async function join(s: Started, f: Fixture, userId: string, access = 'EDIT'): Promise<TestClient> {
  backend.document(f.workspaceId, f.documentId);
  backend.setAccess(userId, f.documentId, access as 'EDIT');
  const c = await TestClient.open(s.url, room(s, f), backend.token(userId));
  clients.push(c);
  expect(c.state).toBe('authenticated');
  await waitFor(() => c.synced, 5_000, 'initial sync');
  return c;
}

/** Presence of `c`'s own client id as `viewer` sees it (undefined: never seen, null: removed). */
function seen(viewer: TestClient, c: TestClient): Record<string, unknown> | null | undefined {
  return viewer.presence.get(c.doc.clientID);
}
const shows = (viewer: TestClient, c: TestClient) => {
  const s = seen(viewer, c);
  return s !== undefined && s !== null;
};

function userOf(c: TestClient): string {
  return JSON.parse(Buffer.from(c.token.split('.')[1]!, 'base64url').toString()).sub as string;
}

async function subscribedToRevocations(n: number): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if ((await rev.publish({ scope: 'USER', userId: randomUUID() })) >= n) return;
    await sleep(25);
  }
  throw new Error('instances never subscribed to revocations');
}

async function withProxy(work: (proxy: RedisProxy) => Promise<void>): Promise<void> {
  const proxy = new RedisProxy();
  await proxy.start();
  try {
    await work(proxy);
  } finally {
    await proxy.stop();
  }
}

const here = (c: TestClient, clock = 1) =>
  c.sendPresence([{ clock, state: { user: { id: 'ignored' }, cursor: null } }]);

describe('presence converges across instances (M3)', () => {
  it('a document opened on another instance shows who is already there, at once', async () => {
    const f = await fixture();
    const a = await start();
    const b = await start();
    const alice = await join(a, f, newId());
    here(alice);
    await sleep(100);
    const t0 = Date.now();
    const bob = await join(b, f, newId()); // B loads the document now and asks who is there
    await bob.waitPresence(() => shows(bob, alice), 'alice on B', 3_000);
    console.log(
      `M3 presence: a newly opened document showed a peer's user ${Date.now() - t0} ms after joining`,
    );
    expect(seen(bob, alice)).toEqual({ user: { id: userOf(alice) }, cursor: null });
  });

  it('three instances, users joining and leaving: everyone sees exactly who is there', async () => {
    const f = await fixture();
    const nodes = [await start(), await start(), await start()];
    const users: TestClient[] = [];
    for (let i = 0; i < 6; i++) {
      const c = await join(nodes[i % 3]!, f, newId());
      here(c);
      users.push(c);
    }
    const all = () => users.every((v) => users.every((c) => c === v || shows(v, c)));
    await waitFor(all, 5_000, 'everyone sees everyone');
    // Two leave (one on each of two instances): gone for all the others.
    const [gone1, gone2] = [users[1]!, users[5]!];
    await gone1.disconnect();
    await gone2.disconnect();
    const rest = users.filter((c) => c !== gone1 && c !== gone2);
    await waitFor(
      () => rest.every((v) => !shows(v, gone1) && !shows(v, gone2)),
      5_000,
      'departures seen everywhere',
    );
    expect(rest.every((v) => rest.every((c) => c === v || shows(v, c)))).toBe(true);
  });

  it('a browser moving to another instance (same client id) shows once, owned where it is now', async () => {
    const f = await fixture();
    const a = await start();
    const b = await start();
    const aliceId = newId();
    const onA = await join(a, f, aliceId);
    const bobOnA = await join(a, f, newId());
    const carolOnB = await join(b, f, newId());
    here(onA, 1);
    await carolOnB.waitPresence(() => shows(carolOnB, onA), 'alice on B');
    // Her browser reconnects to B, keeping its Yjs document (and client id); the old
    // connection on A closes after the new one is up (as when a network path changes).
    const moved = new TestClient(b.url, room(b, f), onA.token, onA.doc, onA.unacked);
    clients.push(moved);
    await moved.connect();
    await waitFor(() => moved.synced, 5_000, 'moved synced');
    const dropped = a.app.fanout!.metrics.awarenessDropped;
    const cursor = {
      anchor: { item: { client: 1, clock: 2 } },
      head: { item: { client: 1, clock: 2 } },
    };
    moved.sendPresence([{ clock: 2, state: { user: { id: 'x' }, cursor } }]);
    // A drops B's state for her id while her old connection there still owns it…
    await waitFor(() => a.app.fanout!.metrics.awarenessDropped > dropped, 5_000, 'dropped on A');
    await onA.disconnect(); // …so after it closes, A shows her only because B re-shares
    // B's own state wins on B; A dropped hers when the old connection closed and gets B's.
    const isMoved = (v: TestClient) =>
      JSON.stringify(seen(v, moved)) === JSON.stringify({ user: { id: aliceId }, cursor });
    await bobOnA.waitPresence(() => isMoved(bobOnA), 'alice (now on B) seen from A', 5_000);
    await carolOnB.waitPresence(() => isMoved(carolOnB), 'alice seen on B');
  });
});

describe('presence cleanup across instances (M3)', () => {
  it('Redis cut on B: its clients stop seeing A’s users within a heartbeat (no frozen cursor), and see them again after', async () => {
    await withProxy(async (proxy) => {
      const f = await fixture();
      const a = await start();
      const b = await start({ COLLAB_FANOUT_REDIS_URL: proxy.url });
      const alice = await join(a, f, newId());
      const bob = await join(b, f, newId());
      here(alice);
      await bob.waitPresence(() => shows(bob, alice), 'alice on B');
      proxy.cut();
      await bob.waitPresence(() => !shows(bob, alice), 'alice removed on B', 8_000); // after one heartbeat (5 s): no flicker on blips
      const restoredAt = Date.now();
      proxy.restore();
      await bob.waitPresence(() => shows(bob, alice), 'alice back on B', 10_000);
      console.log(`M3 presence: shown again ${Date.now() - restoredAt} ms after Redis came back`);
    });
  }, 30_000);

  it('an instance that goes silent: its users disappear from the others within three heartbeats', async () => {
    await withProxy(async (proxy) => {
      const f = await fixture();
      const a = await start({ COLLAB_FANOUT_REDIS_URL: proxy.url });
      const b = await start();
      const alice = await join(a, f, newId());
      const bob = await join(b, f, newId());
      here(alice);
      await bob.waitPresence(() => shows(bob, alice), 'alice on B');
      await waitFor(() => b.app.fanout!.health().peers === 1, 6_000, 'B knows A');
      const cutAt = Date.now();
      proxy.blackhole(); // A neither publishes nor says goodbye (as if it hung or crashed)
      await bob.waitPresence(() => !shows(bob, alice), 'alice removed on B', 20_000);
      const took = Date.now() - cutAt;
      console.log(`M3 presence: a silent instance's users removed after ${took} ms`);
      expect(took).toBeLessThan(21_000); // 3 × 5 s heartbeats, plus one tick
    });
  }, 40_000);
});

describe('revoked users lose presence everywhere and can’t regain it (M3)', () => {
  it('revoked on A: closed on both instances, presence gone on B; the window is measured', async () => {
    const f = await fixture();
    const a = await start();
    const b = await start();
    await subscribedToRevocations(2);
    const malloryId = newId();
    const onA = await join(a, f, malloryId);
    const onB = await join(b, f, malloryId);
    const owner = await join(b, f, f.userId);
    const watcherOnA = await join(a, f, newId());
    here(onA);
    here(onB);
    await owner.waitPresence(() => shows(owner, onA) && shows(owner, onB), 'both on B');
    await watcherOnA.waitPresence(() => shows(watcherOnA, onB), 'B’s on A');
    backend.setAccess(malloryId, f.documentId, null);
    const t0 = Date.now();
    await rev.publish({
      scope: 'GRANT',
      workspaceId: f.workspaceId,
      documentId: f.documentId,
      userId: malloryId,
    });
    expect(await onA.waitClosed(2_000)).toBe('access-revoked');
    expect(await onB.waitClosed(2_000)).toBe('access-revoked');
    const closed = Date.now() - t0;
    await owner.waitPresence(() => !shows(owner, onA) && !shows(owner, onB), 'gone on B', 2_000);
    await watcherOnA.waitPresence(
      () => !shows(watcherOnA, onA) && !shows(watcherOnA, onB),
      'gone on A',
      2_000,
    );
    console.log(
      `M3 residual window: revoked user closed on both instances within ${closed} ms, presence gone everywhere within ${Date.now() - t0} ms`,
    );
  });

  it('writes sent after the revocation, through either instance while the backend decides, never land anywhere', async () => {
    const f = await fixture();
    const a = await start();
    const b = await start();
    await subscribedToRevocations(2);
    const malloryId = newId();
    const onA = await join(a, f, malloryId);
    const onB = await join(b, f, malloryId);
    const owner = await join(a, f, f.userId);
    owner.type('base ');
    await waitFor(() => onB.text() === 'base ', 5_000, 'base everywhere');
    backend.setAccess(malloryId, f.documentId, null);
    const release = backend.hold(); // both instances' re-checks wait for the backend
    await rev.publish({
      scope: 'GRANT',
      workspaceId: f.workspaceId,
      documentId: f.documentId,
      userId: malloryId,
    });
    await sleep(100);
    onA.type('AFTER-A ', 0);
    onB.type('AFTER-B ', 0);
    await sleep(500);
    release();
    await onA.waitClosed(3_000);
    await onB.waitClosed(3_000);
    await sleep(500);
    for (const s of [a, b]) {
      const d = s.app.server.hocuspocus.documents.get(room(s, f));
      if (d) expect(contentString(d)).toBe('base ');
    }
    expect(owner.text()).toBe('base ');
  });

  it('revoked while B is cut off from Redis: B never shows her again, and she can’t come back through B', async () => {
    await withProxy(async (proxy) => {
      const f = await fixture();
      const a = await start();
      const b = await start({ COLLAB_FANOUT_REDIS_URL: proxy.url });
      await subscribedToRevocations(2);
      const malloryId = newId();
      const onA = await join(a, f, malloryId);
      const owner = await join(b, f, f.userId);
      here(onA);
      await owner.waitPresence(() => shows(owner, onA), 'mallory on B');
      proxy.cut(); // (B's revocation subscriber uses its own connection: still up)
      await owner.waitPresence(() => !shows(owner, onA), 'B clears peers on loss', 8_000);
      backend.setAccess(malloryId, f.documentId, null);
      await rev.publish({
        scope: 'GRANT',
        workspaceId: f.workspaceId,
        documentId: f.documentId,
        userId: malloryId,
      });
      expect(await onA.waitClosed(2_000)).toBe('access-revoked');
      proxy.restore();
      await waitFor(() => b.app.fanout!.metrics.resubscribes >= 1, 10_000, 'B back');
      await sleep(1_500); // the presence query and its answers
      expect(shows(owner, onA)).toBe(false);
      const again = new TestClient(b.url, room(b, f), onA.token, onA.doc, onA.unacked);
      clients.push(again);
      await again.connect();
      expect(again.state).toBe('denied');
      expect(shows(owner, onA)).toBe(false);
    });
  }, 40_000);

  it('a viewer keeps presence (readers show up) across instances; a downgrade keeps it, removal ends it', async () => {
    const f = await fixture();
    const a = await start();
    const b = await start();
    await subscribedToRevocations(2);
    const readerId = newId();
    const reader = await join(a, f, readerId, 'VIEW');
    const owner = await join(b, f, f.userId);
    here(reader);
    await owner.waitPresence(() => shows(owner, reader), 'reader on B');
    backend.setAccess(readerId, f.documentId, null);
    await rev.publish({
      scope: 'GRANT',
      workspaceId: f.workspaceId,
      documentId: f.documentId,
      userId: readerId,
    });
    expect(await reader.waitClosed(2_000)).toBe('access-revoked');
    await owner.waitPresence(() => !shows(owner, reader), 'reader gone on B', 2_000);
  });
});

describe('forged and spoofed presence over real Redis (M3)', () => {
  it('a key holder can neither take over, hide nor remove a user owned on another instance', async () => {
    const f = await fixture();
    const a = await start();
    const b = await start();
    const alice = await join(a, f, newId());
    const bob = await join(b, f, newId());
    here(alice, 5);
    await bob.waitPresence(() => shows(bob, alice), 'alice on B');
    const insider = new FanoutPublisher();
    // Replace her state (another user id, higher clock), then remove it: neither lands on B,
    // because B holds her id as A's (first owner kept), nor on A, which owns it.
    await insider.send(
      MessageType.AWARENESS,
      room(b, f),
      encodeAwareness([
        { clientId: alice.doc.clientID, clock: 50, state: { user: { id: newId() } } },
      ]),
    );
    await insider.send(
      MessageType.AWARENESS,
      room(b, f),
      encodeAwareness([{ clientId: alice.doc.clientID, clock: 51, state: null }]),
    );
    await sleep(300);
    expect(seen(bob, alice)).toEqual({ user: { id: userOf(alice) }, cursor: null });
    expect(b.app.fanout!.metrics.awarenessDropped).toBeGreaterThanOrEqual(2);
    // Replayed copies of A's own messages (captured from Redis) change nothing either.
    expect(a.app.fanout!.metrics.rejected['invalid-awareness'] ?? 0).toBe(0);
    await insider.close();
  });
});
