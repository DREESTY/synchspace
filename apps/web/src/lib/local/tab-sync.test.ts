/** Several tabs on one user's store (Phase 6 M5): the store's side, cleanup, random histories. */
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { ApiError } from '../api/errors';
import { installLocks } from '../../test/locks';
import { DocPersistence, LOCAL_RESTORE_ORIGIN } from './doc-persistence';
import { HeldEdits } from './held-edits';
import { LocalData } from './local-data';
import { snapshotCovers, standsOn } from './refused';
import { revalidateLocalCopies } from './revalidate';
import { TabSync, unlessOpen } from './tab-sync';
import { LocalUserStore } from './user-store';

let factory: IDBFactory;
let stores: LocalUserStore[] = [];
let cleanups: (() => void)[] = [];
beforeEach(() => {
  factory = new IDBFactory();
  cleanups = [installLocks()];
});
afterEach(() => {
  for (const c of cleanups.reverse()) c();
  stores.forEach((s) => s.close());
  stores = [];
  vi.restoreAllMocks();
});
async function connection() {
  const s = (await LocalUserStore.open({ factory, userId: 'u1', create: () => true }))!;
  stores.push(s);
  return s;
}
const ackOf = (doc: Y.Doc) => btoa(String.fromCharCode(...Y.encodeSnapshot(Y.snapshot(doc))));
const textUpdate = (text: string) => {
  const d = new Y.Doc();
  d.getText('t').insert(0, text);
  return Y.encodeStateAsUpdate(d);
};
const union = async (store: LocalUserStore, docId = 'd1') => {
  const d = new Y.Doc();
  for (const u of (await store.loadDoc(docId))!.updates) Y.applyUpdate(d, u);
  return d;
};

/** One tab's page: stored and followed like in a session, without a server. */
async function page(store: LocalUserStore, connected = () => false) {
  const doc = new Y.Doc();
  const owed: Uint8Array[] = [];
  doc.on('update', (u: Uint8Array, origin: unknown) => {
    if (origin !== LOCAL_RESTORE_ORIGIN) owed.push(u);
  });
  const pending = () => (owed.length > 0 ? Y.mergeUpdates(owed) : null);
  const persistence = new DocPersistence(doc, {
    docId: 'd1',
    workspaceId: 'w1',
    store: Promise.resolve(store),
    remoteOrigin: 'server',
    onChange: () => {},
    onStored: () => tabs.announce(),
    sending: connected,
    pending,
  });
  const tabs: TabSync = new TabSync({
    userId: 'u1',
    docId: 'd1',
    doc,
    store: Promise.resolve(store),
    startedAt: Date.now(),
    connected,
    mayTake: () => true,
    pending,
    onTaken: (u) => owed.push(u),
    onAck: () => {},
    onRefused: () => {},
  });
  await persistence.restore();
  tabs.start();
  const close = () => {
    persistence.destroy();
    tabs.stop();
  };
  cleanups.push(close);
  return { doc, persistence, tabs, close };
}
type Page = Awaited<ReturnType<typeof page>>;
const same = (pages: Page[]) =>
  vi.waitFor(
    () => {
      const [first, ...rest] = pages.map((p) => Y.encodeStateAsUpdate(p.doc));
      const full = Y.mergeUpdates([first!, ...rest]);
      for (const p of pages) expect(Y.snapshotContainsUpdate(Y.snapshot(p.doc), full)).toBe(true);
      expect(new Set(pages.map((p) => p.doc.getText('t').toString())).size).toBe(1);
    },
    { timeout: 8_000 },
  );
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('random histories', () => {
  it.each([
    [1, 2],
    [2, 2],
    [3, 3],
    [4, 3],
    [5, 3],
    [6, 4],
  ])(
    'seed %i, %i tabs: inserts, deletes, compactions, tabs closing and opening; all converge, nothing is lost',
    async (seed, count) => {
      const rnd = random(seed);
      const pick = <T>(of: readonly T[]) => of[Math.floor(rnd() * of.length)]!;
      let pages = await Promise.all(
        Array.from({ length: count }, async () => page(await connection())),
      );
      const deleted = new Set<string>();
      const typed: string[] = [];
      for (let i = 0; i < 80; i++) {
        const p = pick(pages);
        const t = p.doc.getText('t');
        const what = rnd();
        if (what < 0.65 || t.length === 0) {
          const word = `<${seed}.${i}>`;
          // Between words, so that each can be found again whole.
          const ends = [0, ...[...t.toString().matchAll(/>/g)].map((m) => m.index + 1)];
          t.insert(pick(ends), word);
          typed.push(word);
        } else if (what < 0.8) {
          const word = pick([...t.toString().matchAll(/<[^>]*>/g)]);
          t.delete(word.index, word[0].length);
          deleted.add(word[0]);
        } else if (what < 0.9) await pick(stores.filter((s) => !s.closed)).compact('d1');
        else if (pages.length > 1 && what < 0.95) {
          await p.persistence.finalFlush();
          p.close();
          pages = pages.filter((x) => x !== p);
        } else if (pages.length < 5) pages.push(await page(await connection()));
        if (rnd() < 0.3) await new Promise((r) => setTimeout(r, rnd() * 10));
      }
      await same(pages);
      const text = pages[0]!.doc.getText('t').toString();
      for (const w of typed) expect(text.split(w).length - 1, w).toBe(deleted.has(w) ? 0 : 1);
      for (const p of pages) await p.persistence.finalFlush();
      expect((await union(await connection())).getText('t').toString()).toBe(text);
    },
  );
});

