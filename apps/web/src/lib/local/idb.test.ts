/**
 * M0 spike, deterministic half: IndexedDB semantics the local store relies on, checked against
 * fake-indexeddb (a spec implementation). What a spec implementation cannot show (a real crash,
 * a real quota, real disk) is checked in a real browser by e2e/spike/idb-spike.spec.ts.
 */
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import {
  deleteDatabase,
  listDatabases,
  LocalStoreError,
  openDatabase,
  runTransaction,
  toLocalStoreError,
} from './idb';

let factory: IDBFactory;
beforeEach(() => {
  factory = new IDBFactory();
});

// The spike's layout: updates keyed [docId, seq] (seq from autoIncrement-free counters is not
// needed: an auto key per store works across tabs), plus one meta record per page.
function upgrade(db: IDBDatabase) {
  if (!db.objectStoreNames.contains('updates')) {
    db.createObjectStore('updates', { autoIncrement: true }).createIndex('doc', 'docId');
  }
  if (!db.objectStoreNames.contains('docs')) db.createObjectStore('docs', { keyPath: 'docId' });
}

const open = (name = 'spike', onVersionChange?: () => void) =>
  openDatabase(factory, name, 1, { upgrade, ...(onVersionChange ? { onVersionChange } : {}) });

type Row = { docId: string; update: Uint8Array };

function append(db: IDBDatabase, docId: string, update: Uint8Array, meta?: object) {
  return runTransaction(db, ['updates', 'docs'], 'readwrite', (tx) => {
    tx.objectStore('updates').add({ docId, update } satisfies Row);
    if (meta) tx.objectStore('docs').put({ docId, ...meta });
    return () => undefined;
  });
}

function readAll(db: IDBDatabase, docId: string) {
  return runTransaction(db, 'updates', 'readonly', (tx) => {
    const req = tx.objectStore('updates').index('doc').getAll(IDBKeyRange.only(docId));
    return () => (req.result as Row[]).map((r) => r.update);
  });
}

/** Compaction as the spike proposes it: read, merge, write, delete exactly the keys read. */
function compact(db: IDBDatabase, docId: string) {
  return runTransaction(db, 'updates', 'readwrite', (tx) => {
    const store = tx.objectStore('updates');
    const keysReq = store.index('doc').getAllKeys(IDBKeyRange.only(docId));
    const valsReq = store.index('doc').getAll(IDBKeyRange.only(docId));
    let removed = 0;
    valsReq.onsuccess = () => {
      const keys = keysReq.result;
      const rows = valsReq.result as Row[];
      if (rows.length < 2) return;
      store.add({ docId, update: Y.mergeUpdates(rows.map((r) => r.update)) } satisfies Row);
      for (const k of keys) store.delete(k);
      removed = keys.length;
    };
    return () => removed;
  });
}

function edit(doc: Y.Doc, text: string) {
  doc.getText('t').insert(doc.getText('t').length, text);
}

function updatesOf(doc: Y.Doc) {
  const out: Uint8Array[] = [];
  doc.on('update', (u: Uint8Array) => out.push(u));
  return out;
}

