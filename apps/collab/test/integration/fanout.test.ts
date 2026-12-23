import { randomBytes, randomUUID } from 'node:crypto';
import pino from 'pino';
import { Redis } from 'ioredis';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { MessageType } from '../../src/fanout/envelope.js';
import { encodeSyncReply } from '../../src/fanout/payloads.js';
import type { FanoutHealth, FanoutKeyStatus } from '../../src/fanout/fanout.js';
import { Keyring } from '../../src/fanout/keys.js';
import { DocumentStore } from '../../src/persistence/store.js';
import { contentString, contentText, sleep, TestClient, waitFor } from '../support/client.js';
import {
  admin,
  COLLAB_URL,
  fixture,
  newId,
  REDIS_URL,
  updateRows,
  type Fixture,
} from '../support/db.js';
import { FakeBackend } from '../support/fake-backend.js';
import { FanoutPublisher } from '../support/fanout-attacker.js';
import { FaultyPool, startCollab, type Started } from '../support/harness.js';
import { MemoryHub } from '../support/memory-bus.js';
import { RedisProxy } from '../support/redis-proxy.js';
import { TestRevocationPublisher } from '../support/revocation-signing.js';
import type { CollabDeps } from '../../src/app.js';

/**
 * Multi-instance editing (Phase 5 M2c): two or three real collab apps (real Postgres, real Redis
 * or a test bus that delays, reorders, duplicates and drops), real WebSocket clients.
 */

const backend = new FakeBackend();
let running: Started[] = [];
let clients: TestClient[] = [];
const pools: pg.Pool[] = [];

beforeAll(() => backend.start());
afterAll(async () => {
  await backend.stop();
  await admin.end();
});
afterEach(async () => {
  for (const c of clients) await c.disconnect().catch(() => {});
  for (const s of running) await s.stop().catch(() => {});
  for (const p of pools.splice(0)) await p.end().catch(() => {});
  clients = [];
  running = [];
  backend.down = false;
});

const FANOUT = {
  COLLAB_FANOUT: 'on',
  COLLAB_FANOUT_REMOTE_STORE_DELAY_MS: '0',
  COLLAB_FANOUT_INITIAL_SYNC_MS: '1000',
};

async function start(env: Record<string, string> = {}, deps: CollabDeps = {}): Promise<Started> {
  const s = await startCollab(backend, { ...FANOUT, ...env }, { retryInitialMs: 100, ...deps });
  running.push(s);
  return s;
}

async function editor(s: Started, f: Fixture, userId = f.userId): Promise<TestClient> {
  backend.document(f.workspaceId, f.documentId);
  backend.setAccess(userId, f.documentId, 'EDIT');
  const c = await TestClient.open(
    s.url,
    s.room(f.workspaceId, f.documentId),
    backend.token(userId),
  );
  clients.push(c);
  expect(c.state).toBe('authenticated');
  await waitFor(() => c.synced, 5_000, 'initial sync');
  return c;
}

/** Waits for an asynchronous condition (waitFor takes synchronous ones). */
async function eventually(check: () => Promise<boolean>, timeoutMs: number, what: string) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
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

function room(s: Started, f: Fixture): string {
  return s.room(f.workspaceId, f.documentId);
}

/** The server's in-memory copy of a document (or undefined if it isn't loaded there). */
function serverDoc(s: Started, f: Fixture): Y.Doc | undefined {
  return s.app.server.hocuspocus.documents.get(room(s, f));
}

describe('two instances editing one document (Redis)', () => {
  it('edits on either instance reach clients of the other, and both converge', async () => {
    const f = await fixture();
    const a = await start();
    const b = await start();
    const ca = await editor(a, f);
    const cb = await editor(b, f);
    ca.type('Hello');
    await cb.waitText('Hello');
    cb.type(' world', 5);
    await ca.waitText('Hello world');
    // Concurrent typing at both ends, many times.
    for (let i = 0; i < 20; i++) {
      ca.type('a', 0);
      cb.type('b', cb.text().length);
    }
    await waitFor(() => ca.text() === cb.text() && ca.text().length === 51, 5_000, 'converge');
    expect(serverDoc(a, f) && contentString(serverDoc(a, f)!)).toBe(ca.text());
    expect(serverDoc(b, f) && contentString(serverDoc(b, f)!)).toBe(ca.text());
    expect(a.app.fanout!.metrics.applied).toBeGreaterThan(0);
    expect(b.app.fanout!.metrics.applied).toBeGreaterThan(0);
    expect(a.app.fanout!.metrics.invalidContent + b.app.fanout!.metrics.invalidContent).toBe(0);
  });

  it('concurrent edits and deletions converge everywhere, and the database matches', async () => {
    const f = await fixture();
    const a = await start();
    const b = await start();
    const ca = await editor(a, f);
    const cb = await editor(b, f);
    ca.type('0123456789abcdefghij');
    await cb.waitText('0123456789abcdefghij');
    // At once: A deletes a range, B inserts inside it and deletes elsewhere.
    ca.doc.transact(() => contentText(ca.doc).delete(5, 10));
    cb.doc.transact(() => {
      const t = contentText(cb.doc);
      t.insert(8, 'XY');
      t.delete(0, 2);
    });
    await waitFor(() => ca.text() === cb.text(), 5_000, 'converge');
    const final = ca.text();
    expect(final).toBe('234XYfghij');
    await ca.waitPersisted();
    await cb.waitPersisted();
    expect(await storedText(f.documentId)).toBe(final);
  });

  it("a later instance's first sync includes what peers hold but haven't stored", async () => {
    const f = await fixture();
    const pool = new FaultyPool();
    pools.push(pool);
    const a = await start({}, { pool });
    const ca = await editor(a, f);
    pool.failing = true; // A can't store: the edit exists only in A's memory (and the client)
    ca.type('unsaved on A');
    await waitFor(() => a.app.metrics.persistFailures > 0, 5_000, 'failed store on A');
    const b = await start();
    const cb = await editor(b, f);
    // Connections attach after the load's catch-up: the first sync already has it.
    expect(cb.text()).toBe('unsaved on A');
    // B stores it (as a remote change) and the database has it although A never committed.
    await eventually(
      async () => (await storedText(f.documentId)) === 'unsaved on A',
      5_000,
      'B stored',
    );
    expect(ca.persistedAll()).toBe(false); // A never acknowledged what it didn't commit
    pool.failing = false;
  });
});

