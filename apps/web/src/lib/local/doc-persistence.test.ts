import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { LocalStoreError } from './idb';
import {
  COMPACT_AFTER_ROWS,
  DocPersistence,
  LOCAL_RESTORE_ORIGIN,
  RETRY_FAILED_WRITE_MS,
} from './doc-persistence';
import { LocalUserStore } from './user-store';

const REMOTE = { provider: true };
let factory: IDBFactory;
let store: LocalUserStore;
const open: DocPersistence[] = [];

beforeEach(async () => {
  factory = new IDBFactory();
  store = (await LocalUserStore.open({ factory, userId: 'u', create: () => true }))!;
});
afterEach(() => {
  for (const p of open.splice(0)) p.destroy();
  vi.useRealTimers();
});

function attach(doc: Y.Doc, s: Promise<LocalUserStore | null> = Promise.resolve(store)) {
  const onChange = vi.fn();
  const onError = vi.fn<(e: LocalStoreError, op: string) => void>();
  const p = new DocPersistence(doc, {
    docId: 'd1',
    workspaceId: 'w1',
    store: s,
    remoteOrigin: REMOTE,
    onChange,
    onError,
  });
  open.push(p);
  return { p, onChange, onError };
}

const type = (doc: Y.Doc, text: string, origin: unknown = null) =>
  doc.transact(() => doc.getText('t').insert(doc.getText('t').length, text), origin);

const ackOf = (doc: Y.Doc) => btoa(String.fromCharCode(...Y.encodeSnapshot(Y.snapshot(doc))));

async function settled(p: DocPersistence) {
  // Polled often: the compaction test waits here 205 times.
  await vi.waitFor(() => expect(p.unstored).toBe(0), { interval: 1 });
}

describe('storing as changes happen', () => {
  it('stores every update; changes made here are unstored until their write commits', async () => {
    const doc = new Y.Doc();
    const { p } = attach(doc);
    type(doc, 'hello');
    expect(p.unstored).toBe(1); // queued, not stored yet
    await settled(p);
    expect(p.mode).toBe('active');
    const loaded = (await store.loadDoc('d1'))!;
    expect(loaded.record.unsynced).toBe(true);
    expect(loaded.localUpdates).toHaveLength(1);
  });

  it("the server's updates are stored too, but are not changes made here", async () => {
    const doc = new Y.Doc();
    const { p } = attach(doc);
    type(doc, 'from the server', REMOTE);
    expect(p.unstored).toBe(0);
    await vi.waitFor(async () => expect((await store.loadDoc('d1'))?.updates).toHaveLength(1));
    expect((await store.loadDoc('d1'))!.record.unsynced).toBe(false);
  });

  it('updates made before the store is open are kept and stored once it is', async () => {
    const doc = new Y.Doc();
    let resolve!: (s: LocalUserStore) => void;
    const { p } = attach(doc, new Promise((r) => (resolve = r)));
    type(doc, 'early ');
    type(doc, 'bird');
    expect(p.mode).toBe('opening');
    resolve(store);
    await settled(p);
    const restored = new Y.Doc();
    for (const u of (await store.loadDoc('d1'))!.updates) Y.applyUpdate(restored, u);
    expect(restored.getText('t').toString()).toBe('early bird');
  });

  it('no store (no IndexedDB, or not created): nothing is kept, mode off', async () => {
    const doc = new Y.Doc();
    const { p } = attach(doc, Promise.resolve(null));
    type(doc, 'x');
    await vi.waitFor(() => expect(p.mode).toBe('off'));
    expect(p.unstored).toBe(0);
    type(doc, 'y');
    expect(p.unstored).toBe(0);
  });

  it('the store failing to open is reported as failed, never as stored', async () => {
    const doc = new Y.Doc();
    const { p, onError } = attach(doc, Promise.reject(new LocalStoreError('version', 'newer')));
    await vi.waitFor(() => expect(p.mode).toBe('failed'));
    type(doc, 'x');
    expect(p.unstored).toBe(1);
    expect(p.errorKind).toBe('version');
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ kind: 'version' }), 'open');
  });

  it('compacts the page once enough rows accumulated', async () => {
    const doc = new Y.Doc();
    const { p } = attach(doc);
    for (let i = 0; i < COMPACT_AFTER_ROWS + 5; i++) {
      type(doc, `${i} `);
      await settled(p); // one write each
    }
    await vi.waitFor(async () =>
      expect((await store.loadDoc('d1'))!.updates.length).toBeLessThan(COMPACT_AFTER_ROWS),
    );
    const restored = new Y.Doc();
    for (const u of (await store.loadDoc('d1'))!.updates) Y.applyUpdate(restored, u);
    expect(restored.getText('t').toString()).toBe(doc.getText('t').toString());
  });
});

