import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { ApiError } from '../api/errors';
import { revalidateLocalCopies, verdictOf, type RevalidateDeps } from './revalidate';
import { LocalUserStore } from './user-store';

let store: LocalUserStore;
/** The store's own clock: it stands still unless a test moves it. */
let clock: number;
beforeEach(async () => {
  clock = 1;
  store = (await LocalUserStore.open({
    factory: new IDBFactory(),
    userId: 'u',
    create: () => true,
    now: () => clock,
  }))!;
});
const update = (text: string) => {
  const d = new Y.Doc();
  d.getText('t').insert(0, text);
  return Y.encodeStateAsUpdate(d);
};
const keep = (docId: string, unsynced = false, ws = 'w1') =>
  store.appendUpdate(docId, ws, update(docId), unsynced);
const page404 = new ApiError(404, 'DOCUMENT_NOT_FOUND', '');
const ws404 = new ApiError(404, 'WORKSPACE_NOT_FOUND', '');

const run = (
  answer: (docId: string, ws: string) => unknown,
  over: Partial<RevalidateDeps> = {},
) => {
  const fetchPage = vi.fn(async (ws: string, doc: string) => {
    const a = await answer(doc, ws);
    if (a instanceof Error) throw a;
    return a;
  });
  return revalidateLocalCopies({
    store,
    fetchPage,
    isOpen: () => false,
    isCurrent: () => true,
    ...over,
  }).then((r) => ({ ...r, asked: fetchPage.mock.calls.length }));
};
const held = async () => (await store.listDocs()).map((d) => d.docId.split('#')[0]).sort();

describe('what counts as lost access', () => {
  it.each([
    ['no answer', ApiError.network()],
    ['offline', ApiError.offline()],
    ['session changed', ApiError.sessionChanged()],
    ['session expired', new ApiError(401, 'UNAUTHENTICATED', '')],
    ['forbidden', new ApiError(403, 'DOCUMENT_FORBIDDEN', '')],
    ['rate limited', new ApiError(429, 'RATE_LIMITED', '')],
    ['server error', new ApiError(500, 'INTERNAL', '')],
    ['unavailable', new ApiError(503, 'HTTP_503', '')],
    ['a proxy’s 404', new ApiError(404, 'HTTP_404', '')],
    ['a bug', new TypeError('x')],
  ])('%s: nothing is deleted, asked again later', async (_, error) => {
    await keep('d1');
    await keep('d2', true);
    expect(verdictOf(error)).toBe('unknown');
    const r = await run(() => error);
    expect(r).toMatchObject({ complete: false, lostPages: [], lostWorkspaces: [] });
    expect(await held()).toEqual(['d1', 'd2']);
    expect(await store.listSetAside()).toEqual([]);
  });

  it('page gone: its copy goes, the others stay; unsaved edits are set aside', async () => {
    await keep('gone');
    await keep('gone-edited', true);
    await keep('fine', true);
    const r = await run((d) => (d.startsWith('gone') ? page404 : { id: d }));
    expect(r).toMatchObject({ complete: true, setAside: true });
    expect(await store.loadDoc('gone')).toBeNull();
    expect(await store.loadDoc('gone-edited')).toBeNull();
    expect(await store.loadDoc('fine')).not.toBeNull();
    expect((await store.listSetAside()).map((e) => [e.pageId, e.reason])).toEqual([
      ['gone-edited', 'not-found'],
    ]);
    // Set-aside edits are no copy of a page: not asked about again.
    expect((await run(() => page404)).asked).toBe(1);
  });

  it('removed from the workspace: every page of it, asked once; other workspaces untouched', async () => {
    await keep('a');
    await keep('b');
    await keep('c', true);
    await keep('x', false, 'w2');
    const r = await run((_, ws) => (ws === 'w1' ? ws404 : {}));
    expect(r.asked).toBe(2);
    expect(r.lostWorkspaces).toEqual(['w1']);
    expect(
      (await store.listDocs()).filter((d) => d.state === 'active').map((d) => d.docId),
    ).toEqual(['x']);
    expect((await store.listSetAside()).map((e) => e.pageId)).toEqual(['c']);
  });
});

describe('late answers and other tabs', () => {
  it('an open page is left to its own connection, also when opened while asking', async () => {
    await keep('open');
    await keep('opening');
    let opened = false;
    const r = await run(
      () => {
        opened = true;
        return page404;
      },
      { isOpen: (d) => d === 'open' || (d === 'opening' && opened) },
    );
    expect(r.asked).toBe(1);
    expect(await held()).toEqual(['open', 'opening']);
  });

  it('an answer that arrives after the session changed is dropped', async () => {
    await keep('d1');
    let current = true;
    const r = await run(
      () => {
        current = false;
        return page404;
      },
      { isCurrent: () => current },
    );
    expect(r.complete).toBe(false);
    expect(await held()).toEqual(['d1']);
  });

  it.each([
    ['later', 2],
    ['in the same millisecond', 1],
    ['with the clock set back', 0],
  ])('a page another tab stored to while we asked is kept (%s)', async (_, at) => {
    await keep('d1');
    const r = await run(async () => {
      clock = at;
      await keep('d1', true);
      return page404;
    });
    expect(r.complete).toBe(false);
    expect((await store.loadDoc('d1'))!.updates).toHaveLength(2);
    expect((await store.loadDoc('d1'))!.record.updatedAt).toBe(at); // the clock really was that
    // Asked again, with nothing stored meanwhile: now it goes, and the edits are kept.
    expect(await run(() => page404)).toMatchObject({ complete: true, setAside: true });
    expect(await store.loadDoc('d1')).toBeNull();
  });

  it('two tabs at once: deleted once, set aside once', async () => {
    await keep('d1');
    await keep('d2', true);
    await Promise.all([run(() => page404), run(() => page404)]);
    expect((await store.listDocs()).map((d) => d.state)).toEqual(['quarantined']);
  });
});