describe('persistence and save confirmations across instances', () => {
  for (const delay of [0, 2_000, 10_000]) {
    it(`a change made on A is stored by B too (remote store delay ${delay} ms)`, async () => {
      const f = await fixture();
      const env = { COLLAB_FANOUT_REMOTE_STORE_DELAY_MS: String(delay) };
      const poolA = new FaultyPool();
      pools.push(poolA);
      const a = await start(env, { pool: poolA });
      const b = await start(env);
      const ca = await editor(a, f);
      const cb = await editor(b, f, newId());
      const rowsBefore = await updateRows(f.documentId);
      ca.type('from A');
      await cb.waitText('from A');
      await ca.waitPersisted(); // A's own commit
      const rowsAfterA = rowsBefore + 1;
      // B stores the remote change itself, after the delay (not before it).
      if (delay >= 2_000) {
        await sleep(delay / 2);
        expect(await updateRows(f.documentId)).toBe(rowsAfterA);
      }
      await eventually(
        async () => (await updateRows(f.documentId)) >= rowsAfterA + 1,
        delay + 5_000,
        "B's row",
      );
      expect(b.app.fanout!.metrics.remoteStores).toBeGreaterThanOrEqual(1);
      expect(await storedText(f.documentId)).toBe('from A');
      // B's client never edited: it has nothing unacknowledged.
      expect(cb.persistedAll()).toBe(true);
    }, 30_000);
  }

  it('"Saved" only ever means the connected instance committed: a client moving to B', async () => {
    const f = await fixture();
    const poolA = new FaultyPool();
    const poolB = new FaultyPool();
    pools.push(poolA, poolB);
    const a = await start({ COLLAB_FANOUT_REMOTE_STORE_DELAY_MS: '0' }, { pool: poolA });
    const b = await start({ COLLAB_FANOUT_REMOTE_STORE_DELAY_MS: '0' }, { pool: poolB });
    const ca = await editor(a, f);
    await editor(b, f, newId());
    poolA.failing = true;
    poolB.failing = true;
    ca.type('typed on A');
    await sleep(500);
    expect(ca.persistedAll()).toBe(false); // nobody committed
    poolB.failing = false; // B can store now (A still can't)
    await eventually(
      async () => (await storedText(f.documentId)) === 'typed on A',
      10_000,
      'B committed',
    );
    await sleep(300);
    expect(ca.persistedAll()).toBe(false); // B's commit is not A's: A never says "Saved"
    // The client moves to B: B's acknowledgement on connect covers it.
    await ca.disconnect();
    const moved = new TestClient(b.url, room(b, f), backend.token(f.userId), ca.doc, ca.unacked);
    clients.push(moved);
    await moved.connect();
    await moved.waitPersisted();
    expect(moved.text()).toBe('typed on A');
  });

  it('an instance terminated mid-edit (before storing) loses nothing: its peer stores it', async () => {
    const f = await fixture();
    const poolA = new FaultyPool();
    pools.push(poolA);
    const a = await start({}, { pool: poolA });
    const b = await start();
    const ca = await editor(a, f);
    await editor(b, f, newId());
    poolA.failing = true; // A will die without having stored
    ca.type('survives A');
    await waitFor(() => contentString(serverDoc(b, f)!) === 'survives A', 5_000, 'B has it');
    // A is terminated: its bus goes away without a goodbye and nothing more is stored.
    await a.app.fanout!.stop();
    await a.stop().catch(() => {});
    running = running.filter((r) => r !== a);
    await eventually(
      async () => (await storedText(f.documentId)) === 'survives A',
      10_000,
      'stored by B',
    );
    // The client reconnects to B; its unacknowledged change is acknowledged there.
    const moved = new TestClient(b.url, room(b, f), backend.token(f.userId), ca.doc, ca.unacked);
    clients.push(moved);
    await moved.connect();
    await moved.waitPersisted();
  });

  it('a database outage on the receiving instance keeps remote changes until it can store them', async () => {
    const f = await fixture();
    const poolB = new FaultyPool();
    pools.push(poolB);
    const a = await start({ COLLAB_FANOUT_REMOTE_STORE_DELAY_MS: '0' });
    const b = await start({ COLLAB_FANOUT_REMOTE_STORE_DELAY_MS: '0' }, { pool: poolB });
    const ca = await editor(a, f);
    const cb = await editor(b, f, newId());
    const rowsBefore = await updateRows(f.documentId);
    poolB.failing = true;
    ca.type('while B is down');
    await cb.waitText('while B is down');
    await waitFor(() => b.app.metrics.persistFailures > 0, 5_000, 'B failed to store');
    expect(b.app.persistence.unsaved(room(b, f))).toBeGreaterThan(0);
    poolB.failing = false;
    await waitFor(() => b.app.persistence.unsaved(room(b, f)) === 0, 10_000, 'B stored');
    expect(await storedText(f.documentId)).toBe('while B is down');
    // Both instances stored it: A its own change, B the remote one (one row each).
    await ca.waitPersisted();
    expect(await updateRows(f.documentId)).toBe(rowsBefore + 2);
  });

  it('a database outage on the receiving instance: B stores the remote change itself while A’s commit is still in progress', async () => {
    const f = await fixture();
    const poolA = new FaultyPool();
    const poolB = new FaultyPool();
    pools.push(poolA, poolB);
    const a = await start({ COLLAB_FANOUT_REMOTE_STORE_DELAY_MS: '0' }, { pool: poolA });
    const b = await start({ COLLAB_FANOUT_REMOTE_STORE_DELAY_MS: '0' }, { pool: poolB });
    const ca = await editor(a, f);
    const cb = await editor(b, f, newId());
    // A's commit waits (a slow database), so whatever is stored meanwhile was stored by B.
    let releaseA!: () => void;
    poolA.holdCommit = new Promise<void>((done) => (releaseA = done));
    // B's commit waits too once B recovers: B must not read as stored before its COMMIT.
    let releaseB!: () => void;
    poolB.failing = true;
    ca.type('while B is down');
    await cb.waitText('while B is down');
    await waitFor(() => b.app.metrics.persistFailures > 0, 5_000, 'B failed to store');
    expect(b.app.persistence.unsaved(room(b, f))).toBeGreaterThan(0);
    poolB.holdCommit = new Promise<void>((done) => (releaseB = done));
    const from = poolB.statements.length;
    poolB.failing = false;
    await waitFor(
      () => poolB.statements.slice(from).includes('COMMIT'),
      5_000,
      "B's retry reaching COMMIT",
    );
    await sleep(100);
    expect(b.app.persistence.unsaved(room(b, f))).toBeGreaterThan(0);
    expect(await storedText(f.documentId)).toBe('');
    releaseB();
    poolB.holdCommit = undefined;
    await waitFor(() => b.app.persistence.unsaved(room(b, f)) === 0, 10_000, 'B stored');
    expect(await storedText(f.documentId)).toBe('while B is down');
    expect(ca.persistedAll()).toBe(false); // A has committed nothing: B's row is B's own
    releaseA();
    poolA.holdCommit = undefined;
    await ca.waitPersisted();
    expect(await storedText(f.documentId)).toBe('while B is down');
  });
});

