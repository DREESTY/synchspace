import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { listDatabases, openDatabase } from './idb';
import { LocalData, RETAIN_UNOPENED_MS, type LocalDataDeps } from './local-data';
import { LocalUserStore, userDbName } from './user-store';

let factory: IDBFactory;
let clock: number;
let session: boolean;
let errors: string[];

beforeEach(() => {
  factory = new IDBFactory();
  clock = 1_700_000_000_000;
  session = true;
  errors = [];
});

/** As the auth layer does when `userId` signs in in tab `t`. */
function signedIn(t: LocalData, userId: string): LocalData {
  t.setSignedIn(userId);
  return t;
}

/** One tab's LocalData; several share `factory` like tabs share the browser's IndexedDB. */
function tab(extra: Partial<LocalDataDeps> = {}) {
  return new LocalData({
    factory: () => factory,
    now: () => clock,
    sessionPresent: () => session,
    deleteWaitMs: 200,
    onError: (e, op) => errors.push(`${op}:${e.kind}`),
    ...extra,
  });
}

const update = (text: string) => {
  const d = new Y.Doc();
  d.getText('t').insert(0, text);
  return Y.encodeStateAsUpdate(d);
};

async function stored(userId: string) {
  return (await listDatabases(factory))?.includes(userDbName(userId)) ?? false;
}

async function seed(userId: string, opts: { unsynced: boolean; openedAt?: number }) {
  const before = clock;
  if (opts.openedAt !== undefined) clock = opts.openedAt;
  const s = await LocalUserStore.open({ factory, userId, create: () => true, now: () => clock });
  await s!.appendUpdate('d1', 'w1', update(`${userId} content`), opts.unsynced);
  s!.close();
  clock = before;
}

