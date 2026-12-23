import { IDBFactory, IDBObjectStore as FakeObjectStore } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { deleteDatabase, listDatabases, LocalStoreError, openDatabase } from './idb';
import {
  LocalUserStore,
  USER_DB_MIGRATIONS,
  userDbName,
  type Migration,
  type OpenUserStoreOptions,
} from './user-store';

let factory: IDBFactory;
let clock: number;
beforeEach(() => {
  factory = new IDBFactory();
  clock = 1_000_000;
});

const open = (userId = 'user-a', extra: Partial<OpenUserStoreOptions> = {}) =>
  LocalUserStore.open({ factory, userId, create: () => true, now: () => clock, ...extra });

async function mustOpen(userId = 'user-a', extra: Partial<OpenUserStoreOptions> = {}) {
  const s = await open(userId, extra);
  if (!s) throw new Error('not opened');
  return s;
}

function docWithUpdates() {
  const doc = new Y.Doc();
  const updates: Uint8Array[] = [];
  doc.on('update', (u: Uint8Array) => updates.push(u));
  return { doc, updates, type: (t: string) => doc.getText('t').insert(doc.getText('t').length, t) };
}

const ackOf = (doc: Y.Doc) => btoa(String.fromCharCode(...Y.encodeSnapshot(Y.snapshot(doc))));

function restore(updates: Uint8Array[]) {
  const d = new Y.Doc();
  for (const u of updates) Y.applyUpdate(d, u);
  return d.getText('t').toString();
}

describe('creation and ownership', () => {
  it('is not created when creation is refused (or the check throws): no database is left', async () => {
    expect(await open('user-a', { create: () => false })).toBeNull();
    expect(
      await open('user-a', {
        create: () => {
          throw new Error('no cookie api');
        },
      }),
    ).toBeNull();
    expect(await listDatabases(factory)).toEqual([]);
  });

  it('opens an existing store without asking to create it', async () => {
    (await mustOpen()).close();
    const create = vi.fn(() => false);
    const again = await open('user-a', { create });
    expect(again).not.toBeNull();
    expect(create).not.toHaveBeenCalled();
  });

  it('one database per user; each records its owner', async () => {
    (await mustOpen('user-a')).close();
    (await mustOpen('user-b')).close();
    expect((await listDatabases(factory))?.sort()).toEqual([
      userDbName('user-a'),
      userDbName('user-b'),
    ]);
  });

  it('refuses a database whose owner record names someone else (or none)', async () => {
    // A database under B's name that A's code created: the owner check catches it.
    (await mustOpen('user-a')).close();
    const raw = await openDatabase(factory, userDbName('user-b'), 1, {
      upgrade: (db, _old, tx) => {
        USER_DB_MIGRATIONS[0]!(db, tx);
        tx.objectStore('meta').put({ key: 'owner', userId: 'user-a', createdAt: 0 });
      },
    });
    raw.close();
    await expect(open('user-b')).rejects.toMatchObject({ kind: 'corrupt' });
    const noOwner = await openDatabase(factory, userDbName('user-c'), 1, {
      upgrade: (db, _old, tx) => USER_DB_MIGRATIONS[0]!(db, tx),
    });
    noOwner.close();
    await expect(open('user-c')).rejects.toMatchObject({ kind: 'corrupt' });
  });
});

