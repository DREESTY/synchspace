/** Edits the server refuses, in the real CollabSession with a local store (Phase 6 M4). */
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { DOCUMENT_FRAGMENT } from '@syncspace/shared/editor';
import { LocalStoreError } from '../local/idb';
import { plainText } from '../local/refused';
import { tabSetAside } from '../local/tab-set-aside';
import { LocalUserStore } from '../local/user-store';

const auth = vi.hoisted(() => ({
  token: { token: 'access-1', expiresAt: Date.now() + 15 * 60_000 },
}));
vi.mock('../auth/token-store', () => ({
  getAccessToken: () => auth.token,
  isExpiring: () => false,
  onAccessTokenChange: () => () => {},
}));
vi.mock('../auth/session', () => ({
  refreshSession: vi.fn(),
  subscribe: () => () => {},
}));

import { CollabSession, isPageOpen } from './session';

class SilentSocket {
  readyState = 0;
  binaryType = 'arraybuffer';
  constructor(readonly url: string) {}
  addEventListener() {}
  removeEventListener() {}
  send() {}
  close() {
    this.readyState = 3;
  }
}

type Internals = {
  onRefused(reason: string): void;
  onStateless(payload: string): void;
  connected: boolean;
  everConnected: boolean;
  loaded: boolean;
  readOnly: boolean;
  update(): void;
  token(): Promise<string>;
};
const inner = (s: CollabSession) => s as unknown as Internals;

let factory: IDBFactory;
let store: LocalUserStore;
let sessions: CollabSession[] = [];

beforeEach(async () => {
  factory = new IDBFactory();
  store = (await LocalUserStore.open({ factory, userId: 'u1', create: () => true }))!;
});
afterEach(() => {
  sessions.forEach((s) => s.destroy());
  sessions = [];
});

function open(localStore: Promise<LocalUserStore | null> | null = Promise.resolve(store)) {
  const s = new CollabSession({
    workspaceId: 'w1',
    documentId: 'd1',
    userId: 'u1',
    title: 'Plans',
    color: '#e11d48',
    url: 'ws://collab.test',
    WebSocketPolyfill: SilentSocket,
    random: () => 0,
    localStore,
  });
  sessions.push(s);
  return s;
}

/** As if the server authenticated (with edit access) and synced this page. */
function synced(s: CollabSession) {
  const i = inner(s);
  i.connected = true;
  i.everConnected = true;
  i.loaded = true;
  i.readOnly = false;
  i.update();
}
function disconnected(s: CollabSession) {
  inner(s).connected = false;
  inner(s).update();
}

function type(s: CollabSession, text: string) {
  const p = new Y.XmlElement('paragraph');
  p.push([new Y.XmlText(text)]);
  s.doc.getXmlFragment(DOCUMENT_FRAGMENT).push([p]);
}
const ackOf = (doc: Y.Doc) => btoa(String.fromCharCode(...Y.encodeSnapshot(Y.snapshot(doc))));
const persisted = (s: CollabSession) =>
  inner(s).onStateless(JSON.stringify({ type: 'persisted', snapshot: ackOf(s.doc) }));

/** The server's answer to a write it got: applied, or dropped (view only). */
function verdict(s: CollabSession, applied: boolean) {
  const name = new TextEncoder().encode(s.provider.configuration.name);
  const data = Uint8Array.from([name.length, ...name, 8, applied ? 1 : 0]);
  s.provider.onMessage({ data } as unknown as MessageEvent);
}
const viewOnly = (s: CollabSession) =>
  inner(s).onStateless(JSON.stringify({ type: 'access', access: 'VIEW', readOnly: true }));
const mayEdit = (s: CollabSession) =>
  inner(s).onStateless(JSON.stringify({ type: 'access', access: 'EDIT', readOnly: false }));
const stored = (s: CollabSession) => vi.waitFor(() => expect(s.getSnapshot().local).toBe('stored'));
const keptOn = (s: CollabSession, where: 'device' | 'tab') =>
  vi.waitFor(() => expect(s.getSnapshot().refused?.kept).toBe(where));
const texts = async () => (await store.listSetAside()).map((e) => plainText(e.content));