describe('identity and creation', () => {
  it('opens no store but the signed-in user’s (plan §4 M1)', async () => {
    await seed('user-a', { unsynced: true });
    const t = tab();
    await expect(t.storeFor('user-a', { create: true })).rejects.toMatchObject({ kind: 'closed' });
    t.setSignedIn('user-b');
    await expect(t.storeFor('user-a', { create: false })).rejects.toMatchObject({
      kind: 'closed',
    });
    await expect(t.storeFor('user-c', { create: true })).rejects.toMatchObject({ kind: 'closed' });
    expect(await stored('user-c')).toBe(false);
    expect(errors).toContain('open:closed');
    expect((await t.storeFor('user-b', { create: true }))?.userId).toBe('user-b');
  });

  it('another user signing in closes the open store at once, and an open in flight', async () => {
    const t = signedIn(tab(), 'user-a');
    const a = (await t.storeFor('user-a', { create: true }))!;
    t.setSignedIn('user-b');
    expect(a.closed).toBe(true);
    const late = signedIn(tab(), 'user-c');
    const pending = late.storeFor('user-c', { create: true });
    late.setSignedIn(null);
    expect(await pending).toBeNull();
    expect(await stored('user-c')).toBe(false); // the creation check saw no one signed in
  });

  it('creates the signed-in user’s store only while the session cookie exists', async () => {
    session = false;
    expect(await signedIn(tab(), 'user-a').storeFor('user-a', { create: true })).toBeNull();
    expect(await stored('user-a')).toBe(false);
    session = true;
    const s = await signedIn(tab(), 'user-a').storeFor('user-a', { create: true });
    expect(s?.userId).toBe('user-a');
  });

  it('without create, a missing store stays missing', async () => {
    expect(await signedIn(tab(), 'user-a').storeFor('user-a', { create: false })).toBeNull();
    expect(await stored('user-a')).toBe(false);
  });

  it('one store per tab, the same one for repeated calls', async () => {
    const t = tab();
    const [a, b] = await Promise.all([
      signedIn(t, 'user-a').storeFor('user-a', { create: true }),
      signedIn(t, 'user-a').storeFor('user-a', { create: true }),
    ]);
    expect(a).toBe(b);
    expect(t.currentUserId).toBe('user-a');
  });

  it('switching user closes the previous user’s store before opening the next', async () => {
    const t = tab();
    const a = (await signedIn(t, 'user-a').storeFor('user-a', { create: true }))!;
    await a.appendUpdate('d1', 'w1', update('a secret'), true);
    const b = (await signedIn(t, 'user-b').storeFor('user-b', { create: true }))!;
    expect(a.closed).toBe(true);
    await expect(a.loadDoc('d1')).rejects.toMatchObject({ kind: 'closed' });
    expect(b.userId).toBe('user-b');
    expect(await b.listDocs()).toEqual([]); // nothing of user A is visible to user B
    expect(await b.loadDoc('d1')).toBeNull();
  });

  it('an open still in flight when the user changes is closed and never handed out', async () => {
    const t = tab();
    const pending = signedIn(t, 'user-a').storeFor('user-a', { create: true });
    t.close(); // e.g. sign-out or the session ending while the store is opening
    expect(await pending).toBeNull();
    // The creation check runs inside the creating step, after the close: nothing was created.
    expect(await stored('user-a')).toBe(false);
  });

  it('a closed store is reopened on the next call (another tab upgraded or deleted it)', async () => {
    const t = tab();
    const first = (await signedIn(t, 'user-a').storeFor('user-a', { create: true }))!;
    first.close();
    const second = await signedIn(t, 'user-a').storeFor('user-a', { create: true });
    expect(second).not.toBe(first);
    expect(second?.closed).toBe(false);
  });

  it('IndexedDB unavailable: nothing is stored, nothing fails', async () => {
    const t = tab({ factory: () => null });
    expect(t.available).toBe(false);
    expect(await signedIn(t, 'user-a').storeFor('user-a', { create: true })).toBeNull();
    expect(await t.signOut('user-a', { discardUnsynced: true })).toBe('none');
    expect(await t.unsyncedPages('user-a')).toBe(0);
    expect(await t.sweep('user-a')).toEqual([]);
  });

  it('a store under the user’s name owned by someone else is refused and reported, never deleted', async () => {
    await seed('user-a', { unsynced: true });
    const forged = await openDatabase(factory, userDbName('user-b'), 1, {
      upgrade: (db, _o, tx) => {
        db.createObjectStore('meta', { keyPath: 'key' });
        db.createObjectStore('docs', { keyPath: 'docId' });
        db.createObjectStore('updates', { autoIncrement: true }).createIndex('doc', 'docId');
        tx.objectStore('meta').put({ key: 'owner', userId: 'user-a', createdAt: 0 });
      },
    });
    forged.close();
    await expect(
      signedIn(tab(), 'user-b').storeFor('user-b', { create: true }),
    ).rejects.toMatchObject({
      kind: 'corrupt',
    });
    expect(errors).toContain('open:corrupt');
    expect(await stored('user-b')).toBe(true);
  });
});