describe('updates and acknowledgements', () => {
  it('stores updates and restores the same document; local changes are unsynced', async () => {
    const s = await mustOpen();
    const { doc, updates, type } = docWithUpdates();
    type('hello ');
    type('world');
    for (const u of updates) await s.appendUpdate('d1', 'w1', u, true);
    const loaded = await s.loadDoc('d1');
    expect(loaded?.record).toMatchObject({
      docId: 'd1',
      workspaceId: 'w1',
      unsynced: true,
      rows: 2,
    });
    expect(restore(loaded!.updates)).toBe(doc.getText('t').toString());
    expect(loaded!.updates[0]).toBeInstanceOf(Uint8Array); // this realm's (M0 finding)
    expect(await s.loadDoc('other')).toBeNull();
  });

  it("the server's content stored locally is not unsynced", async () => {
    const s = await mustOpen();
    const { updates, type } = docWithUpdates();
    type('from server');
    await s.appendUpdate('d1', 'w1', updates[0]!, false);
    expect((await s.loadDoc('d1'))?.record.unsynced).toBe(false);
  });

  it('an acknowledgement clears unsynced only when it contains every local change', async () => {
    const s = await mustOpen();
    const { doc, updates, type } = docWithUpdates();
    type('one ');
    await s.appendUpdate('d1', 'w1', updates[0]!, true);
    const ackOne = ackOf(doc);
    type('two');
    await s.appendUpdate('d1', 'w1', updates[1]!, true);
    expect(await s.recordAck('d1', ackOne)).toEqual({ unsynced: true });
    expect(await s.recordAck('d1', ackOf(doc))).toEqual({ unsynced: false });
    const rec = (await s.loadDoc('d1'))!.record;
    expect(rec).toMatchObject({ unsynced: false, ack: ackOf(doc), ackAt: clock });
    // A later local change is unsynced again; an older acknowledgement never clears it.
    type(' three');
    await s.appendUpdate('d1', 'w1', updates[2]!, true);
    expect((await s.loadDoc('d1'))!.record.unsynced).toBe(true);
    expect(await s.recordAck('d1', ackOne)).toEqual({ unsynced: true });
  });

  it('a deletion counts too: acknowledged only once the snapshot holds it', async () => {
    const s = await mustOpen();
    const { doc, updates, type } = docWithUpdates();
    type('abcdef');
    const ackBefore = ackOf(doc);
    doc.getText('t').delete(0, 3);
    for (const u of updates) await s.appendUpdate('d1', 'w1', u, true);
    expect(await s.recordAck('d1', ackBefore)).toEqual({ unsynced: true });
    expect(await s.recordAck('d1', ackOf(doc))).toEqual({ unsynced: false });
  });

  it('a malformed acknowledgement changes nothing', async () => {
    const s = await mustOpen();
    const { updates, type } = docWithUpdates();
    type('x');
    await s.appendUpdate('d1', 'w1', updates[0]!, true);
    expect(await s.recordAck('d1', '%%%not-base64')).toBeNull();
    expect(await s.recordAck('d1', btoa('garbage'))).toBeNull();
    expect((await s.loadDoc('d1'))!.record).toMatchObject({ unsynced: true, ack: null });
  });

  it('an update appended while an acknowledgement is recorded is never lost from unsynced', async () => {
    const s = await mustOpen();
    const { doc, updates, type } = docWithUpdates();
    type('a');
    await s.appendUpdate('d1', 'w1', updates[0]!, true);
    const ack = ackOf(doc);
    type('b');
    // Issued together: whichever order the transactions run in, `b` stays unsynced.
    const [, r] = await Promise.all([
      s.appendUpdate('d1', 'w1', updates[1]!, true),
      s.recordAck('d1', ack),
    ]);
    expect(r?.unsynced).toBe(true);
    expect((await s.loadDoc('d1'))!.record.unsynced).toBe(true);
  });
});

