import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { DocumentStore } from '../../src/persistence/store.js';
import { sleep, TestClient, waitFor, contentString, contentText } from '../support/client.js';
import {
  admin,
  COLLAB_URL,
  fixture,
  purgeDocument,
  snapshotSeq,
  updateRows,
  type Fixture,
} from '../support/db.js';
import { FakeBackend } from '../support/fake-backend.js';
import { FaultyPool, startCollab, type Started } from '../support/harness.js';
import pg from 'pg';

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
});

async function start(env: Record<string, string> = {}, pool?: pg.Pool): Promise<Started> {
  const s = await startCollab(
    backend,
    env,
    pool ? { pool, retryInitialMs: 100 } : { retryInitialMs: 100 },
  );
  running.push(s);
  return s;
}

async function editor(s: Started, f: Fixture, doc?: Y.Doc): Promise<TestClient> {
  backend.document(f.workspaceId, f.documentId);
  backend.setAccess(f.userId, f.documentId, 'EDIT');
  const c = await TestClient.open(
    s.url,
    s.room(f.workspaceId, f.documentId),
    backend.token(f.userId),
    doc,
  );
  clients.push(c);
  expect(c.state).toBe('authenticated');
  return c;
}

/** Loads the stored state the way a fresh server would, straight from the database. */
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