describe('sign-out', () => {
  it('deletes the store; idempotent', async () => {
    await seed('user-a', { unsynced: false });
    const t = tab();
    expect(await t.signOut('user-a', { discardUnsynced: false })).toBe('deleted');
    expect(await stored('user-a')).toBe(false);
    expect(await t.signOut('user-a', { discardUnsynced: false })).toBe('none');
  });

  it('keeps unsynced changes unless the user confirmed discarding them', async () => {
    await seed('user-a', { unsynced: true });
    const t = tab();
    expect(await t.unsyncedPages('user-a')).toBe(1);
    expect(await t.signOut('user-a', { discardUnsynced: false })).toBe('kept-unsynced');
    expect(await stored('user-a')).toBe(true);
    expect(t.currentUserId).toBeNull(); // kept, but closed
    expect(await t.signOut('user-a', { discardUnsynced: true })).toBe('deleted');
    expect(await stored('user-a')).toBe(false);
  });

  it('closes the store in this tab at once and in other tabs before deleting it', async () => {
    const tab1 = tab();
    const tab2 = tab();
    const s1 = (await signedIn(tab1, 'user-a').storeFor('user-a', { create: true }))!;
    const s2 = (await signedIn(tab2, 'user-a').storeFor('user-a', { create: true }))!;
    await s2.appendUpdate('d1', 'w1', update('x'), false);
    const outcome = tab1.signOut('user-a', { discardUnsynced: false });
    expect(s1.closed).toBe(true);
    expect(await outcome).toBe('deleted');
    expect(s2.closed).toBe(true); // via versionchange
    // A write still queued in tab 2 fails and brings nothing back.
    await expect(s2.appendUpdate('d1', 'w1', update('late'), true)).rejects.toMatchObject({
      kind: 'closed',
    });
    expect(await stored('user-a')).toBe(false);
  });

  it('after a sign-out anywhere, no tab can recreate the store (the session cookie is gone)', async () => {
    const tab1 = tab();
    const tab2 = tab();
    await signedIn(tab2, 'user-a').storeFor('user-a', { create: true });
    await tab1.signOut('user-a', { discardUnsynced: true });
    session = false; // the server cleared ss_csrf
    expect(await signedIn(tab2, 'user-a').storeFor('user-a', { create: true })).toBeNull();
    expect(await stored('user-a')).toBe(false);
  });

  it('a deletion blocked by a connection that does not let go is marked and finished by the next open', async () => {
    await seed('user-a', { unsynced: false });
    // Foreign code holding the database open and ignoring versionchange.
    const stubborn = await openDatabase(factory, userDbName('user-a'), 1, { upgrade: () => {} });
    stubborn.onversionchange = null;
    const t = tab();
    expect(await t.signOut('user-a', { discardUnsynced: false })).toBe('deleting');
    stubborn.close(); // the queued deletion now completes
    await vi.waitFor(async () => expect(await stored('user-a')).toBe(false));
  });

  it('a store left marked as deleting is never reused: the next open deletes it and starts empty', async () => {
    const s = (await LocalUserStore.open({ factory, userId: 'user-a', create: () => true }))!;
    await s.appendUpdate('d1', 'w1', update('should be gone'), false);
    await s.markDeleting();
    s.close();
    const fresh = (await signedIn(tab(), 'user-a').storeFor('user-a', { create: true }))!;
    expect(await fresh.listDocs()).toEqual([]);
    expect((await fresh.readState()).deleting).toBe(false);
  });

  it('an unreadable store is kept and reported, not deleted', async () => {
    const forged = await openDatabase(factory, userDbName('user-a'), 1, {
      upgrade: (db) => db.createObjectStore('meta', { keyPath: 'key' }),
    });
    forged.close();
    const t = tab();
    expect(await t.unsyncedPages('user-a')).toBeNull();
    expect(await t.signOut('user-a', { discardUnsynced: true })).toBe('failed');
    expect(await stored('user-a')).toBe(true);
    expect(errors).toEqual(['count:corrupt', 'sign-out:corrupt']);
  });
});

describe('retention sweep (decision 6.5)', () => {
  const DAY = 86_400_000;

  it('deletes other users’ stores unopened for 30 days, never ones with unsynced changes', async () => {
    await seed('recent', { unsynced: false, openedAt: clock - 29 * DAY });
    await seed('old-synced', { unsynced: false, openedAt: clock - RETAIN_UNOPENED_MS - 1 });
    await seed('old-unsynced', { unsynced: true, openedAt: clock - 89 * DAY });
    await seed('ancient-unsynced', { unsynced: true, openedAt: clock - 3650 * DAY });
    await seed('me', { unsynced: false, openedAt: clock - 365 * DAY });
    const deleted = await tab().sweep('me');
    expect(deleted).toEqual(['old-synced']);
    expect(await stored('ancient-unsynced')).toBe(true); // only its owner may give it up
    expect(await stored('recent')).toBe(true);
    expect(await stored('old-unsynced')).toBe(true);
    expect(await stored('me')).toBe(true); // the signed-in user's own store is never swept
  });

  it('finishes unfinished sign-out deletions of other users', async () => {
    await seed('gone', { unsynced: true });
    const s = (await LocalUserStore.open({ factory, userId: 'gone', create: () => false }))!;
    await s.markDeleting();
    s.close();
    expect(await tab().sweep('me')).toEqual(['gone']);
  });

  it('ignores databases that are not local stores; idempotent', async () => {
    const other = await openDatabase(factory, 'some-other-db', 1, { upgrade: () => {} });
    other.close();
    await seed('old', { unsynced: false, openedAt: clock - 40 * DAY });
    const t = tab();
    expect(await t.sweep(null)).toEqual(['old']);
    expect(await t.sweep(null)).toEqual([]);
    expect(await listDatabases(factory)).toEqual(['some-other-db']);
  });
});