describe('view only, with edits on their way', () => {
  it('the server dropped them: set aside, stopped, and access given back changes nothing', async () => {
    const s = open();
    synced(s);
    mayEdit(s);
    type(s, 'Too late');
    await stored(s);
    viewOnly(s);
    expect(s.getSnapshot()).toMatchObject({ status: 'cannot-save', refused: undefined });
    verdict(s, false);
    expect(s.getSnapshot()).toMatchObject({
      status: 'cannot-save',
      why: 'read-only',
      readOnly: true,
    });
    await keptOn(s, 'device');
    expect(await store.loadDoc('d1')).toBeNull();
    expect(await texts()).toEqual(['Too late']);
    expect((await store.listSetAside())[0]).toMatchObject({ reason: 'read-only', title: 'Plans' });

    mayEdit(s); // a late message on the old connection
    expect(s.getSnapshot()).toMatchObject({ status: 'cannot-save', readOnly: true });
    expect(await inner(s).token()).toBe(''); // it never authenticates again
    // The page opened anew has none of it.
    const again = open();
    await vi.waitFor(async () => expect(await inner(again).token()).toBe('access-1'));
    expect(again.getSnapshot()).toMatchObject({ pending: 0, refused: undefined, restored: false });
  });

  it('the server had them already (sent before the change): not refused, saved when acknowledged', async () => {
    const s = open();
    synced(s);
    mayEdit(s);
    type(s, 'In time');
    await stored(s);
    viewOnly(s);
    verdict(s, true);
    expect(s.getSnapshot().refused).toBeUndefined();
    persisted(s);
    expect(s.getSnapshot()).toMatchObject({ status: 'saved', pending: 0 });
    expect(await store.listSetAside()).toEqual([]);
  });

  it('a viewer who never could write loses nothing and is told nothing', async () => {
    const s = open();
    synced(s);
    inner(s).readOnly = true;
    type(s, 'editor housekeeping'); // the editor normalising the page, not the user
    verdict(s, false);
    expect(s.getSnapshot().refused).toBeUndefined();
    expect(await store.listSetAside()).toEqual([]);
  });

  it('left while the server still owes the answer: the session waits for it', async () => {
    const s = open();
    synced(s);
    mayEdit(s);
    type(s, 'Leaving');
    await stored(s);
    viewOnly(s);
    s.release();
    expect(isPageOpen('d1')).toBe(true);
    verdict(s, false);
    await vi.waitFor(async () => expect(await texts()).toEqual(['Leaving']));
    expect(isPageOpen('d1')).toBe(false);
  });
});

