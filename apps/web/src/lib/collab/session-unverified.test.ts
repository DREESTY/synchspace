/**
 * When this device can't read which edits were refused before, unsaved edits are not sent (fail
 * closed): the real CollabSession and provider, on a socket that records every message.
 */
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { DOCUMENT_FRAGMENT } from '@syncspace/shared/editor';
import { heldEdits } from '../local/held-edits';
import { LocalStoreError } from '../local/idb';
import { plainText } from '../local/refused';
import { tabSetAside } from '../local/tab-set-aside';
import { LocalUserStore } from '../local/user-store';

vi.mock('../auth/token-store', () => ({
  getAccessToken: () => ({ token: 'access-1', expiresAt: Date.now() + 15 * 60_000 }),
  isExpiring: () => false,
  onAccessTokenChange: () => () => {},
}));
vi.mock('../auth/session', () => ({ refreshSession: vi.fn(), subscribe: () => () => {} }));

import { CollabSession, hasUnsavedChanges, RECHECK_MS } from './session';

const AUTH = 2;

/** Opens at once, answers a token with one message that decides nothing, records what is sent. */
class Wire {
  static all: Wire[] = [];
  static sent: Uint8Array[] = [];
  readyState = 0;
  binaryType = 'arraybuffer';
  private readonly on = new Map<string, Set<(e: unknown) => void>>();
  constructor(readonly url: string) {
    Wire.all.push(this);
    queueMicrotask(() => {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      this.fire('open', {});
    });
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    if (!this.on.has(type)) this.on.set(type, new Set());
    this.on.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    this.on.get(type)?.delete(fn);
  }
  private fire(type: string, e: unknown) {
    for (const fn of [...(this.on.get(type) ?? [])]) fn(e);
  }
  send(data: Uint8Array) {
    const m = new Uint8Array(data);
    Wire.sent.push(m);
    if (m[m[0]! + 1] !== AUTH) return;
    // An answer makes the provider count the socket as connected and send what it had queued.
    // (A stateless message the page ignores.)
    const reply = Uint8Array.from([...m.slice(0, m[0]! + 1), 5, 1, 120]);
    queueMicrotask(() => this.readyState === 1 && this.fire('message', { data: reply }));
  }
  close() {
    if (this.readyState >= 2) return;
    this.readyState = 3;
    queueMicrotask(() => this.fire('close', { code: 1000, reason: '' }));
  }
}
/** The kinds of message sent: after the page's name comes the type. */
const kinds = () => Wire.sent.map((m) => m[m[0]! + 1]!);
const tokens = () => kinds().filter((k) => k === AUTH).length;
const wire = () => Wire.sent.map((m) => new TextDecoder().decode(m)).join('\n');