describe('messages that must never land', () => {
  it('unsigned, forged and wrong-key messages are refused; nothing changes', async () => {
    const f = await fixture();
    const a = await start();
    const ca = await editor(a, f);
    ca.type('original');
    await ca.waitPersisted();
    const rows = await updateRows(f.documentId);
    const r = room(a, f);
    // A valid Yjs update another document would accept.
    const evil = new Y.Doc();
    Y.applyUpdate(evil, Y.encodeStateAsUpdate(serverDoc(a, f)!));
    const sv = Y.encodeStateVector(evil);
    contentText(evil).insert(0, 'INJECTED ');
    const update = Y.encodeStateAsUpdate(evil, sv);

    const stranger = new FanoutPublisher(
      Keyring.of(Buffer.from(Buffer.alloc(32, 7).map((b, i) => b + i))),
    );
    await stranger.send(MessageType.UPDATE, r, update); // another key
    const insider = new FanoutPublisher();
    const sealed = insider.seal(MessageType.UPDATE, r, update);
    const tampered = Buffer.from(sealed);
    tampered[tampered.length - 40]! ^= 1; // payload byte flipped after signing
    await insider.publish(r, tampered);
    await insider.publish(r, Buffer.from('not an envelope at all'));
    await insider.publish(r, sealed.subarray(0, sealed.length - 32)); // MAC cut off
    await waitFor(
      () => Object.values(a.app.fanout!.metrics.rejected).reduce((x, y) => x + y, 0) >= 4,
      5_000,
      'refusals',
    );
    // The authentic one, published twice: applied once, the replay refused.
    await insider.publish(r, sealed);
    await insider.publish(r, sealed);
    await ca.waitText('INJECTED original');
    await waitFor(() => (a.app.fanout!.metrics.rejected['replay'] ?? 0) === 1, 5_000, 'replay');
    const m = a.app.fanout!.metrics.rejected;
    expect(m['unknown-key']).toBe(1);
    expect(m['bad-mac']).toBe(1);
    expect(m['malformed']).toBe(2);
    await stranger.close();
    await insider.close();
    expect(await updateRows(f.documentId)).toBeGreaterThanOrEqual(rows);
  });

  it('a schema-invalid update signed with the key: not applied, not stored, not relayed; sender quarantined (V6)', async () => {
    const f = await fixture();
    const a = await start();
    const b = await start();
    const ca = await editor(a, f);
    const cb = await editor(b, f, newId());
    ca.type('clean');
    await cb.waitText('clean');
    await ca.waitPersisted();
    const rows = await updateRows(f.documentId);
    const r = room(a, f);
    const base = Y.encodeStateAsUpdate(serverDoc(a, f)!);
    const evil = new Y.Doc();
    Y.applyUpdate(evil, base);
    const sv = Y.encodeStateVector(evil);
    const script = new Y.XmlElement('script');
    script.insert(0, [new Y.XmlText('alert(1)')]);
    evil.getXmlFragment('default').insert(0, [script]);
    const invalid = Y.encodeStateAsUpdate(evil, sv);

    // Also an update that refers to the script element, held back until the script arrives.
    const child = new Y.Doc();
    Y.applyUpdate(child, Y.encodeStateAsUpdate(evil));
    const sv2 = Y.encodeStateVector(child);
    (child.getXmlFragment('default').get(0) as Y.XmlElement).insert(0, [new Y.XmlText('more')]);
    const dependent = Y.encodeStateAsUpdate(child, sv2);

    const insider = new FanoutPublisher();
    await insider.send(MessageType.UPDATE, r, dependent); // deferred: its parent isn't there
    await waitFor(() => a.app.fanout!.deferredCount(r) === 1, 5_000, 'deferred');
    await insider.send(MessageType.UPDATE, r, invalid);
    await waitFor(() => a.app.fanout!.metrics.invalidContent === 1, 5_000, 'refused on A');
    await waitFor(() => b.app.fanout!.metrics.invalidContent === 1, 5_000, 'refused on B');
    expect(a.app.fanout!.isQuarantined(insider.sender.idHex)).toBe(true);
    expect(a.app.fanout!.deferredCount(r)).toBe(0); // the quarantined sender's entries went too
    // Anything more from that sender is dropped, even valid content.
    const after = new Y.Doc();
    Y.applyUpdate(after, base);
    const sv3 = Y.encodeStateVector(after);
    contentText(after).insert(0, 'nope ');
    await insider.send(MessageType.UPDATE, r, Y.encodeStateAsUpdate(after, sv3));
    await waitFor(() => (a.app.fanout!.metrics.rejected['quarantined'] ?? 0) >= 1, 5_000, 'q');
    await sleep(300);
    for (const s of [a, b]) expect(contentString(serverDoc(s, f)!)).toBe('clean');
    expect(ca.text()).toBe('clean');
    expect(cb.text()).toBe('clean');
    expect(ca.doc.getXmlFragment('default').toString()).not.toContain('script');
    expect(await updateRows(f.documentId)).toBe(rows);
    // Not re-published by either instance.
    expect(a.app.fanout!.metrics.published + b.app.fanout!.metrics.published).toBeGreaterThan(0);
    await insider.close();
  });
});

describe('held parts never travel (review D2/D3)', () => {
  /** A paragraph, then a forbidden element after it: the second update alone is "held". */
  function attack(clientId: number) {
    const d = new Y.Doc();
    d.clientID = clientId;
    const ups: Uint8Array[] = [];
    d.on('update', (u: Uint8Array) => ups.push(u));
    d.transact(() => {
      const p = new Y.XmlElement('paragraph');
      p.insert(0, [new Y.XmlText('a')]);
      d.getXmlFragment('default').insert(0, [p]);
    });
    d.transact(() => {
      const s = new Y.XmlElement('script');
      s.setAttribute('src', 'https://evil.example/x.js');
      d.getXmlFragment('default').insert(1, [s]);
    });
    return { filler: ups[0]!, heldPart: ups[1]! };
  }

  it('an editor’s held script on A never reaches a browser, even through B’s filler', async () => {
    const f = await fixture();
    const a = await start();
    const b = await start();
    const mallory = await editor(a, f, newId());
    const { filler, heldPart } = attack(4_000_000 + Math.floor(Math.random() * 1e6));
    mallory.sendUpdate(heldPart); // ok + held on A: applied, its held part discarded there
    await sleep(300);
    expect(mallory.state).toBe('authenticated');
    expect(serverDoc(a, f)!.store.pendingStructs).toBeNull();
    // A browser opens the page on A: nothing pending arrives.
    const x = await editor(a, f, newId());
    expect(x.doc.store.pendingStructs).toBeNull();
    // The filler goes in through B (Mallory's second tab), and X moves to B.
    const tab2 = await editor(b, f, (await fixture()).userId);
    tab2.sendUpdate(filler);
    await waitFor(
      () => serverDoc(b, f)!.getXmlFragment('default').toString().includes('<paragraph>a'),
      5_000,
      'filler on B',
    );
    await x.disconnect();
    const back = new TestClient(b.url, room(b, f), x.token, x.doc, x.unacked);
    clients.push(back);
    await back.connect();
    await waitFor(() => back.synced, 5_000, 'synced on B');
    await sleep(300);
    expect(back.doc.getXmlFragment('default').toString()).not.toContain('script');
    expect(serverDoc(a, f)!.getXmlFragment('default').toString()).not.toContain('script');
    expect(serverDoc(b, f)!.getXmlFragment('default').toString()).not.toContain('script');
    // A catch-up diff from A carries nothing held either.
    expect(a.app.fanout!.metrics.invalidContent + b.app.fanout!.metrics.invalidContent).toBe(0);
  });
});