describe('transaction completion', () => {
  it('resolves only after the transaction commits, not on request success', async () => {
    const db = await open();
    const order: string[] = [];
    const done = runTransaction(db, 'updates', 'readwrite', (tx) => {
      const req = tx.objectStore('updates').add({ docId: 'd', update: new Uint8Array([1]) });
      req.onsuccess = () => order.push('request success');
      tx.addEventListener('complete', () => order.push('complete'));
      return () => order.push('resolved');
    });
    await done;
    expect(order).toEqual(['request success', 'complete', 'resolved']);
  });

  it('a later failing request aborts the whole transaction: the earlier write is undone', async () => {
    const db = await open();
    await runTransaction(db, 'docs', 'readwrite', (tx) => {
      tx.objectStore('docs').add({ docId: 'd', n: 1 });
      return () => undefined;
    });
    const firstOk = vi.fn();
    const failing = runTransaction(db, ['updates', 'docs'], 'readwrite', (tx) => {
      tx.objectStore('updates').add({ docId: 'd', update: new Uint8Array([1]) }).onsuccess =
        firstOk;
      tx.objectStore('docs').add({ docId: 'd', n: 2 }); // ConstraintError: key exists
      return () => undefined;
    });
    await expect(failing).rejects.toBeInstanceOf(LocalStoreError);
    expect(firstOk).toHaveBeenCalled(); // its request succeeded…
    expect(await readAll(db, 'd')).toEqual([]); // …and yet nothing of the transaction is kept
  });

  it('a guarded request callback that throws aborts and reports that error', async () => {
    const db = await open();
    const bug = new TypeError('callback bug');
    const p = runTransaction(db, 'updates', 'readwrite', (tx, guard) => {
      const store = tx.objectStore('updates');
      store.add({ docId: 'd', update: new Uint8Array([1]) }).onsuccess = guard(() => {
        throw bug;
      });
      return () => undefined;
    });
    await expect(p).rejects.toMatchObject({ kind: 'aborted', cause: bug });
    expect(await readAll(db, 'd')).toEqual([]);
  });

  it('a throwing body aborts and reports the thrown error', async () => {
    const db = await open();
    const quota = new DOMException('full', 'QuotaExceededError');
    const p = runTransaction(db, 'updates', 'readwrite', (tx) => {
      tx.objectStore('updates').add({ docId: 'd', update: new Uint8Array([1]) });
      throw quota;
    });
    await expect(p).rejects.toMatchObject({ kind: 'quota', cause: quota });
    expect(await readAll(db, 'd')).toEqual([]);
  });

  it('an explicit abort rejects; the update and its metadata are kept together or not at all', async () => {
    const db = await open();
    const p = runTransaction(db, ['updates', 'docs'], 'readwrite', (tx) => {
      tx.objectStore('updates').add({ docId: 'd', update: new Uint8Array([1]) });
      tx.objectStore('docs').put({ docId: 'd', lastAck: 'x' });
      tx.abort();
      return () => undefined;
    });
    await expect(p).rejects.toMatchObject({ kind: 'aborted' });
    const meta = await runTransaction(db, 'docs', 'readonly', (tx) => {
      const r = tx.objectStore('docs').get('d');
      return () => r.result as unknown;
    });
    expect(meta).toBeUndefined();
    expect(await readAll(db, 'd')).toEqual([]);
  });

  it('a read function that throws after commit reports corrupt (the write itself stays)', async () => {
    const db = await open();
    const p = runTransaction(db, 'updates', 'readwrite', (tx) => {
      tx.objectStore('updates').add({ docId: 'd', update: new Uint8Array([1]) });
      return () => {
        throw new Error('bad shape');
      };
    });
    await expect(p).rejects.toMatchObject({ kind: 'corrupt' });
    expect(await readAll(db, 'd')).toHaveLength(1);
  });
});

describe('closed connections never recreate data', () => {
  it('a write on a closed connection fails with closed', async () => {
    const db = await open();
    db.close();
    await expect(append(db, 'd', new Uint8Array([1]))).rejects.toMatchObject({ kind: 'closed' });
  });

  it('deleting the database closes the other connection first; its stale write fails and nothing comes back', async () => {
    const tabA = await open('user-a', () => {});
    const versionChange = vi.fn();
    const tabB = await open('user-a', versionChange);
    await append(tabA, 'd', new Uint8Array([1]));
    const blocked = vi.fn();
    tabA.close();
    await deleteDatabase(factory, 'user-a', blocked);
    expect(versionChange).toHaveBeenCalled();
    expect(blocked).not.toHaveBeenCalled();
    // A write still queued in tab B (an edit that arrives after sign-out):
    await expect(append(tabB, 'd', new Uint8Array([2]))).rejects.toMatchObject({ kind: 'closed' });
    expect(await listDatabases(factory)).toEqual([]);
  });

  it('a connection that does not close on versionchange blocks deletion (reported, then completes)', async () => {
    // A raw connection with no versionchange handler, like a tab running foreign code.
    const raw = await new Promise<IDBDatabase>((resolve) => {
      const r = factory.open('user-a', 1);
      r.onupgradeneeded = () => upgrade(r.result);
      r.onsuccess = () => resolve(r.result);
    });
    const blocked = vi.fn(() => raw.close());
    await deleteDatabase(factory, 'user-a', blocked);
    expect(blocked).toHaveBeenCalled();
    expect(await listDatabases(factory)).toEqual([]);
  });

  it('deleting is idempotent: a missing database deletes fine', async () => {
    await deleteDatabase(factory, 'never-created');
    await deleteDatabase(factory, 'never-created');
    expect(await listDatabases(factory)).toEqual([]);
  });
});