describe('writing at the same time', () => {
  it('four tabs append 250 edits each while they compact: every one is stored', async () => {
    const tabs = await Promise.all(Array.from({ length: 4 }, connection));
    const words = tabs.map((_, t) => Array.from({ length: 250 }, (_, i) => `[${t}.${i}]`));
    await Promise.all(
      tabs.map(async (store, t) => {
        for (const [i, w] of words[t]!.entries()) {
          await store.appendUpdate('d1', 'w1', textUpdate(w), true);
          if (i % 60 === 59) await store.compact('d1');
        }
      }),
    );
    const text = (await union(tabs[0]!)).getText('t').toString();
    for (const w of words.flat()) expect(text).toContain(w);
    const { record, updates } = (await tabs[1]!.loadDoc('d1'))!;
    expect(record).toMatchObject({ rows: updates.length, unsynced: true });
  }, 40_000);

  it('a write interrupted half way leaves nothing of itself, and the others’ whole', async () => {
    const [a, b] = [await connection(), await connection()];
    await a.appendUpdate('d1', 'w1', textUpdate('first'), true);
    const put = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(() => {
      throw new DOMException('gone', 'AbortError');
    });
    await expect(a.appendUpdate('d1', 'w1', textUpdate('half'), true)).rejects.toThrow();
    put.mockRestore();
    await b.appendUpdate('d1', 'w1', textUpdate('second'), true);
    const text = (await union(b)).getText('t').toString();
    expect(text).toContain('first');
    expect(text).toContain('second');
    expect(text).not.toContain('half');
    expect((await b.loadDoc('d1'))!.record.rows).toBe(2);
  });

  it('compacting keeps that an edit is being sent by its own tab', async () => {
    const s = await connection();
    await s.appendUpdate('d1', 'w1', textUpdate('a'), true, null, { sending: true });
    await s.appendUpdate('d1', 'w1', textUpdate('b'), true);
    await s.compact('d1');
    expect((await s.readPage('d1', new Set())).rows).toMatchObject([
      { local: true, sending: true },
    ]);
  });
});

describe('refused edits among the stored ones', () => {
  it('are not taken over, even if a row of them is still there', async () => {
    const [a, b] = [await connection(), await connection()];
    const reader = await page(b);
    const refused = textUpdate('refused');
    await a.refuse('d1', { reason: 'read-only', workspaceId: 'w1', pending: refused });
    // As a tab running the version before M5 could leave it.
    await a.appendUpdate('d1', 'w1', refused, true);
    await a.appendUpdate('d1', 'w1', textUpdate('fine'), true);
    reader.tabs.look();
    await vi.waitFor(() => expect(reader.doc.getText('t').toString()).toBe('fine'));
  });

  it('an edit whose ground is missing waits for it', async () => {
    const [a, b] = [await connection(), await connection()];
    const reader = await page(b);
    const d = new Y.Doc();
    const parts: Uint8Array[] = [];
    d.on('update', (u: Uint8Array) => parts.push(u));
    d.getText('t').insert(0, 'one');
    d.getText('t').insert(3, ' two');
    await a.appendUpdate('d1', 'w1', parts[1]!, true);
    reader.tabs.look();
    await new Promise((r) => setTimeout(r, 100));
    expect(reader.doc.store.pendingStructs).toBeNull();
    await a.appendUpdate('d1', 'w1', parts[0]!, true);
    reader.tabs.look();
    await new Promise((r) => setTimeout(r, 50));
    reader.tabs.look();
    await vi.waitFor(() => expect(reader.doc.getText('t').toString()).toBe('one two'));
  });
});