describe('storage failures', () => {
  it('a failed write is reported, its changes stay unstored, and a retry stores them', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const doc = new Y.Doc();
    const { p, onError } = attach(doc);
    const append = vi
      .spyOn(store, 'appendUpdate')
      .mockRejectedValueOnce(new LocalStoreError('quota', 'full'));
    type(doc, 'kept in memory');
    await vi.waitFor(() => expect(p.mode).toBe('failed'));
    expect(p.errorKind).toBe('quota');
    expect(p.unstored).toBe(1);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ kind: 'quota' }), 'write');
    type(doc, ' and more'); // waits for the retry, in order
    expect(p.unstored).toBe(2);
    await vi.advanceTimersByTimeAsync(RETRY_FAILED_WRITE_MS);
    await vi.waitFor(() => expect(p.mode).toBe('active'));
    expect(p.unstored).toBe(0);
    expect(p.errorKind).toBeNull();
    expect(append).toHaveBeenCalledTimes(2);
    const restored = new Y.Doc();
    for (const u of (await store.loadDoc('d1'))!.updates) Y.applyUpdate(restored, u);
    expect(restored.getText('t').toString()).toBe('kept in memory and more');
  });

  it('a closed store (signed out, cleared) fails for good: no retry, nothing claimed stored', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const doc = new Y.Doc();
    const { p } = attach(doc);
    await vi.waitFor(() => expect(p.mode).toBe('active'));
    store.close();
    type(doc, 'x');
    await vi.waitFor(() => expect(p.mode).toBe('failed'));
    expect(p.errorKind).toBe('closed');
    await vi.advanceTimersByTimeAsync(RETRY_FAILED_WRITE_MS * 3);
    expect(p.unstored).toBe(1);
  });
});

describe('restoring', () => {
  it('applies the stored copy with its own origin and says which changes the server lacks', async () => {
    const first = new Y.Doc();
    const a = attach(first);
    type(first, 'acknowledged ');
    await settled(a.p);
    a.p.acknowledge(ackOf(first));
    await vi.waitFor(async () => expect((await store.loadDoc('d1'))!.record.ack).not.toBeNull());
    type(first, 'pending');
    await settled(a.p);
    a.p.destroy();

    const doc = new Y.Doc();
    const origins: unknown[] = [];
    doc.on('update', (_u: Uint8Array, o: unknown) => origins.push(o));
    const b = attach(doc);
    const r = await b.p.restore();
    expect(r.restored).toBe(true);
    expect(doc.getText('t').toString()).toBe('acknowledged pending');
    expect(origins).toEqual([LOCAL_RESTORE_ORIGIN]);
    expect(r.unacknowledged).toHaveLength(1);
    const snap = Y.decodeSnapshot(Uint8Array.from(atob(ackOf(doc)), (c) => c.charCodeAt(0)));
    expect(Y.snapshotContainsUpdate(snap, r.unacknowledged[0]!)).toBe(true);
    // Restored updates are not stored again.
    await new Promise((res) => setTimeout(res, 20));
    expect((await store.loadDoc('d1'))!.updates).toHaveLength(2);
  });

  it('everything acknowledged: restored, nothing pending', async () => {
    const first = new Y.Doc();
    const a = attach(first);
    type(first, 'all saved');
    await settled(a.p);
    a.p.acknowledge(ackOf(first));
    await vi.waitFor(async () => expect((await store.loadDoc('d1'))!.record.unsynced).toBe(false));
    a.p.destroy();
    const b = attach(new Y.Doc());
    expect((await b.p.restore()).unacknowledged).toEqual([]);
  });

  it('nothing stored, no store, or too late to apply: nothing restored', async () => {
    expect((await attach(new Y.Doc()).p.restore()).restored).toBe(false);
    expect((await attach(new Y.Doc(), Promise.resolve(null)).p.restore()).restored).toBe(false);
    const first = new Y.Doc();
    const a = attach(first);
    type(first, 'x');
    await settled(a.p);
    const late = new Y.Doc();
    const r = await attach(late).p.restore(() => false);
    expect(r.restored).toBe(false);
    expect(late.getText('t').toString()).toBe('');
  });

  it('unreadable stored rows: nothing applied, the copy set aside whole, the page loads from the server', async () => {
    const first = new Y.Doc();
    const a = attach(first);
    type(first, 'readable ');
    await settled(a.p);
    type(first, 'and more');
    await settled(a.p);
    a.p.destroy();
    // Damage one stored row, as a broken disk or a bad write might.
    const db = (store as unknown as { db: IDBDatabase }).db;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('updates', 'readwrite');
      const cur = tx.objectStore('updates').openCursor();
      cur.onsuccess = () => {
        const c = cur.result!;
        void c.update({ ...(c.value as object), update: 'not bytes' });
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });

    const doc = new Y.Doc();
    const { p, onError } = attach(doc);
    const r = await p.restore();
    expect(r).toMatchObject({ restored: false, unacknowledged: [], corruptRows: 1 });
    expect(doc.getText('t').toString()).toBe(''); // nothing half-applied
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ kind: 'corrupt' }), 'restore');
    expect(await store.loadDoc('d1')).toBeNull();
    const aside = (await store.listDocs()).find((d) => d.docId.startsWith('d1#set-aside:'))!;
    expect(aside).toMatchObject({ state: 'quarantined', unsynced: true });
    expect((await store.loadDoc(aside.docId))!).toMatchObject({ corruptRows: 1 });
    expect((await store.loadDoc(aside.docId))!.updates).toHaveLength(1); // kept, not deleted
  });

  it('a read failure is reported and the page loads from the server instead', async () => {
    const { p, onError } = attach(new Y.Doc());
    vi.spyOn(store, 'loadDoc').mockRejectedValueOnce(new LocalStoreError('unknown', 'Internal'));
    expect((await p.restore()).restored).toBe(false);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ kind: 'unknown' }), 'restore');
  });
});