describe('upgrades', () => {
  it('an upgrade that throws leaves the old version and data untouched', async () => {
    const v1 = await open('u');
    await append(v1, 'd', new Uint8Array([7]));
    v1.close();
    await expect(
      openDatabase(factory, 'u', 2, {
        upgrade: (db) => {
          db.createObjectStore('extra');
          throw new Error('migration bug');
        },
      }),
    ).rejects.toBeInstanceOf(LocalStoreError);
    const again = await open('u');
    expect(again.version).toBe(1);
    expect([...again.objectStoreNames]).not.toContain('extra');
    expect((await readAll(again, 'd')).map((u) => Array.from(u))).toEqual([[7]]);
  });

  it('an older code version cannot open a newer database: reported as version', async () => {
    const v3 = await openDatabase(factory, 'u', 3, { upgrade });
    v3.close();
    await expect(open('u')).rejects.toMatchObject({ kind: 'version' });
  });

  it('an open connection of the old version closes itself so the upgrade is not blocked', async () => {
    const onVersionChange = vi.fn();
    const old = await open('u', onVersionChange);
    const v2 = await openDatabase(factory, 'u', 2, { upgrade });
    expect(onVersionChange).toHaveBeenCalled();
    expect(v2.version).toBe(2);
    await expect(append(old, 'd', new Uint8Array([1]))).rejects.toMatchObject({ kind: 'closed' });
  });
});

describe('two tabs on one page', () => {
  it('appends from two connections interleaved with compaction lose nothing', async () => {
    const tabA = await open();
    const tabB = await open();
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const fromA = updatesOf(docA);
    const fromB = updatesOf(docB);
    const writes: Promise<unknown>[] = [];
    const compactions: Promise<number>[] = [];
    for (let i = 0; i < 60; i++) {
      edit(docA, `a${i} `);
      edit(docB, `b${i} `);
      writes.push(append(tabA, 'd', fromA[fromA.length - 1]!));
      writes.push(append(tabB, 'd', fromB[fromB.length - 1]!));
      // Compaction issued from either tab while writes are in flight.
      if (i % 7 === 3) compactions.push(compact(i % 2 ? tabA : tabB, 'd'));
    }
    await Promise.all(writes);
    expect((await Promise.all(compactions)).some((n) => n > 0)).toBe(true);
    const restored = new Y.Doc();
    for (const u of await readAll(tabA, 'd')) Y.applyUpdate(restored, u);
    const expected = new Y.Doc();
    Y.applyUpdate(expected, Y.encodeStateAsUpdate(docA));
    Y.applyUpdate(expected, Y.encodeStateAsUpdate(docB));
    expect(restored.getText('t').toString()).toBe(expected.getText('t').toString());
    expect(Y.encodeStateVector(restored)).toEqual(Y.encodeStateVector(expected));
  });

  it('compaction never deletes a key it did not read (a write committed just after its read survives)', async () => {
    const tabA = await open();
    const tabB = await open();
    const doc = new Y.Doc();
    const ups = updatesOf(doc);
    edit(doc, 'one');
    edit(doc, 'two');
    await append(tabA, 'd', ups[0]!);
    await append(tabA, 'd', ups[1]!);
    edit(doc, 'three');
    // Issued in this order: IndexedDB runs overlapping readwrite transactions one at a time in
    // order of creation, so the compaction sees two rows and B's add lands after it.
    const c = compact(tabA, 'd');
    const w = append(tabB, 'd', ups[2]!);
    expect(await c).toBe(2);
    await w;
    const restored = new Y.Doc();
    for (const u of await readAll(tabB, 'd')) Y.applyUpdate(restored, u);
    expect(restored.getText('t').toString()).toBe('onetwothree');
  });
});