describe('copies that are gone', () => {
  it.each([
    ['refused', (s: LocalUserStore) => s.refuse('d1', { reason: 'not-found', workspaceId: 'w1' })],
    ['set aside', (s: LocalUserStore) => s.setAside('d1')],
    ['deleted', (s: LocalUserStore) => s.deleteDoc('d1', { discardUnsynced: true })],
  ])('%s: a tab that had it can’t add to it any more', async (_, end) => {
    const [a, b] = [await connection(), await connection()];
    const first = await a.appendUpdate('d1', 'w1', textUpdate('page'), false);
    expect(first).toEqual({ outcome: 'stored', epoch: 0 });
    await end(b);
    const late = await a.appendUpdate('d1', 'w1', textUpdate('late'), false, null, { epoch: 0 });
    expect(late).toEqual({ outcome: 'stale', epoch: 1 });
    expect(await a.loadDoc('d1')).toBeNull();
  });

  it('refused edits can’t be stored again as part of a page', async () => {
    const s = await connection();
    const refused = textUpdate('refused');
    await s.refuse('d1', { reason: 'read-only', workspaceId: 'w1', pending: refused });
    expect(await s.appendUpdate('d1', 'w1', refused, true, null, { partial: true })).toEqual({
      outcome: 'refused',
      reason: 'read-only',
    });
    const held = new HeldEdits();
    held.hold('u1', 'w1', 'd1', Y.mergeUpdates([refused, textUpdate('with it')]));
    await held.storeInto(s);
    expect(held.any()).toBe(false);
    expect(await s.loadDoc('d1')).toBeNull();
    expect(await s.listSetAside()).toHaveLength(2); // nothing of it is lost
  });

  it('a tab loading the page again makes the copy whole', async () => {
    const s = await connection();
    await s.appendUpdate('d1', 'w1', textUpdate('mine'), true, null, { partial: true });
    await s.appendUpdate('d1', 'w1', textUpdate('the page'), false);
    const all = new Y.Doc();
    for (const u of (await s.loadDoc('d1'))!.updates) Y.applyUpdate(all, u);
    await s.recordAck('d1', ackOf(all));
    expect((await s.loadDoc('d1'))!.record).toMatchObject({ unsynced: false, rows: 2 });
  });

  it('an older acknowledgement doesn’t replace a newer one', async () => {
    const [a, b] = [await connection(), await connection()];
    const server = new Y.Doc();
    const old = ackOf(server);
    const edit = textUpdate('saved');
    await a.appendUpdate('d1', 'w1', edit, true);
    Y.applyUpdate(server, edit);
    const now = ackOf(server);
    await a.recordAck('d1', now);
    expect(await b.recordAck('d1', old)).toEqual({ unsynced: false });
    expect((await b.loadDoc('d1'))!.record.ack).toBe(now);
  });
});

describe('cleanup while the page is open', () => {
  const gone = () => Promise.reject(new ApiError(404, 'DOCUMENT_NOT_FOUND', 'gone'));
  const check = (store: LocalUserStore) =>
    revalidateLocalCopies({ store, fetchPage: gone, isOpen: () => false, isCurrent: () => true });

  it('the copy of a page open in another tab stays until that tab is closed, or crashes', async () => {
    const [a, b] = [await connection(), await connection()];
    const open = await page(a);
    open.doc.getText('t').insert(0, 'in use');
    await open.persistence.finalFlush();
    expect(await check(b)).toMatchObject({ complete: false, lostPages: [], setAside: false });
    expect(await b.loadDoc('d1')).not.toBeNull();
    open.close();
    await vi.waitFor(async () =>
      expect(await check(b)).toMatchObject({
        complete: true,
        lostPages: [{ workspaceId: 'w1', docId: 'd1' }],
      }),
    );
    expect(await b.loadDoc('d1')).toBeNull();
    expect(await b.listSetAside()).toHaveLength(1); // unsaved: kept for its owner
  });

  it('without Web Locks cleanup still runs', async () => {
    Reflect.deleteProperty(navigator, 'locks');
    await page(await connection());
    expect(await unlessOpen('u1', 'd1', () => Promise.resolve('ran'))).toBe('ran');
  });
});