describe('persistence', () => {
  it('stores updates, acknowledges them after commit, and serves them after a restart', async () => {
    const f = await fixture();
    const s1 = await start();
    const a = await editor(s1, f);
    a.type('Hello');
    await a.waitPersisted();
    a.type(' world', 5);
    await a.waitPersisted();
    expect(await storedText(f.documentId)).toBe('Hello world');
    expect(await updateRows(f.documentId)).toBeGreaterThanOrEqual(1);

    await a.disconnect();
    await s1.stop();
    running = running.filter((r) => r !== s1);

    const s2 = await start();
    const b = await editor(s2, f);
    await b.waitText('Hello world');
  });

  it('sends the persisted acknowledgement only after the transaction commits', async () => {
    const f = await fixture();
    const pool = new FaultyPool();
    try {
      const s = await start({}, pool);
      const a = await editor(s, f);
      // On connect the server acknowledges what was already stored (nothing yet).
      await waitFor(() => a.persistedAcks() === 1, 5_000, 'connect acknowledgement');
      let release!: () => void;
      pool.holdCommit = new Promise<void>((r) => (release = r));
      a.type('pending');
      await waitFor(
        () => pool.statements.some((q) => q.startsWith('INSERT INTO document_updates')),
        5_000,
        'insert',
      );
      await sleep(200);
      // In memory and inserted, but not committed: no acknowledgement, nothing visible.
      expect(a.persistedAcks()).toBe(1);
      expect(a.persistedAll()).toBe(false);
      expect(await updateRows(f.documentId)).toBe(0);
      pool.holdCommit = undefined;
      release();
      await a.waitPersisted();
      expect(await updateRows(f.documentId)).toBe(1);
    } finally {
      await Promise.all(running.map((r) => r.stop().catch(() => {})));
      running = [];
      await pool.end();
    }
  });

  it('keeps unacknowledged updates in memory through a database outage and stores them when it returns', async () => {
    const f = await fixture();
    const pool = new FaultyPool();
    try {
      const s = await start({}, pool);
      const a = await editor(s, f);
      a.type('before ');
      await a.waitPersisted();
      const acks = a.persistedAcks();

      pool.failing = true;
      a.type('during', 7);
      await waitFor(() => s.app.metrics.persistFailures >= 2, 5_000, 'failed and retried stores');
      expect(a.persistedAcks()).toBe(acks);
      expect(a.persistedAll()).toBe(false);
      expect(s.app.persistence.unsaved(s.room(f.workspaceId, f.documentId))).toBeGreaterThan(0);
      expect(await storedText(f.documentId)).toBe('before ');

      // Back: the backoff retry stores it without any new edit, then acknowledges.
      pool.failing = false;
      await a.waitPersisted(10_000);
      expect(await storedText(f.documentId)).toBe('before during');
      expect(s.app.persistence.unsaved(s.room(f.workspaceId, f.documentId))).toBe(0);
    } finally {
      await Promise.all(running.map((r) => r.stop().catch(() => {})));
      running = [];
      await pool.end();
    }
  });

  it('counts a write still in progress as unsaved: 0 only after COMMIT, through repeated failures', async () => {
    const f = await fixture();
    const pool = new FaultyPool();
    try {
      const s = await start({}, pool);
      const r = s.room(f.workspaceId, f.documentId);
      const a = await editor(s, f);
      a.type('before ');
      await a.waitPersisted();
      const acks = a.persistedAcks();

      pool.failing = true;
      a.type('during', 7);
      await waitFor(() => s.app.metrics.persistFailures >= 2, 5_000, 'failed and retried stores');
      expect(s.app.persistence.unsaved(r)).toBeGreaterThan(0);

      // The database is back but slow: the retry's COMMIT is held, so nothing is committed yet.
      let release!: () => void;
      pool.holdCommit = new Promise<void>((done) => (release = done));
      const from = pool.statements.length;
      pool.failing = false;
      await waitFor(
        () => pool.statements.slice(from).includes('COMMIT'),
        5_000,
        'the retry reaching COMMIT',
      );
      await sleep(100); // several polling periods with the write in progress
      expect(s.app.persistence.unsaved(r)).toBeGreaterThan(0);
      expect(a.persistedAcks()).toBe(acks);
      expect(await storedText(f.documentId)).toBe('before ');

      release();
      pool.holdCommit = undefined;
      await waitFor(() => s.app.persistence.unsaved(r) === 0, 5_000, 'committed');
      // Once it reads 0, the database already has it.
      expect(await storedText(f.documentId)).toBe('before during');
      await a.waitPersisted();
    } finally {
      await Promise.all(running.map((r) => r.stop().catch(() => {})));
      running = [];
      await pool.end();
    }
  });

  it('loses nothing when the server stops while the database is down: the client resends what was never acknowledged', async () => {
    const f = await fixture();
    const pool = new FaultyPool();
    const s1 = await start({}, pool);
    const a = await editor(s1, f);
    a.type('saved ');
    await a.waitPersisted();
    pool.failing = true;
    a.type('unsaved', 6);
    await waitFor(() => s1.app.metrics.persistFailures >= 1, 5_000, 'failed store');
    expect(a.persistedAll()).toBe(false);
    // The server goes away with the update only in its memory (and the client's).
    await s1.stop();
    running = running.filter((r) => r !== s1);
    await pool.end();
    expect(await storedText(f.documentId)).toBe('saved ');

    const s2 = await start();
    await a.disconnect();
    const again = new TestClient(
      s2.url,
      s2.room(f.workspaceId, f.documentId),
      backend.token(f.userId),
      a.doc,
      a.unacked,
    );
    expect(again.persistedAll()).toBe(false);
    clients.push(again);
    await again.connect();
    await again.waitPersisted();
    expect(await storedText(f.documentId)).toBe('saved unsaved');
  });

  it('refuses the connection when the document cannot be loaded, instead of serving it empty', async () => {
    const f = await fixture();
    const s0 = await start();
    const a = await editor(s0, f);
    a.type('existing content');
    await a.waitPersisted();
    await a.disconnect();

    const pool = new FaultyPool();
    try {
      const s = await start({}, pool);
      pool.failWhen = /^SELECT state, last_seq FROM document_snapshots/;
      backend.setAccess(f.userId, f.documentId, 'EDIT');
      const b = await TestClient.open(
        s.url,
        s.room(f.workspaceId, f.documentId),
        backend.token(f.userId),
      );
      clients.push(b);
      await waitFor(() => b.state === 'denied' || b.state === 'closed', 5_000, 'refusal');
      expect(b.deniedReason ?? b.closeReason).toBe('unavailable');
      expect(b.text()).toBe('');
      // Nothing was written over the stored state.
      expect(await storedText(f.documentId)).toBe('existing content');
    } finally {
      await Promise.all(running.map((r) => r.stop().catch(() => {})));
      running = [];
      await pool.end();
    }
  });

  it('compacts the log into a snapshot and loads the same content', async () => {
    const f = await fixture();
    const s = await start({ COLLAB_COMPACT_AFTER_UPDATES: '5' });
    const a = await editor(s, f);
    let expected = '';
    for (let i = 0; i < 12; i++) {
      a.type(`${i};`, expected.length);
      expected += `${i};`;
      await a.waitPersisted();
    }
    contentText(a.doc).delete(0, 3); // deleted content is collected in the snapshot
    expected = expected.slice(3);
    await a.waitPersisted();
    await waitFor(() => s.app.metrics.compactions >= 2, 5_000, 'compactions');
    expect(await snapshotSeq(f.documentId)).not.toBeNull();
    expect(await updateRows(f.documentId)).toBeLessThan(5);
    expect(await storedText(f.documentId)).toBe(expected);
  });

  it('rolls a failed compaction back completely', async () => {
    const f = await fixture();
    const pool = new FaultyPool();
    try {
      const s = await start({ COLLAB_COMPACT_AFTER_UPDATES: '3' }, pool);
      const a = await editor(s, f);
      // Fail after the snapshot upsert, before the merged rows are deleted.
      pool.failWhen = /^DELETE FROM document_updates/;
      for (const word of ['one ', 'two ', 'three ', 'four ']) {
        a.type(word, a.text().length);
        await a.waitPersisted();
      }
      await waitFor(() => s.app.metrics.compactionFailures >= 1, 5_000, 'failed compaction');
      expect(await snapshotSeq(f.documentId)).toBeNull(); // the upsert was rolled back with it
      expect(await updateRows(f.documentId)).toBe(4);
      expect(await storedText(f.documentId)).toBe('one two three four ');
      // Editing and acknowledgements carry on; the next compaction succeeds.
      pool.failWhen = undefined;
      a.type('five', a.text().length);
      await a.waitPersisted();
      await waitFor(() => s.app.metrics.compactions >= 1, 5_000, 'compaction');
      expect(await storedText(f.documentId)).toBe('one two three four five');
      expect(await updateRows(f.documentId)).toBe(0);
    } finally {
      await Promise.all(running.map((r) => r.stop().catch(() => {})));
      running = [];
      await pool.end();
    }
  });

  it('never loses an append that races a compaction', async () => {
    const f = await fixture();
    const pools = [0, 1, 2].map(() => new pg.Pool({ connectionString: COLLAB_URL, max: 4 }));
    try {
      const stores = pools.map((p) => new DocumentStore(p));
      const source = new Y.Doc();
      const updates: Uint8Array[] = [];
      source.on('update', (u: Uint8Array) => updates.push(u));
      for (let i = 0; i < 60; i++) source.getArray<number>('n').push([i]);
      // Appends from two connections interleaved with repeated compactions from a third.
      await Promise.all([
        (async () => {
          for (const u of updates.filter((_, i) => i % 2 === 0))
            await stores[0]!.append(f.documentId, u);
        })(),
        (async () => {
          for (const u of updates.filter((_, i) => i % 2 === 1))
            await stores[1]!.append(f.documentId, u);
        })(),
        (async () => {
          for (let i = 0; i < 15; i++) {
            await stores[2]!.compact(f.documentId);
            await sleep(2);
          }
        })(),
      ]);
      const loaded = await stores[2]!.load(f.documentId);
      const doc = new Y.Doc();
      for (const u of loaded.updates) Y.applyUpdate(doc, u);
      expect(
        doc
          .getArray<number>('n')
          .toArray()
          .sort((x, y) => x - y),
      ).toEqual([...Array(60).keys()]);
    } finally {
      await Promise.all(pools.map((p) => p.end()));
    }
  });

  it('closes the room when the document is purged while open', async () => {
    const f = await fixture();
    const s = await start();
    const a = await editor(s, f);
    a.type('soon gone');
    await a.waitPersisted();
    await purgeDocument(f.documentId);
    a.type('!', 9);
    expect(await a.waitClosed()).toBe('document-deleted');
  });

  it('keeps editing and acknowledging while Redis is down', async () => {
    const f = await fixture();
    const s = await start({ REDIS_URL: 'redis://127.0.0.1:1' });
    const a = await editor(s, f);
    a.type('no redis needed');
    await a.waitPersisted();
    expect(await storedText(f.documentId)).toBe('no redis needed');
    expect(s.app.subscriber.connected).toBe(false);
  });
});