let store: LocalUserStore;
let sessions: CollabSession[] = [];
beforeEach(async () => {
  Wire.all = [];
  Wire.sent = [];
  store = (await LocalUserStore.open({
    factory: new IDBFactory(),
    userId: 'u1',
    create: () => true,
  }))!;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  sessions.forEach((s) => s.destroy());
  sessions = [];
  tabSetAside.discard('u1');
  heldEdits.discard('u1');
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const opts = {
  workspaceId: 'w1',
  documentId: 'd1',
  userId: 'u1',
  title: 'Plans',
  color: '#e11d48',
  url: 'ws://collab.test',
  WebSocketPolyfill: Wire,
  random: () => 0,
};
function open(localStore: Promise<LocalUserStore | null> | null = Promise.resolve(store)) {
  const s = new CollabSession({ ...opts, localStore });
  sessions.push(s);
  return s;
}
function edit(text: string) {
  const doc = new Y.Doc();
  const p = new Y.XmlElement('paragraph');
  p.push([new Y.XmlText(text)]);
  doc.getXmlFragment(DOCUMENT_FRAGMENT).push([p]);
  return Y.encodeStateAsUpdate(doc);
}
const keep = (text: string) => store.appendUpdate('d1', 'w1', edit(text), true, 'Plans');
const broken = () =>
  vi.spyOn(store, 'refusedBefore').mockRejectedValue(new LocalStoreError('unknown', 'disk'));
const status = (s: CollabSession) => s.getSnapshot().status;
const until = (s: CollabSession, st: string) =>
  vi.waitFor(() => expect(status(s)).toBe(st), { timeout: 4_000 });
const textOf = (s: CollabSession) => s.doc.getXmlFragment(DOCUMENT_FRAGMENT).toString();

describe('the record of refused edits can’t be read', () => {
  it('nothing is sent, nothing is lost, and the page says so', async () => {
    await keep('Perhaps refused');
    broken();
    const s = open();
    await until(s, 'unverified');
    await new Promise((r) => setTimeout(r, 50));
    expect(Wire.sent).toEqual([]); // no token, no sync step, no text
    expect(Wire.all).toHaveLength(1); // and it doesn't try to reconnect
    expect(Wire.all[0]!.readyState).toBe(3);
    const snap = s.getSnapshot();
    expect(plainText(snap.unverified!)).toBe('Perhaps refused');
    expect(snap).toMatchObject({ readOnly: true, refused: undefined, local: 'stored' });
    expect(hasUnsavedChanges()).toBe(true); // signing out still warns
    expect((await store.loadDoc('d1'))!.record.unsynced).toBe(true);
    expect(await store.listSetAside()).toEqual([]);
  });

  it('coming back online or asking again changes nothing while it still can’t', async () => {
    await keep('Perhaps refused');
    const read = broken();
    const s = open();
    await until(s, 'unverified');
    const before = read.mock.calls.length;
    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(before));
    await s.recheck();
    expect(status(s)).toBe('unverified');
    expect(Wire.sent).toEqual([]);
    expect(Wire.all).toHaveLength(1);
  });

  it('readable again and never refused: it connects and goes on by itself', async () => {
    await keep('Never refused');
    const read = broken();
    const s = open();
    await until(s, 'unverified');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await s.recheck(); // schedules the next one on the fake clock
    read.mockRestore();
    await vi.advanceTimersByTimeAsync(RECHECK_MS);
    vi.useRealTimers();
    await vi.waitFor(() => expect(tokens()).toBe(1));
    // Nothing is left over from the handshake that was given up, not even an empty token.
    await new Promise((r) => setTimeout(r, 50));
    expect(tokens()).toBe(1);
    expect(kinds()[0]).toBe(AUTH);
    expect(new TextDecoder().decode(Wire.sent[0])).toContain('access-1');
    expect(s.getSnapshot()).toMatchObject({ status: 'connecting', unverified: undefined });
    expect(textOf(s)).toContain('Never refused');
  });

  it('readable again and refused before: set aside, never sent', async () => {
    await keep('Refused earlier');
    const held = (await store.loadDoc('d1'))!.updates[0]!;
    const read = broken();
    const s = open();
    await until(s, 'unverified');
    // Another tab holding the same edits was refused meanwhile.
    await store.refuse('d1', { reason: 'access-revoked', workspaceId: 'w1', pending: held });
    read.mockRestore();
    await s.recheck();
    await vi.waitFor(() => expect(s.getSnapshot().refused?.kept).toBe('device'));
    expect(s.getSnapshot()).toMatchObject({ status: 'cannot-save', unverified: undefined });
    expect(Wire.sent).toEqual([]);
    expect(Wire.all).toHaveLength(1); // no new connection either
    expect(await store.listSetAside()).toHaveLength(1);
  });

  it('a page that was being edited turns read-only until it can be checked', async () => {
    await keep('Perhaps refused');
    broken();
    const s = open();
    // As if the server had synced it with edit access before the connection dropped.
    Object.assign(s, { loaded: true, readOnly: false, everConnected: true });
    s.doc.getXmlFragment(DOCUMENT_FRAGMENT).push([new Y.XmlElement('paragraph')]);
    expect(s.getSnapshot().readOnly).toBe(false);
    await until(s, 'unverified');
    expect(s.getSnapshot().readOnly).toBe(true);
  });

  it('one failed read is only tried again', async () => {
    await keep('Fine');
    vi.spyOn(store, 'refusedBefore').mockRejectedValueOnce(new LocalStoreError('unknown', 'x'));
    const s = open();
    await vi.waitFor(() => expect(tokens()).toBe(1), { timeout: 3_000 });
    expect(status(s)).toBe('connecting');
  });

  it('a read that never answers counts as unreadable', async () => {
    await keep('Perhaps refused');
    vi.spyOn(store, 'refusedBefore').mockReturnValue(new Promise(() => {}));
    const s = open();
    await vi.waitFor(() => expect(status(s)).toBe('unverified'), { timeout: 14_000 });
    expect(Wire.sent).toEqual([]);
  }, 20_000);

  it('without unsaved edits the page connects as usual', async () => {
    await store.appendUpdate('d1', 'w1', edit('From the server'), false);
    const read = broken();
    open();
    await vi.waitFor(() => expect(tokens()).toBe(1));
    expect(read).not.toHaveBeenCalled();
  });
});

describe('the user goes on without them', () => {
  it('set aside on this device; the page then opens without them', async () => {
    await keep('Leave these');
    const read = broken();
    const s = open();
    await until(s, 'unverified');
    s.setAsideUnverified();
    await vi.waitFor(() => expect(s.getSnapshot().refused?.kept).toBe('device'));
    expect(s.getSnapshot()).toMatchObject({ status: 'cannot-save', why: 'unverified' });
    expect((await store.listSetAside()).map((e) => [e.reason, plainText(e.content)])).toEqual([
      ['unverified', 'Leave these'],
    ]);
    expect(Wire.sent).toEqual([]);
    read.mockRestore();
    const again = open();
    await vi.waitFor(() => expect(tokens()).toBe(1));
    expect(textOf(again)).toBe('');
    expect(wire()).not.toContain('Leave these');
  });

  it('nothing can be stored either: kept in this tab, and the page opens without the copy', async () => {
    await keep('Leave these');
    broken();
    const full = new LocalStoreError('quota', 'full');
    vi.spyOn(store, 'refuse').mockRejectedValue(full);
    vi.spyOn(store, 'setAside').mockRejectedValue(full);
    const s = open();
    await until(s, 'unverified');
    s.setAsideUnverified();
    await vi.waitFor(() => expect(s.getSnapshot().refused?.kept).toBe('tab'));
    expect(tabSetAside.list('u1').map((e) => plainText(e.content))).toEqual(['Leave these']);
    const again = new CollabSession({
      ...opts,
      localStore: Promise.resolve(store),
      withoutLocalCopy: true,
    });
    sessions.push(again);
    await vi.waitFor(() => expect(tokens()).toBe(1));
    expect(textOf(again)).toBe('');
    expect(wire()).not.toContain('Leave these');
  });
});

describe('the store is not open', () => {
  it('edits kept in this tab from an earlier session wait for it', async () => {
    heldEdits.hold('u1', 'w1', 'd1', edit('From before'));
    let ready!: (s: LocalUserStore) => void;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const s = open(new Promise((r) => (ready = r)));
    await vi.advanceTimersByTimeAsync(5_000); // connects without the copy…
    await vi.advanceTimersByTimeAsync(3_000);
    vi.useRealTimers();
    await until(s, 'unverified');
    expect(plainText(s.getSnapshot().unverified!)).toBe('From before');
    expect(Wire.sent).toEqual([]); // …but not with them unchecked
    ready(store);
    await new Promise((r) => setTimeout(r, 20));
    await s.recheck();
    await vi.waitFor(() => expect(tokens()).toBe(1));
  });

  describe('after a session that ended with a full disk', () => {
    const full = new LocalStoreError('quota', 'full');
    const line = (s: CollabSession, text: string) => {
      const p = new Y.XmlElement('paragraph');
      p.push([new Y.XmlText(text)]);
      s.doc.getXmlFragment(DOCUMENT_FRAGMENT).push([p]);
    };
    /** The session ends as at an expiry: it stops, then this tab's store closes. */
    async function expire(s: CollabSession) {
      (s as unknown as { stop(w: object): void }).stop({ signedOut: true });
      store.close();
      await new Promise((r) => setTimeout(r, 20));
      s.destroy();
      Wire.sent = [];
    }
    const cannotOpen = () => {
      const p = Promise.reject<LocalUserStore | null>(full);
      p.catch(() => {});
      return p;
    };

    it('edits this device never stored are sent: no other tab can have had them', async () => {
      const s = open();
      await vi.waitFor(() => expect(s.getSnapshot().local).toBe('none'));
      vi.spyOn(store, 'appendUpdate').mockRejectedValue(full);
      line(s, 'Only in memory');
      await vi.waitFor(() => expect(s.getSnapshot().local).toBe('failed'));
      await expire(s);
      expect(heldEdits.any()).toBe(true);
      const again = open(cannotOpen()); // signed in again, the disk is still full
      await vi.waitFor(() => expect(tokens()).toBe(1));
      expect(textOf(again)).toContain('Only in memory');
      expect(status(again)).toBe('connecting');
    });

    it('with some of them stored before, they wait', async () => {
      const s = open();
      line(s, 'Stored');
      await vi.waitFor(() => expect(s.getSnapshot().local).toBe('stored'));
      vi.spyOn(store, 'appendUpdate').mockRejectedValue(full);
      line(s, 'Not stored');
      await vi.waitFor(() => expect(s.getSnapshot().local).toBe('failed'));
      await expire(s);
      const again = open(cannotOpen());
      await until(again, 'unverified');
      expect(Wire.sent).toEqual([]);
    });
  });

  it('a store closed under the page is opened again to check', async () => {
    await keep('Mine');
    const { DocPersistence } = await import('../local/doc-persistence');
    const factory = new IDBFactory();
    const openStore = () => LocalUserStore.open({ factory, userId: 'u1', create: () => true });
    const first = (await openStore())!;
    const update = edit('Mine');
    await first.appendUpdate('d1', 'w1', update, true);
    await first.refuse('d1', { reason: 'read-only', workspaceId: 'w1' });
    let reopen: () => Promise<LocalUserStore | null> = openStore;
    const p = new DocPersistence(new Y.Doc(), {
      docId: 'd1',
      workspaceId: 'w1',
      store: Promise.resolve(first),
      reopen: () => reopen(),
      remoteOrigin: null,
      onChange: () => {},
    });
    await p.restore();
    first.close();
    expect(await p.refusedBefore(update, 0, true)).toBe('read-only');
    reopen = () => Promise.resolve(null); // the site's data was cleared
    expect(await p.refusedBefore(update, 0, true)).toBe('unknown');
    p.destroy();
  });
});