describe('when the server refuses', () => {
  it('lost access: a saved copy is deleted, and storing stops', async () => {
    const doc = new Y.Doc();
    const { p } = attach(doc);
    type(doc, 'private');
    await settled(p);
    p.acknowledge(ackOf(doc));
    await vi.waitFor(async () => expect((await store.loadDoc('d1'))!.record.unsynced).toBe(false));
    await p.forget();
    expect(await store.loadDoc('d1')).toBeNull();
    expect(await store.listDocs()).toEqual([]);
    expect(p.mode).toBe('off');
    type(doc, 'after');
    await new Promise((res) => setTimeout(res, 20));
    expect(await store.listDocs()).toEqual([]);
  });

  it('lost access with unsynced changes: set aside, never deleted silently nor restored', async () => {
    const doc = new Y.Doc();
    const { p } = attach(doc);
    type(doc, 'stored ');
    await settled(p);
    type(doc, 'still queued'); // not written yet when access ends
    await p.forget();
    expect(await store.loadDoc('d1')).toBeNull(); // the next load starts from the server
    const aside = (await store.listDocs()).find((d) => d.docId.startsWith('d1#set-aside:'))!;
    expect(aside).toMatchObject({ state: 'quarantined', unsynced: true });
    const kept = new Y.Doc();
    for (const u of (await store.loadDoc(aside.docId))!.updates) Y.applyUpdate(kept, u);
    expect(kept.getText('t').toString()).toBe('stored still queued');
    expect(await store.unsyncedCount()).toBe(1); // the sign-out warning still sees it
    expect((await attach(new Y.Doc()).p.restore()).restored).toBe(false);
  });

  it('refused for good (too large, content rules): set aside, so the next load starts from the server', async () => {
    const doc = new Y.Doc();
    const { p } = attach(doc);
    type(doc, 'refused');
    await settled(p);
    await p.setAside();
    expect(await store.loadDoc('d1')).toBeNull();
    const aside = (await store.listDocs()).find((d) => d.docId.startsWith('d1#set-aside:'));
    expect(aside).toMatchObject({ state: 'quarantined', unsynced: true });
    expect((await attach(new Y.Doc()).p.restore()).restored).toBe(false);
  });
});

describe('acknowledgements', () => {
  it('records the latest acknowledgement; a burst writes only what is needed', async () => {
    const doc = new Y.Doc();
    const { p } = attach(doc);
    type(doc, 'a');
    await settled(p);
    const record = vi.spyOn(store, 'recordAck');
    const first = ackOf(doc);
    type(doc, 'b');
    await settled(p);
    p.acknowledge(first);
    p.acknowledge(first);
    p.acknowledge(ackOf(doc)); // latest wins
    await vi.waitFor(async () => expect((await store.loadDoc('d1'))!.record.unsynced).toBe(false));
    expect(record.mock.calls.length).toBeLessThanOrEqual(2);
    expect(record.mock.calls.at(-1)![1]).toBe(ackOf(doc));
  });
});