describe('readSince: reconciling open documents with the database (Phase 5 M4)', () => {
  function edit(doc: Y.Doc, text: string): Uint8Array {
    const sv = Y.encodeStateVector(doc);
    const p = new Y.XmlElement('paragraph');
    p.insert(0, [new Y.XmlText(text)]);
    doc.getXmlFragment('default').insert(0, [p]);
    return Y.encodeStateAsUpdate(doc, sv);
  }

  it('reads only what came after the mark; the mark stops before rows that are not settled', async () => {
    const f = await fixture();
    const pool = new pg.Pool({ connectionString: COLLAB_URL, max: 2 });
    try {
      const store = new DocumentStore(pool);
      const doc = new Y.Doc();
      await store.append(f.documentId, edit(doc, 'old'));
      // Make the first row settled (older than 10 s), as if stored before the load.
      await admin.query(
        `UPDATE document_updates SET created_at = now() - interval '1 minute' WHERE document_id = $1`,
        [f.documentId],
      );
      const first = await store.readSince(f.documentId, undefined);
      expect(first.updates).toHaveLength(0); // a document just loaded has the settled rows
      expect(first.full).toBe(false);
      await store.append(f.documentId, edit(doc, 'new'));
      const second = await store.readSince(f.documentId, first.mark);
      expect(second.updates).toHaveLength(1);
      expect(second.mark).toBe(first.mark); // not settled yet: read again next time
      const again = await store.readSince(f.documentId, second.mark);
      expect(again.updates).toHaveLength(1);
      await admin.query(
        `UPDATE document_updates SET created_at = now() - interval '1 minute' WHERE document_id = $1`,
        [f.documentId],
      );
      const settled = await store.readSince(f.documentId, again.mark);
      expect(settled.updates).toHaveLength(1);
      expect(BigInt(settled.mark)).toBeGreaterThan(BigInt(first.mark));
      const nothing = await store.readSince(f.documentId, settled.mark);
      expect(nothing.updates).toHaveLength(0);
      expect(nothing.mark).toBe(settled.mark);
    } finally {
      await pool.end();
    }
  });

  it('after compaction folded rows past the mark: everything (snapshot and log)', async () => {
    const f = await fixture();
    const pool = new pg.Pool({ connectionString: COLLAB_URL, max: 2 });
    try {
      const store = new DocumentStore(pool);
      const doc = new Y.Doc();
      await store.append(f.documentId, edit(doc, 'one'));
      const first = await store.readSince(f.documentId, undefined);
      await store.append(f.documentId, edit(doc, 'two'));
      await store.compact(f.documentId);
      await store.append(f.documentId, edit(doc, 'three'));
      const read = await store.readSince(f.documentId, first.mark);
      expect(read.full).toBe(true);
      const copy = new Y.Doc();
      for (const u of read.updates) Y.applyUpdate(copy, u);
      expect(contentString(copy)).toBe(contentString(doc));
    } finally {
      await pool.end();
    }
  });
});