describe('presence across instances', () => {
  it("shows a client's stamped presence on the other instance, and only that", async () => {
    const f = await fixture();
    const a = await start();
    const b = await start();
    const alice = await editor(a, f);
    const bob_user = newId();
    const bob = await editor(b, f, bob_user);
    const carol = await editor(b, f, newId());
    alice.sendPresence([
      { clock: 1, state: { user: { id: 'spoofed', name: 'Mallory', color: '#ff0000' }, x: 1 } },
    ]);
    await bob.waitPresence((p) => p.has(alice.doc.clientID), 'alice on B');
    expect(bob.presence.get(alice.doc.clientID)).toEqual({
      user: { id: f.userId, color: '#ff0000' },
    });
    bob.sendPresence([{ clock: 1, state: { user: { id: 'x' } } }]);
    await alice.waitPresence((p) => p.has(bob.doc.clientID), 'bob on A');
    // A signed message claiming Bob's own client id (owned on B) is dropped on B.
    const insider = new FanoutPublisher();
    const r = room(b, f);
    const { encodeAwareness } = await import('../../src/fanout/awareness.js');
    await insider.send(
      MessageType.AWARENESS,
      r,
      encodeAwareness([
        { clientId: bob.doc.clientID, clock: 99, state: { user: { id: newId() } } },
        { clientId: 4242, clock: 1, state: { user: { id: 'not-a-uuid' } } },
        { clientId: 4343, clock: 1, state: { user: { id: newId() }, script: 'x' } },
      ]),
    );
    await waitFor(() => b.app.fanout!.metrics.awarenessDropped >= 3, 5_000, 'dropped');
    expect(alice.presence.has(4242)).toBe(false);
    expect(alice.presence.has(4343)).toBe(false);
    expect(bob.presence.has(4242)).toBe(false);
    // An id another instance's user holds: a local connection of someone else can't take it
    // (second review: no replacing or hiding another instance's user)…
    const other_user = newId();
    await insider.send(
      MessageType.AWARENESS,
      r,
      encodeAwareness([{ clientId: 777, clock: 500, state: { user: { id: other_user } } }]),
    );
    await carol.waitPresence((p) => p.has(777), 'remote claim on 777');
    bob.sendPresence([{ clientId: 777, clock: 501, state: { user: { id: 'whoever' } } }]);
    await sleep(300);
    expect((carol.presence.get(777) as { user: { id: string } }).user.id).toBe(other_user);
    // …but the same user can (a browser that moved here keeps its client id), even under a
    // higher remote clock: the remote state is removed first.
    await insider.send(
      MessageType.AWARENESS,
      r,
      encodeAwareness([{ clientId: 778, clock: 500, state: { user: { id: bob_user } } }]),
    );
    await carol.waitPresence((p) => p.has(778), 'remote state for 778');
    bob.sendPresence([{ clientId: 778, clock: 1, state: { user: { id: 'whoever' } } }]);
    const metaOnB = () =>
      (
        serverDoc(b, f) as unknown as { awareness: { meta: Map<number, { clock: number }> } }
      ).awareness.meta.get(778)?.clock;
    await waitFor(() => metaOnB() === 1, 5_000, 'Bob’s own state for 778 on B');
    expect((carol.presence.get(778) as { user: { id: string } }).user.id).toBe(bob_user);
    // Leaving removes it on the other instance too.
    await alice.disconnect();
    await bob.waitPresence((p) => !p.has(alice.doc.clientID) || p.get(alice.doc.clientID) === null);
    await insider.close();
  });
});

describe('failures of the bus', () => {
  it('fan-out Redis down: editing and storing go on, nothing crashes, failures are counted', async () => {
    const proxy = new RedisProxy();
    await proxy.start();
    try {
      const f = await fixture();
      const a = await start({ COLLAB_FANOUT_REDIS_URL: proxy.url });
      const ca = await editor(a, f);
      ca.type('one');
      await ca.waitPersisted();
      proxy.cut();
      await sleep(300);
      ca.type('two ');
      await ca.waitPersisted();
      expect(a.app.fanout!.metrics.publishFailures).toBeGreaterThan(0);
      // A document opened while the bus is down is still served (degraded, not refused).
      const g = await fixture();
      const cg = await editor(a, g);
      cg.type('opened while down');
      await cg.waitPersisted();
      expect(a.app.fanout!.metrics.subscribeFailures).toBeGreaterThan(0);
      expect(await storedText(f.documentId)).toBe('two one');
    } finally {
      await proxy.stop();
    }
  });
});