describe('refused edits are never sent again', () => {
  it('another tab holding the same edits stops before its next handshake, access back or not', async () => {
    const first = open();
    synced(first);
    disconnected(first);
    type(first, 'Shared offline edit');
    await stored(first);
    const second = open(); // reads the same unsaved edits from the device
    await vi.waitFor(() => expect(second.getSnapshot().pending).toBeGreaterThan(0));
    inner(first).onRefused('access-revoked');
    await keptOn(first, 'device');
    expect(await inner(second).token()).toBe('');
    expect(second.getSnapshot()).toMatchObject({
      status: 'cannot-save',
      refused: { reason: 'access-revoked' },
    });
    await keptOn(second, 'device');
    expect(await texts()).toEqual(['Shared offline edit']); // once
  });

  it('also after their owner deleted them', async () => {
    const first = open();
    synced(first);
    disconnected(first);
    type(first, 'Gone');
    await stored(first);
    const second = open();
    await vi.waitFor(() => expect(second.getSnapshot().pending).toBeGreaterThan(0));
    inner(first).onRefused('too-large');
    await keptOn(first, 'device');
    await store.dismissSetAside((await store.listSetAside())[0]!.id);
    expect(await inner(second).token()).toBe('');
    await keptOn(second, 'device');
    expect(await store.listSetAside()).toEqual([]);
  });

  it('another tab with only its own, different edits carries on', async () => {
    const first = open();
    synced(first);
    disconnected(first);
    const second = open();
    await vi.waitFor(async () => expect(await inner(second).token()).toBe('access-1'));
    type(first, 'Refused here');
    type(second, 'Fine there');
    await stored(first);
    await stored(second);
    inner(first).onRefused('invalid-content');
    await keptOn(first, 'device');
    expect(await inner(second).token()).toBe('access-1');
    expect(second.getSnapshot().refused).toBeUndefined();
    expect(await texts()).toEqual(['Refused here']);
    // Closed before it could send them: they come back with the page, the refused ones don't.
    second.destroy();
    const later = open();
    await vi.waitFor(() => expect(later.getSnapshot().pending).toBe(1));
    expect(later.doc.getXmlFragment(DOCUMENT_FRAGMENT).toString()).toContain('Fine there');
    expect(later.doc.getXmlFragment(DOCUMENT_FRAGMENT).toString()).not.toContain('Refused');
    expect(await inner(later).token()).toBe('access-1');
  });

  it('edits typed in another tab on top of refused ones are set aside with them', async () => {
    const first = open();
    synced(first);
    disconnected(first);
    type(first, 'Refused');
    await stored(first);
    const second = open();
    await vi.waitFor(() => expect(second.getSnapshot().pending).toBeGreaterThan(0));
    const p = second.doc.getXmlFragment(DOCUMENT_FRAGMENT).get(0) as Y.XmlElement;
    (p.get(0) as Y.XmlText).insert(7, ' and more');
    await stored(second);
    second.destroy();
    inner(first).onRefused('invalid-content');
    await keptOn(first, 'device');
    expect(await store.loadDoc('d1')).toBeNull();
    expect((await texts()).join()).toContain('and more');
  });

  it('the page reopened at once, while they are still being set aside, starts without them', async () => {
    const s = open();
    synced(s);
    type(s, 'Refused');
    await stored(s);
    // The store is slow to do it: the reopened page would otherwise read the old copy first.
    const real = store.refuse.bind(store);
    vi.spyOn(store, 'refuse').mockImplementationOnce(async (...args) => {
      await new Promise((r) => setTimeout(r, 80));
      return real(...args);
    });
    inner(s).onRefused('invalid-content');
    const again = open();
    await keptOn(s, 'device');
    await vi.waitFor(async () => expect(await inner(again).token()).toBe('access-1'));
    expect(again.getSnapshot().pending).toBe(0);
    expect(again.doc.getXmlFragment(DOCUMENT_FRAGMENT)).toHaveLength(0);
  });
});

it('a store that never opens does not keep the page from connecting', async () => {
  const s = open(new Promise(() => {}));
  type(s, 'Typed meanwhile');
  expect(await inner(s).token()).toBe('access-1');
});

describe('where they are kept', () => {
  afterEach(() => tabSetAside.discard('u1'));

  it('no IndexedDB: in this tab, for this user, and still never sent', async () => {
    const s = open(null);
    synced(s);
    type(s, 'Only here');
    inner(s).onRefused('document-deleted');
    expect(s.getSnapshot()).toMatchObject({ status: 'lost-access', refused: { kept: 'tab' } });
    expect(tabSetAside.list('u1').map((e) => plainText(e.content))).toEqual(['Only here']);
    expect(tabSetAside.list('u2')).toEqual([]);
    const leaving = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(leaving);
    expect(leaving.defaultPrevented).toBe(true);
  });

  it('the device can’t store them: in this tab; the copy left behind is not sent either', async () => {
    const s = open();
    synced(s);
    type(s, 'Disk full');
    await stored(s);
    const full = new LocalStoreError('quota', 'full');
    vi.spyOn(store, 'refuse').mockRejectedValueOnce(full);
    vi.spyOn(store, 'setAside').mockRejectedValueOnce(full);
    inner(s).onRefused('too-large');
    await keptOn(s, 'tab');
    expect(await store.loadDoc('d1')).not.toBeNull(); // nothing was deleted
    const again = open(); // reads the copy left behind
    await vi.waitFor(() => expect(again.getSnapshot().pending).toBeGreaterThan(0));
    expect(await inner(again).token()).toBe('');
    await keptOn(again, 'device'); // and this time it could be put away
    expect(await texts()).toEqual(['Disk full']);
  });

  it('a session that only ended is not a refusal: nothing is set aside', async () => {
    const s = open();
    synced(s);
    type(s, 'Mine');
    await stored(s);
    disconnected(s);
    (s as unknown as { stop(w: object): void }).stop({ signedOut: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(s.getSnapshot()).toMatchObject({ status: 'signed-out', refused: undefined });
    expect(await store.listSetAside()).toEqual([]);
    expect((await store.loadDoc('d1'))!.record.unsynced).toBe(true);
  });
});