describe('storage failures', () => {
  it('a failed write (quota) is reported and leaves the update and the page record unchanged', async () => {
    const s = await mustOpen();
    const { updates, type } = docWithUpdates();
    type('kept');
    await s.appendUpdate('d1', 'w1', updates[0]!, true);
    type(' lost');
    const add = vi.spyOn(FakeObjectStore.prototype, 'add').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    await expect(s.appendUpdate('d1', 'w1', updates[1]!, true)).rejects.toMatchObject({
      kind: 'quota',
    });
    add.mockRestore();
    const loaded = (await s.loadDoc('d1'))!;
    expect(loaded.record.rows).toBe(1);
    expect(restore(loaded.updates)).toBe('kept');
  });

  it('a row that is not an update is skipped and counted, never thrown', async () => {
    const s = await mustOpen();
    const { updates, type } = docWithUpdates();
    type('good');
    await s.appendUpdate('d1', 'w1', updates[0]!, true);
    const db = await openDatabase(factory, userDbName('user-a'), 1, { upgrade: () => {} });
    await new Promise<void>((resolve) => {
      const tx = db.transaction('updates', 'readwrite');
      tx.objectStore('updates').add({ docId: 'd1', update: 'not bytes', local: true, at: 0 });
      tx.oncomplete = () => resolve();
    });
    db.close();
    const loaded = (await s.loadDoc('d1'))!;
    expect(loaded.corruptRows).toBe(1);
    expect(restore(loaded.updates)).toBe('good');
    // Compaction leaves such a page alone instead of merging around the bad row.
    expect(await s.compact('d1')).toBe(0);
    // And the unreadable local row keeps the page unsynced: it can't be shown to be saved.
    expect((await s.recordAck('d1', ackOf(new Y.Doc())))?.unsynced).toBe(true);
  });

  it('a closed store refuses every operation as closed', async () => {
    const s = await mustOpen();
    s.close();
    expect(s.closed).toBe(true);
    await expect(s.appendUpdate('d', 'w', new Uint8Array([0, 0]), true)).rejects.toMatchObject({
      kind: 'closed',
    });
    await expect(s.loadDoc('d')).rejects.toBeInstanceOf(LocalStoreError);
    await expect(s.listDocs()).rejects.toMatchObject({ kind: 'closed' });
  });

  it('deletion from another tab closes this connection; its late write fails and recreates nothing', async () => {
    const onClosed = vi.fn();
    const s = await mustOpen('user-a', { onClosed });
    await deleteDatabase(factory, userDbName('user-a'));
    expect(onClosed).toHaveBeenCalled();
    expect(s.closed).toBe(true);
    await expect(s.appendUpdate('d', 'w', new Uint8Array([0, 0]), true)).rejects.toMatchObject({
      kind: 'closed',
    });
    expect(await listDatabases(factory)).toEqual([]);
  });
});

describe('compaction and two tabs', () => {
  it('merges a page into one row, keeping the content and whether it is unsynced', async () => {
    const s = await mustOpen();
    const { doc, updates, type } = docWithUpdates();
    for (let i = 0; i < 20; i++) type(`w${i} `);
    const ack = ackOf(doc);
    type('pending');
    for (const u of updates) await s.appendUpdate('d1', 'w1', u, true);
    expect(await s.compact('d1')).toBe(21);
    const loaded = (await s.loadDoc('d1'))!;
    expect(loaded.updates).toHaveLength(1);
    expect(loaded.record.rows).toBe(1);
    expect(restore(loaded.updates)).toBe(doc.getText('t').toString());
    expect(await s.recordAck('d1', ack)).toEqual({ unsynced: true });
    expect(await s.recordAck('d1', ackOf(doc))).toEqual({ unsynced: false });
    expect(await s.compact('d1')).toBe(0); // nothing left to merge
  });

  it('two tabs appending while both compact lose nothing', async () => {
    const tabA = await mustOpen();
    const tabB = await mustOpen();
    const a = docWithUpdates();
    const b = docWithUpdates();
    const ops: Promise<unknown>[] = [];
    for (let i = 0; i < 40; i++) {
      a.type(`a${i} `);
      b.type(`b${i} `);
      ops.push(tabA.appendUpdate('d1', 'w1', a.updates.at(-1)!, true));
      ops.push(tabB.appendUpdate('d1', 'w1', b.updates.at(-1)!, true));
      if (i % 9 === 4) ops.push(tabA.compact('d1'), tabB.compact('d1'));
    }
    await Promise.all(ops);
    const merged = new Y.Doc();
    Y.applyUpdate(merged, Y.encodeStateAsUpdate(a.doc));
    Y.applyUpdate(merged, Y.encodeStateAsUpdate(b.doc));
    expect(restore((await tabB.loadDoc('d1'))!.updates)).toBe(merged.getText('t').toString());
  });
});