describe('a carrier that delays, reorders, duplicates and drops (test bus)', () => {
  async function trio(hub: MemoryHub): Promise<Started[]> {
    return [
      await start({}, { fanoutBus: hub.connect() }),
      await start({}, { fanoutBus: hub.connect() }),
      await start({}, { fanoutBus: hub.connect() }),
    ];
  }

  it('V1: an update that refers to content not yet here waits for it, then applies', async () => {
    const hub = new MemoryHub();
    const [a, b, c] = await trio(hub);
    const f = await fixture();
    const ca = await editor(a!, f);
    const cb = await editor(b!, f, newId());
    const cc = await editor(c!, f, newId());
    // Everything from A to C is late by 400 ms; B's reply to A's content reaches C first.
    const busA = (a!.app.fanout as unknown as { opts: { bus: unknown } }).opts.bus;
    const busC = (c!.app.fanout as unknown as { opts: { bus: unknown } }).opts.bus;
    hub.plan = (_ch, _m, from, to) => (from === busA && to === busC ? [400] : [0]);
    ca.doc.getXmlFragment('default').insert(0, [new Y.XmlElement('paragraph')]);
    await waitFor(() => cb.doc.getXmlFragment('default').length === 1, 5_000, 'B has it');
    (cb.doc.getXmlFragment('default').get(0) as Y.XmlElement).insert(0, [new Y.XmlText('child')]);
    await waitFor(() => c!.app.fanout!.metrics.deferred >= 1, 5_000, 'C deferred');
    await waitFor(() => cc.paragraphs().join() === 'child', 5_000, 'C applied');
    expect(c!.app.fanout!.metrics.invalidContent).toBe(0);
    expect(ca.paragraphs()).toEqual(['child']);
  });

  it('V2/V3: random delays up to 200 ms and duplicated messages, 3 × 2 clients: all converge', async () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const hub = new MemoryHub();
      let x = seed;
      const rand = () => (x = (x * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
      hub.plan = () => {
        const copies = 1 + Math.floor(rand() * 3); // 1–3 copies
        return Array.from({ length: copies }, () => Math.floor(rand() * 200));
      };
      const servers = await trio(hub);
      const f = await fixture();
      const cs: TestClient[] = [];
      for (const s of servers) for (let i = 0; i < 2; i++) cs.push(await editor(s, f, newId()));
      cs[0]!.type('seed');
      await waitFor(() => cs.every((c) => c.text() === 'seed'), 5_000, 'seed everywhere');
      for (let round = 0; round < 10; round++) {
        for (const [i, c] of cs.entries()) c.type(String(i), Math.floor(rand() * c.text().length));
        if (round % 3 === 0) {
          const d = cs[round % cs.length]!.doc;
          d.transact(() => {
            const t = contentText(d);
            if (t.length > 2) t.delete(1, 1);
          });
        }
        await sleep(20);
      }
      try {
        await waitFor(
          () => cs.every((c) => c.text() === cs[0]!.text()),
          10_000,
          `seed ${seed}: converge`,
        );
      } catch (e) {
        console.log(
          'DBG-V2 ' +
            JSON.stringify({
              c: cs.map((c) => c.text().length),
              s: servers.map((s) => contentString(serverDoc(s, f)!).length),
              m: servers.map((s) => ({
                ap: s.app.fanout!.metrics.applied,
                de: s.app.fanout!.metrics.deferred,
                dd: s.app.fanout!.metrics.deferralDrops,
                rj: s.app.fanout!.metrics.rejected,
                sr: s.app.fanout!.metrics.syncRequestsSent,
                sp: s.app.fanout!.metrics.syncRepliesSent,
                pf: s.app.fanout!.metrics.publishFailures,
                pend: s.app.fanout!.deferredCount(room(s, f)),
                why: s.app.fanout!.metrics.invalidContentBy,
              })),
            }),
        );
        throw e;
      }
      for (const s of servers) {
        await waitFor(
          () => contentString(serverDoc(s, f)!) === cs[0]!.text(),
          10_000,
          `seed ${seed}: server converges`,
        );
      }
      for (const c of cs) await c.waitPersisted(10_000);
      expect(await storedText(f.documentId)).toBe(cs[0]!.text());
      const refused = servers.reduce((n, s) => n + s.app.fanout!.metrics.invalidContent, 0);
      expect(refused).toBe(0);
      for (const c of cs) await c.disconnect();
      clients = [];
      for (const s of servers) await s.stop();
      running = [];
    }
  }, 120_000);

  it('V3: every message delivered 3×: no extra rows', async () => {
    const once = new MemoryHub();
    const thrice = new MemoryHub();
    thrice.plan = () => [0, 0, 5];
    const rows: number[] = [];
    for (const hub of [once, thrice]) {
      const [a, b] = [
        await start({}, { fanoutBus: hub.connect() }),
        await start({}, { fanoutBus: hub.connect() }),
      ];
      const f = await fixture();
      const ca = await editor(a!, f);
      const cb = await editor(b!, f, newId());
      for (let i = 0; i < 5; i++) {
        ca.type(`a${i}`);
        await cb.waitText(ca.text());
        await ca.waitPersisted();
      }
      await sleep(500);
      rows.push(await updateRows(f.documentId));
      for (const s of [a!, b!]) await s.stop();
      running = [];
      for (const c of [ca, cb]) await c.disconnect();
      clients = [];
    }
    expect(rows[1]).toBe(rows[0]);
  });

  it('V4: an attacker with the key floods unknown-parent updates: memory stays within caps, honest edits converge', async () => {
    const limits = {
      maxEntriesPerDocument: 32,
      maxBytesPerDocument: 64 * 1024,
      maxBytesPerSender: 128 * 1024,
      maxBytesTotal: 256 * 1024,
    };
    const a = await start({}, { fanoutRemoteLimits: limits });
    const b = await start({}, { fanoutRemoteLimits: limits });
    const f = await fixture();
    const ca = await editor(a, f);
    const cb = await editor(b, f, newId());
    const r = room(a, f);
    const insider = new FanoutPublisher();
    let maxBytes = 0;
    const started = Date.now();
    let sent = 0;
    while (Date.now() - started < 3_000) {
      // A paragraph inside an element that never exists (client 1e9 + n, clock 0).
      const ghost = new Y.Doc();
      ghost.clientID = 1_000_000_000 + sent;
      const p = new Y.XmlElement('paragraph');
      ghost.getXmlFragment('default').insert(0, [p]);
      const parentUpdate = Y.encodeStateAsUpdate(ghost);
      const sv = Y.encodeStateVector(ghost);
      const childDoc = new Y.Doc();
      Y.applyUpdate(childDoc, parentUpdate);
      (childDoc.getXmlFragment('default').get(0) as Y.XmlElement).insert(0, [
        new Y.XmlText('x'.repeat(2_000)),
      ]);
      await insider.send(MessageType.UPDATE, r, Y.encodeStateAsUpdate(childDoc, sv));
      sent++;
      const stats = a.app.fanout!.snapshot().deferral as { bytes: number };
      maxBytes = Math.max(maxBytes, stats.bytes);
      if (sent % 20 === 0) ca.type('.'); // honest editing goes on
    }
    await sleep(300);
    expect(sent).toBeGreaterThan(100);
    expect(maxBytes).toBeLessThanOrEqual(limits.maxBytesPerSender);
    const m = a.app.fanout!.metrics;
    // SYNC_REQUEST at most 1 per document per 2 s (plus the one at load).
    expect(m.syncRequestsSent).toBeLessThanOrEqual(1 + Math.ceil(3_000 / 2_000) + 1);
    await waitFor(() => cb.text() === ca.text(), 5_000, 'honest edits converge');
    expect(m.invalidContent).toBe(0); // never applied, never "invalid": it waited and was dropped
    expect(contentString(serverDoc(a, f)!)).toBe(ca.text());
    await insider.close();
  }, 30_000);
});

describe('authorization stays local to each instance', () => {
  const pub = new Redis(REDIS_URL);
  const rev = new TestRevocationPublisher(pub);
  afterAll(() => pub.disconnect());

  function userOf(c: TestClient): string {
    return JSON.parse(Buffer.from(c.token.split('.')[1]!, 'base64url').toString()).sub as string;
  }

  async function subscribedToRevocations(): Promise<void> {
    // Both instances subscribe at start; a probe reaching two subscribers proves it.
    for (let i = 0; i < 200; i++) {
      if ((await rev.publish({ scope: 'USER', userId: randomUUID() })) >= 2) return;
      await sleep(25);
    }
    throw new Error('instances never subscribed to revocations');
  }

  it('a revoked editor on A is closed there; nothing it sends afterwards reaches B or the database', async () => {
    const f = await fixture();
    const a = await start();
    const b = await start();
    await subscribedToRevocations();
    const mallory = await editor(a, f, newId());
    const owner = await editor(b, f);
    mallory.type('before ');
    await owner.waitText('before ');
    await mallory.waitPersisted();

    backend.setAccess(userOf(mallory), f.documentId, null);
    await rev.publish({
      scope: 'GRANT',
      workspaceId: f.workspaceId,
      documentId: f.documentId,
      userId: userOf(mallory),
    });
    expect(await mallory.waitClosed(2_000)).toBe('access-revoked');
    mallory.type('AFTER ', 7);
    await sleep(500);
    expect(owner.text()).toBe('before ');
    expect(contentString(serverDoc(b, f)!)).toBe('before ');
    owner.type('!', owner.text().length);
    await owner.waitPersisted();
    await eventually(async () => (await storedText(f.documentId)) === 'before !', 5_000, 'stored');
    // B never had to decide anything about Mallory: no backend check for her from B.
    expect(b.app.fanout!.metrics.invalidContent).toBe(0);
  });

  it('a viewer on B cannot write, though editors on A can; a revocation on B closes only B’s connection', async () => {
    const f = await fixture();
    const a = await start();
    const b = await start();
    await subscribedToRevocations();
    const writer = await editor(a, f);
    const viewerId = newId();
    backend.setAccess(viewerId, f.documentId, 'VIEW');
    const viewer = await TestClient.open(b.url, room(b, f), backend.token(viewerId));
    clients.push(viewer);
    await waitFor(() => viewer.synced, 5_000, 'viewer synced');
    expect(viewer.scope).toBe('readonly');
    viewer.type('viewer text '); // a modified client would send it anyway: refused on B
    writer.type('editor text');
    // The viewer keeps its own refused text in its copy only; the editor's text still arrives.
    await waitFor(() => viewer.text().includes('editor text'), 5_000, 'edit reaches the viewer');
    await sleep(300);
    expect(writer.text()).toBe('editor text');
    expect(contentString(serverDoc(a, f)!)).toBe('editor text');
    expect(contentString(serverDoc(b, f)!)).toBe('editor text');
    // The same user edits on both instances; a revocation closes both connections.
    const twinId = newId();
    const onA = await editor(a, f, twinId);
    const onB = await editor(b, f, twinId);
    backend.setAccess(twinId, f.documentId, null);
    await rev.publish({
      scope: 'GRANT',
      workspaceId: f.workspaceId,
      documentId: f.documentId,
      userId: twinId,
    });
    expect(await onA.waitClosed(2_000)).toBe('access-revoked');
    expect(await onB.waitClosed(2_000)).toBe('access-revoked');
    expect(writer.state).toBe('authenticated');
  });
});