describe('Yjs 13.6 compatibility', () => {
  it('stored updates restore the same document; re-applying them changes nothing', async () => {
    const db = await open();
    const doc = new Y.Doc();
    const ups = updatesOf(doc);
    for (let i = 0; i < 25; i++) edit(doc, `x${i}`);
    doc.getText('t').delete(0, 5);
    for (const u of ups) await append(db, 'd', u);
    const restored = new Y.Doc();
    const stored = await readAll(db, 'd');
    for (const u of stored) Y.applyUpdate(restored, u);
    expect(restored.getText('t').toString()).toBe(doc.getText('t').toString());
    const again = vi.fn();
    restored.on('update', again);
    for (const u of stored) Y.applyUpdate(restored, u);
    Y.applyUpdate(restored, Y.encodeStateAsUpdate(doc));
    expect(again).not.toHaveBeenCalled(); // duplicates have no effect and emit nothing
  });

  it('a restored copy syncs with a server copy through the state-vector exchange the provider uses', () => {
    // Server and client share history, then both change while apart.
    const server = new Y.Doc();
    edit(server, 'shared ');
    const client = new Y.Doc();
    Y.applyUpdate(client, Y.encodeStateAsUpdate(server));
    edit(server, 'server-side ');
    edit(client, 'offline-edit ');
    // The client's copy as restored from IndexedDB after a reload:
    const restored = new Y.Doc();
    Y.applyUpdate(restored, Y.encodeStateAsUpdate(client));

    // SyncStep1 carries the asker's state vector; SyncStep2 answers with exactly what it lacks
    // (y-protocols' writeSyncStep1/readSyncStep1 do this, the provider sends them on connect).
    const roundTrip = (asker: Y.Doc, answerer: Y.Doc) => {
      const step2 = Y.encodeStateAsUpdate(answerer, Y.encodeStateVector(asker));
      Y.applyUpdate(asker, step2, 'remote');
    };
    roundTrip(restored, server); // restored asks, server answers what restored lacks
    roundTrip(server, restored); // server asks, restored answers its offline edit
    expect(restored.getText('t').toString()).toBe(server.getText('t').toString());
    expect(server.getText('t').toString()).toContain('offline-edit');
    // Doing it again (a reconnect) changes nothing on either side.
    const changed = vi.fn();
    server.on('update', changed);
    restored.on('update', changed);
    roundTrip(restored, server);
    roundTrip(server, restored);
    expect(changed).not.toHaveBeenCalled();
  });

  it('a snapshot of the server state tells which local changes are not yet confirmed', () => {
    const doc = new Y.Doc();
    const ups = updatesOf(doc);
    edit(doc, 'confirmed ');
    const ack = Y.encodeSnapshotV2(Y.snapshot(doc));
    edit(doc, 'pending');
    const snap = Y.decodeSnapshotV2(ack);
    expect(Y.snapshotContainsUpdate(snap, ups[0]!)).toBe(true);
    expect(Y.snapshotContainsUpdate(snap, ups[1]!)).toBe(false);
    // The same check works on the merged stored state (what compaction leaves).
    expect(Y.snapshotContainsUpdate(snap, Y.mergeUpdates(ups))).toBe(false);
    expect(Y.snapshotContainsUpdate(snap, ups[0]!)).toBe(true);
  });
});

describe('errors', () => {
  it('maps browser error names to kinds', () => {
    const kinds = [
      ['QuotaExceededError', 'quota'],
      ['InvalidStateError', 'closed'],
      ['VersionError', 'version'],
      ['AbortError', 'aborted'],
      ['DataError', 'corrupt'],
      ['UnknownError', 'unavailable'],
      ['SomethingElse', 'unknown'],
    ] as const;
    for (const [name, kind] of kinds) {
      expect(toLocalStoreError(new DOMException('x', name)).kind).toBe(kind);
    }
    const e = new LocalStoreError('quota', 'x');
    expect(toLocalStoreError(e)).toBe(e);
    expect(toLocalStoreError('text', 'closed').kind).toBe('closed');
  });

  it('a factory that throws on open reports unavailable', async () => {
    const broken = {
      open: () => {
        throw new DOMException('denied', 'SecurityError');
      },
    } as unknown as IDBFactory;
    await expect(openDatabase(broken, 'x', 1, { upgrade })).rejects.toMatchObject({
      kind: 'unavailable',
    });
  });
});