describe('deleting a page', () => {
  it('keeps a page with unsynced changes unless told to discard them; idempotent', async () => {
    const s = await mustOpen();
    const { updates, type } = docWithUpdates();
    type('x');
    await s.appendUpdate('d1', 'w1', updates[0]!, true);
    expect(await s.deleteDoc('d1', { discardUnsynced: false })).toBe('kept-unsynced');
    expect(await s.loadDoc('d1')).not.toBeNull();
    expect(await s.deleteDoc('d1', { discardUnsynced: true })).toBe('deleted');
    expect(await s.loadDoc('d1')).toBeNull();
    expect(await s.deleteDoc('d1', { discardUnsynced: false })).toBe('deleted');
    expect(await s.listDocs()).toEqual([]);
  });

  it('deletes a synced page without asking', async () => {
    const s = await mustOpen();
    const { doc, updates, type } = docWithUpdates();
    type('x');
    await s.appendUpdate('d1', 'w1', updates[0]!, true);
    await s.recordAck('d1', ackOf(doc));
    expect(await s.deleteDoc('d1', { discardUnsynced: false })).toBe('deleted');
    expect(await s.unsyncedCount()).toBe(0);
  });
});

describe('state and schema upgrades', () => {
  it('records when it was opened and whether a deletion began', async () => {
    const s = await mustOpen();
    expect(await s.readState()).toEqual({ lastOpenedAt: clock, deleting: false });
    clock += 5;
    await s.markOpened();
    expect((await s.readState()).lastOpenedAt).toBe(clock);
    await s.markDeleting();
    expect(await s.readState()).toEqual({ lastOpenedAt: clock, deleting: true });
  });

  it('upgrades an existing store step by step, keeping its data', async () => {
    const s = await mustOpen();
    const { updates, type } = docWithUpdates();
    type('kept');
    await s.appendUpdate('d1', 'w1', updates[0]!, true);
    s.close();
    const v2: Migration = (db) => db.createObjectStore('extra');
    const upgraded = await mustOpen('user-a', { migrations: [...USER_DB_MIGRATIONS, v2] });
    expect(restore((await upgraded.loadDoc('d1'))!.updates)).toBe('kept');
    upgraded.close();
    const raw = await openDatabase(factory, userDbName('user-a'), 2, { upgrade: () => {} });
    expect(raw.version).toBe(2);
    expect([...raw.objectStoreNames]).toContain('extra');
    raw.close();
  });

  it('a failing upgrade leaves the old schema and data; older code meets a newer store as version', async () => {
    const s = await mustOpen();
    const { updates, type } = docWithUpdates();
    type('kept');
    await s.appendUpdate('d1', 'w1', updates[0]!, true);
    s.close();
    const broken: Migration = () => {
      throw new Error('bug');
    };
    await expect(
      open('user-a', { migrations: [...USER_DB_MIGRATIONS, broken] }),
    ).rejects.toBeInstanceOf(LocalStoreError);
    const again = await mustOpen();
    expect(restore((await again.loadDoc('d1'))!.updates)).toBe('kept');
    again.close();
    const v2: Migration = () => {};
    (await mustOpen('user-a', { migrations: [...USER_DB_MIGRATIONS, v2] }))!.close();
    await expect(open('user-a')).rejects.toMatchObject({ kind: 'version' });
  });

  it('an open connection of the old schema lets an upgrade through and reports itself closed', async () => {
    const onClosed = vi.fn();
    const old = await mustOpen('user-a', { onClosed });
    const v2: Migration = () => {};
    const upgraded = await mustOpen('user-a', { migrations: [...USER_DB_MIGRATIONS, v2] });
    expect(onClosed).toHaveBeenCalled();
    expect(old.closed).toBe(true);
    upgraded.close();
  });
});