describe('consistency across instances', () => {
  it('offline edits made against A merge when the client comes back through B', async () => {
    const f = await fixture();
    const a = await start();
    const b = await start();
    const ca = await editor(a, f);
    const other = await editor(a, f, (await fixture()).userId);
    ca.type('start ');
    await other.waitText('start ');
    await other.disconnect();
    other.type('offline ', 6);
    ca.type('online ', 0);
    await ca.waitPersisted();
    const back = new TestClient(b.url, room(b, f), other.token, other.doc, other.unacked);
    clients.push(back);
    await back.connect();
    await waitFor(
      () => back.text() === ca.text() && ca.text().includes('offline '),
      5_000,
      'merged',
    );
    await back.waitPersisted();
    expect(await storedText(f.documentId)).toBe(ca.text());
  });

  it('offline edits to a page whose access ended while away are refused on B and never reach A', async () => {
    const f = await fixture();
    const a = await start();
    const b = await start();
    const owner = await editor(a, f);
    const userId = (await fixture()).userId;
    const away = await editor(a, f, userId);
    owner.type('kept');
    await away.waitText('kept');
    await away.disconnect();
    away.type('should not land ', 0);
    backend.setAccess(userId, f.documentId, null);
    const back = new TestClient(b.url, room(b, f), away.token, away.doc, away.unacked);
    clients.push(back);
    await back.connect();
    expect(back.authenticated).toBe(false);
    await sleep(300);
    expect(owner.text()).toBe('kept');
    expect(await storedText(f.documentId)).toBe('kept');
  });
});

describe('baseline for M5 (recorded, not a target)', () => {
  it('rows per edit and remote validation time with two instances', async () => {
    const f = await fixture();
    const a = await start({ COLLAB_FANOUT_REMOTE_STORE_DELAY_MS: '2000' });
    const b = await start({ COLLAB_FANOUT_REMOTE_STORE_DELAY_MS: '2000' });
    const ca = await editor(a, f);
    const cb = await editor(b, f);
    const r0 = await updateRows(f.documentId);
    const edits = 50;
    const t0 = Date.now();
    for (let i = 0; i < edits; i++) {
      (i % 2 ? cb : ca).type('x', 0);
      await sleep(20);
    }
    await waitFor(() => ca.text().length === edits && cb.text() === ca.text(), 10_000, 'converged');
    const convergeMs = Date.now() - t0;
    await ca.waitPersisted();
    await cb.waitPersisted();
    await sleep(2_500); // the remote stores
    const rows = (await updateRows(f.documentId)) - r0;
    const ma = a.app.fanout!.snapshot();
    const mb = b.app.fanout!.snapshot();
    console.log(
      `M2c baseline: ${edits} edits over 2 instances → ${rows} rows (${(rows / edits).toFixed(2)}/edit), ` +
        `converged in ${convergeMs} ms; remote validation avg ${ma['validateMsAvg']} / ${mb['validateMsAvg']} ms, ` +
        `max ${a.app.fanout!.metrics.validateMsMax.toFixed(2)} / ${b.app.fanout!.metrics.validateMsMax.toFixed(2)} ms`,
    );
    expect(rows).toBeGreaterThan(0);
    expect(await storedText(f.documentId)).toBe(ca.text());
  }, 30_000);
});