describe('signing out with several tabs', () => {
  const deps = (held?: HeldEdits) => ({
    factory: () => factory as unknown as IDBFactory,
    now: () => Date.now(),
    sessionPresent: () => true,
    deleteWaitMs: 50,
    ...(held ? { held } : {}),
  });

  it('an edit written after the store was given up is refused, not lost with it', async () => {
    const [a, b] = [await connection(), await connection()];
    expect(await a.markDeleting({ discardUnsynced: false })).toBe('marked');
    await expect(b.appendUpdate('d1', 'w1', textUpdate('late'), true)).rejects.toMatchObject({
      kind: 'closed',
    });
  });

  it('an edit written just before keeps the store', async () => {
    const [a, b] = [await connection(), await connection()];
    await b.appendUpdate('d1', 'w1', textUpdate('in time'), true);
    expect(await a.markDeleting({ discardUnsynced: false })).toBe('unsynced');
  });

  it('signing out in one tab closes the store in all; a stale tab can’t open or recreate it', async () => {
    const tabs = [new LocalData(deps()), new LocalData(deps())];
    for (const t of tabs) t.setSignedIn('u1');
    const [a, b] = await Promise.all(tabs.map((t) => t.storeFor('u1', { create: true })));
    expect(await tabs[0]!.signOut('u1', { discardUnsynced: false })).toBe('deleted');
    expect([a!.closed, b!.closed]).toEqual([true, true]);
    await expect(b!.appendUpdate('d1', 'w1', textUpdate('late'), true)).rejects.toMatchObject({
      kind: 'closed',
    });
    tabs[1]!.setSignedIn('u2');
    await expect(tabs[1]!.storeFor('u1', { create: true })).rejects.toMatchObject({
      kind: 'closed',
    });
    expect((await factory.databases()).map((d) => d.name)).not.toContain('syncspace-local:u1');
  });

  it('signing out in one tab keeps the store when another tab has unsaved edits in it', async () => {
    const tabs = [new LocalData(deps()), new LocalData(deps())];
    for (const t of tabs) t.setSignedIn('u1');
    const b = (await tabs[1]!.storeFor('u1', { create: true }))!;
    await b.appendUpdate('d1', 'w1', textUpdate('unsaved'), true);
    expect(await tabs[0]!.signOut('u1', { discardUnsynced: false })).toBe('kept-unsynced');
    expect((await union(b)).getText('t').toString()).toBe('unsaved');
  });
});

describe('what an edit builds on', () => {
  it('is checked before it is applied: inserts, positions and deletions', () => {
    const d = new Y.Doc();
    const parts: Uint8Array[] = [];
    d.on('update', (u: Uint8Array) => parts.push(u));
    d.getText('t').insert(0, 'abc');
    const other = new Y.Doc();
    Y.applyUpdate(other, parts[0]!);
    let onTop!: Uint8Array;
    other.on('update', (u: Uint8Array) => (onTop = u));
    other.getText('t').insert(1, 'x'); // by another client, inside the first
    d.getText('t').insert(3, 'def');
    d.getText('t').delete(0, 1);
    const empty = new Y.Doc();
    expect(standsOn(empty, parts[0]!)).toBe(true);
    expect(standsOn(empty, parts[1]!)).toBe(false); // a gap
    expect(standsOn(empty, parts[2]!)).toBe(false); // deletes what isn't there
    expect(standsOn(empty, onTop)).toBe(false); // placed in what isn't there
    expect(standsOn(empty, Y.mergeUpdates([parts[0]!, onTop]))).toBe(true);
    Y.applyUpdate(empty, parts[0]!);
    for (const u of [parts[1]!, parts[2]!, onTop]) expect(standsOn(empty, u)).toBe(true);
  });

  it('acknowledgements compare by content, deletions included', () => {
    const d = new Y.Doc();
    d.getText('t').insert(0, 'abc');
    const one = Y.snapshot(d);
    d.getText('t').delete(0, 1);
    const two = Y.snapshot(d);
    expect(snapshotCovers(two, one)).toBe(true);
    expect(snapshotCovers(one, two)).toBe(false);
    expect(snapshotCovers(two, two)).toBe(true);
  });
});