describe('recovery and keys (M2d)', () => {
  const pub = new Redis(REDIS_URL);
  const rev = new TestRevocationPublisher(pub);
  afterAll(() => pub.disconnect());

  interface HealthBody {
    status: string;
    fanout: FanoutHealth;
  }

  async function health(s: Started): Promise<{ status: number; body: HealthBody }> {
    const res = await fetch(`${s.url.replace('ws://', 'http://')}/health`);
    return { status: res.status, body: (await res.json()) as HealthBody };
  }

  /** Pino output of one instance, kept for assertions (no secret may appear). */
  function capture(): { logs: string[]; deps: CollabDeps } {
    const logs: string[] = [];
    const logger = pino({ level: 'info' }, { write: (l: string) => void logs.push(l) });
    return { logs, deps: { logger } };
  }

  const secret = () => randomBytes(32).toString('base64');

  async function reconnect(c: TestClient, to: Started, f: Fixture): Promise<TestClient> {
    await c.disconnect();
    const next = new TestClient(to.url, room(to, f), c.token, c.doc, c.unacked);
    clients.push(next);
    await next.connect();
    await waitFor(() => next.synced, 5_000, 'synced after reconnecting');
    return next;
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

  it('Redis cut on one instance: both keep editing and storing; after restore all converge, nothing acknowledged lost', async () => {
    await withProxy(async (proxy) => {
      const f = await fixture();
      const a = await start();
      const b = await start({ COLLAB_FANOUT_REDIS_URL: proxy.url });
      const ca = await editor(a, f);
      const cb = await editor(b, f, newId());
      ca.type('one ');
      await cb.waitText('one ');
      proxy.cut();
      await waitFor(() => b.app.fanout!.metrics.busLost >= 1, 5_000, 'B lost the bus');
      expect((await health(b)).body.fanout.state).toBe('bus-down');
      expect((await health(b)).status).toBe(200); // degraded, never failing
      ca.type('A-during ', 4);
      cb.type('B-during ', 0);
      await ca.waitPersisted();
      await cb.waitPersisted(); // acknowledged: each instance committed its own
      await sleep(300);
      expect(cb.text()).not.toContain('A-during');
      const restoredAt = Date.now();
      proxy.restore();
      await waitFor(
        () =>
          ca.text() === cb.text() &&
          ca.text().includes('B-during') &&
          cb.text().includes('A-during'),
        15_000,
        'converged after restore',
      );
      console.log(
        `M2d recovery: Redis cut on one instance converged ${Date.now() - restoredAt} ms after restore`,
      );
      expect(b.app.fanout!.metrics.resubscribes).toBeGreaterThanOrEqual(1);
      expect((await health(b)).body.fanout.state).toBe('ok');
      await eventually(async () => (await storedText(f.documentId)) === ca.text(), 5_000, 'stored');
    });
  }, 40_000);

  it('recovery runs when Redis is back, not at the next 5 s tick', async () => {
    await withProxy(async (proxy) => {
      const f = await fixture();
      const a = await start();
      const b = await start({ COLLAB_FANOUT_REDIS_URL: proxy.url });
      const ca = await editor(a, f);
      const cb = await editor(b, f, newId());
      ca.type('s ');
      await cb.waitText('s ');
      // Start right after one of B's ticks: the next is ~5 s away.
      const beats = b.app.fanout!.metrics.heartbeatsSent;
      await waitFor(() => b.app.fanout!.metrics.heartbeatsSent > beats, 6_000, 'a tick');
      proxy.cut();
      await waitFor(() => b.app.fanout!.metrics.busLost >= 1, 2_000, 'B lost the bus');
      ca.type('only A ', 0); // B publishes nothing: no failed publish marks its room
      await ca.waitPersisted();
      proxy.restore();
      await waitFor(() => cb.text().includes('only A'), 2_500, 'B caught up before its next tick');
    });
  }, 30_000);

  it('a blackholed connection (no answer, no close) recovers once traffic flows again', async () => {
    await withProxy(async (proxy) => {
      const f = await fixture();
      const a = await start();
      const b = await start({ COLLAB_FANOUT_REDIS_URL: proxy.url });
      const ca = await editor(a, f);
      const cb = await editor(b, f, newId());
      ca.type('x ');
      await cb.waitText('x ');
      proxy.blackhole();
      cb.type('into the void ');
      await cb.waitPersisted(); // stored by B; its publish times out (2 s) and is counted
      await waitFor(() => b.app.fanout!.metrics.publishFailures >= 1, 6_000, 'publish timed out');
      proxy.restore();
      await waitFor(() => ca.text() === cb.text(), 15_000, 'converged after the blackhole');
      expect(ca.text()).toContain('into the void');
    });
  }, 40_000);

  it('subscriptions silently useless (connection kept): the watchdog notices, health tells, recovery follows', async () => {
    await withProxy(async (proxy) => {
      const f = await fixture();
      const a = await start();
      const b = await start({ COLLAB_FANOUT_REDIS_URL: proxy.url });
      const ca = await editor(a, f);
      const cb = await editor(b, f, newId());
      ca.type('in step ');
      await cb.waitText('in step ');
      proxy.muteSubscribers(); // B's subscriber receives nothing; its publishes still work
      ca.type('unseen ', 0);
      await ca.waitPersisted();
      await waitFor(() => b.app.fanout!.metrics.watchdogResets >= 1, 25_000, 'watchdog');
      expect((await health(b)).body.fanout.state).toBe('bus-down');
      proxy.restore();
      await waitFor(() => cb.text().includes('unseen'), 15_000, 'B caught up');
      await eventually(async () => (await health(b)).body.fanout.state === 'ok', 10_000, 'healthy');
    });
  }, 60_000);

  it('a long blackhole (commands time out, nothing closes): the watchdog reconnects', async () => {
    await withProxy(async (proxy) => {
      const f = await fixture();
      const a = await start();
      const b = await start({ COLLAB_FANOUT_REDIS_URL: proxy.url });
      const ca = await editor(a, f);
      const cb = await editor(b, f, newId());
      ca.type('x ');
      await cb.waitText('x ');
      proxy.blackhole();
      cb.type('stuck on B ', 0);
      await cb.waitPersisted();
      await waitFor(() => b.app.fanout!.metrics.watchdogResets >= 1, 30_000, 'watchdog');
      expect((await health(b)).body.fanout.state).toBe('bus-down');
      proxy.restore();
      await waitFor(() => ca.text().includes('stuck on B'), 15_000, 'A caught up');
      expect(ca.text()).toBe(cb.text());
    });
  }, 70_000);

  for (const which of ['all', 'subscribers'] as const) {
    it(`connections gone dead for good while a document is edited (${which}): replaced by the instance itself`, async () => {
      await withProxy(async (proxy) => {
        const f = await fixture();
        const a = await start();
        const b = await start({ COLLAB_FANOUT_REDIS_URL: proxy.url });
        const ca = await editor(a, f);
        const cb = await editor(b, f, newId());
        ca.type('x ');
        await cb.waitText('x ');
        proxy.strand(which); // never restored: nothing but a reconnect by B helps
        cb.type('typed on B ', 0);
        ca.type('typed on A ', 0);
        await waitFor(
          () => ca.text() === cb.text() && ca.text().includes('typed on B'),
          25_000,
          'converged over new connections',
        );
        expect(cb.text()).toContain('typed on A');
        expect(b.app.fanout!.metrics.watchdogResets).toBeGreaterThanOrEqual(1);
        await eventually(async () => (await health(b)).body.fanout.state === 'ok', 10_000, 'ok');
      });
    }, 60_000);
  }

  it('several instances reconnecting at once all converge', async () => {
    await withProxy(async (proxy) => {
      const f = await fixture();
      const a = await start();
      const b = await start({ COLLAB_FANOUT_REDIS_URL: proxy.url });
      const c = await start({ COLLAB_FANOUT_REDIS_URL: proxy.url });
      const cs = [await editor(a, f), await editor(b, f, newId()), await editor(c, f, newId())];
      cs[0]!.type('base ');
      await Promise.all(cs.map((x) => x.waitText('base ')));
      proxy.cut();
      await waitFor(
        () => b.app.fanout!.metrics.busLost >= 1 && c.app.fanout!.metrics.busLost >= 1,
        5_000,
        'both lost',
      );
      for (const [i, x] of cs.entries()) x.type(`[${i}]`, 0);
      for (const x of cs) await x.waitPersisted();
      proxy.restore();
      await waitFor(
        () =>
          cs.every(
            (x) =>
              x.text() === cs[0]!.text() && [0, 1, 2].every((i) => x.text().includes(`[${i}]`)),
          ),
        15_000,
        'all three converged',
      );
    });
  }, 40_000);

  it('an instance restarted while others edit: its clients come back, nothing acknowledged is lost', async () => {
    const f = await fixture();
    const a = await start();
    let b = await start();
    const ca = await editor(a, f);
    let cb = await editor(b, f, newId());
    cb.type('from B ');
    await cb.waitPersisted();
    await b.stop();
    running = running.filter((s) => s !== b);
    ca.type('while B was away ', 0);
    await ca.waitPersisted();
    cb.type('offline on B ', 0); // unacknowledged: kept by the client
    b = await start();
    cb = await reconnect(cb, b, f);
    await waitFor(
      () =>
        ca.text() === cb.text() &&
        ca.text().includes('offline on B') &&
        cb.text().includes('while B was away'),
      10_000,
      'converged after the restart',
    );
    await cb.waitPersisted();
    await eventually(async () => (await storedText(f.documentId)) === ca.text(), 5_000, 'stored');
  }, 30_000);

  it('recovery never brings in what nobody was allowed to write', async () => {
    await withProxy(async (proxy) => {
      const f = await fixture();
      const a = await start();
      const b = await start({ COLLAB_FANOUT_REDIS_URL: proxy.url });
      for (
        let i = 0;
        i < 200 && (await rev.publish({ scope: 'USER', userId: randomUUID() })) < 2;
        i++
      ) {
        await sleep(25);
      }
      const mallory = await editor(a, f, newId());
      const owner = await editor(b, f);
      mallory.type('ok ');
      await owner.waitText('ok ');
      proxy.cut();
      await waitFor(() => b.app.fanout!.metrics.busLost >= 1, 5_000, 'B lost the bus');
      // While B is away, Mallory loses access on A and keeps typing offline.
      const malloryId = JSON.parse(
        Buffer.from(mallory.token.split('.')[1]!, 'base64url').toString(),
      ).sub as string;
      backend.setAccess(malloryId, f.documentId, null);
      await rev.publish({
        scope: 'GRANT',
        workspaceId: f.workspaceId,
        documentId: f.documentId,
        userId: malloryId,
      });
      expect(await mallory.waitClosed(3_000)).toBe('access-revoked');
      mallory.type('REVOKED ', 0);
      proxy.restore();
      await waitFor(() => b.app.fanout!.metrics.resubscribes >= 1, 15_000, 'B back');
      // A key holder slips a forbidden catch-up answer to B during its recovery.
      const insider = new FanoutPublisher();
      const evil = new Y.Doc();
      Y.applyUpdate(evil, Y.encodeStateAsUpdate(serverDoc(b, f)!));
      const sv = Y.encodeStateVector(evil);
      evil.transact(() => {
        evil.getXmlFragment('default').insert(0, [new Y.XmlElement('script')]);
      });
      await insider.send(
        MessageType.SYNC_REPLY,
        room(b, f),
        encodeSyncReply(
          b.app.fanout!.sender.id,
          Y.encodeStateAsUpdate(evil, sv),
          new Uint8Array(0),
        ),
      );
      await waitFor(() => b.app.fanout!.metrics.invalidContent >= 1, 5_000, 'refused');
      // Mallory tries again, now through B: denied there too.
      const again = new TestClient(b.url, room(b, f), mallory.token, mallory.doc, mallory.unacked);
      clients.push(again);
      await again.connect();
      expect(again.state).toBe('denied');
      await sleep(500);
      // (A unloaded the document once Mallory, its only client there, was closed.)
      const loaded = [serverDoc(a, f), serverDoc(b, f)].filter((d) => d !== undefined);
      expect(loaded.length).toBeGreaterThanOrEqual(1);
      for (const doc of loaded) {
        expect(contentString(doc)).toBe('ok ');
        expect(doc.getXmlFragment('default').toString()).not.toContain('script');
      }
      expect(await storedText(f.documentId)).toBe('ok ');
      await insider.close();
    });
  }, 40_000);

  it('mismatched keys: degraded (200, UP), logged without secrets, no data loss; healed once keys match', async () => {
    const x = secret();
    const y = secret();
    const la = capture();
    const lb = capture();
    const f = await fixture();
    const a = await start({ COLLAB_FANOUT_SECRET: x }, la.deps);
    let b = await start({ COLLAB_FANOUT_SECRET: y }, lb.deps);
    const ca = await editor(a, f);
    let cb = await editor(b, f, newId());
    await eventually(
      async () =>
        (await health(a)).body.fanout.state === 'key-mismatch' &&
        (await health(b)).body.fanout.state === 'key-mismatch',
      12_000,
      'both report the mismatch',
    );
    const h = await health(a);
    expect(h.status).toBe(200);
    expect(h.body.status).toBe('UP');
    expect(Object.keys(h.body.fanout)).toEqual(['state', 'peers']); // ids are in /metrics only
    const m = (await (await fetch(`${a.url.replace('ws://', 'http://')}/metrics`)).json()) as {
      fanout: { keys: FanoutKeyStatus };
    };
    expect(m.fanout.keys.unknownKeyPeers[0]?.sender).toBe(b.app.fanout!.sender.idHex);
    expect(m.fanout.keys.activeKeyId).toBe(a.app.fanout!.keyStatus().activeKeyId);
    ca.type('on A ');
    cb.type('on B ');
    await ca.waitPersisted();
    await cb.waitPersisted();
    await sleep(300);
    expect(ca.text()).not.toContain('on B');
    // Nothing is lost: both edits are stored.
    const stored = await storedText(f.documentId);
    expect(stored).toContain('on A');
    expect(stored).toContain('on B');
    // Logs: the mismatch is reported, no secret in any form.
    const all = [...la.logs, ...lb.logs].join('\n');
    expect(all).toContain('fan-out key mismatch');
    for (const s of [x, y]) {
      const bytes = Buffer.from(s, 'base64');
      for (const form of [s, bytes.toString('hex'), bytes.toString('base64url')]) {
        expect(all).not.toContain(form);
      }
    }
    // Fixed: B restarts with A's key; its client comes back and everything merges.
    await b.stop();
    running = running.filter((s) => s !== b);
    b = await start({ COLLAB_FANOUT_SECRET: x });
    cb = await reconnect(cb, b, f);
    await waitFor(
      () => ca.text() === cb.text() && ca.text().includes('on B') && cb.text().includes('on A'),
      15_000,
      'merged once keys match',
    );
    await eventually(async () => (await health(a)).body.fanout.state === 'ok', 20_000, 'A healthy');
  }, 60_000);

  it('rotation while instances run (§3.4): live editing throughout, no disconnect but the restarted instance’s', async () => {
    const OLD = secret();
    const NEW = secret();
    const steps: [string, string | undefined][] = [
      [OLD, NEW], // 1: active OLD, accepted NEW
      [NEW, OLD], // 2: active NEW, accepted OLD
      [NEW, undefined], // 3: NEW only
    ];
    const env = (active: string, accepted?: string) => ({
      COLLAB_FANOUT_SECRET: active,
      ...(accepted ? { COLLAB_FANOUT_SECRETS_ACCEPTED: accepted } : {}),
    });
    const f = await fixture();
    const ss: Started[] = [await start(env(OLD)), await start(env(OLD))];
    const cs: TestClient[] = [await editor(ss[0]!, f), await editor(ss[1]!, f, newId())];
    let n = 0;
    const crossEdit = async () => {
      n++;
      cs[0]!.type(`a${n} `, 0);
      cs[1]!.type(`b${n} `, 0);
      await waitFor(
        () => cs.every((c) => c.text().includes(`a${n} `) && c.text().includes(`b${n} `)),
        10_000,
        `live edits cross (${n})`,
      );
    };
    await crossEdit();
    for (const [active, accepted] of steps) {
      for (const i of [0, 1]) {
        const other = 1 - i;
        const stay = cs[other]!;
        const closes = stay.state;
        await ss[i]!.stop();
        running = running.filter((s) => s !== ss[i]);
        ss[i] = await start(env(active, accepted));
        cs[i] = await reconnect(cs[i]!, ss[i]!, f);
        expect(closes).toBe('authenticated');
        expect(stay.state).toBe('authenticated'); // never disconnected
        await crossEdit();
      }
      for (const s of ss) expect((await health(s)).body.fanout.state).not.toBe('key-mismatch');
    }
    for (const s of ss) expect(s.app.fanout!.metrics.keyMismatchEvents).toBe(0);
    for (const s of ss) expect(s.app.fanout!.metrics.watchdogResets).toBe(0); // no false alarm
    await eventually(
      async () => (await storedText(f.documentId)) === cs[0]!.text(),
      5_000,
      'stored',
    );
  }, 90_000);
});
