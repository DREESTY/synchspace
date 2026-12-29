/**
 * What happens to a page's unsynced edits when its user's session ends (Phase 6 M3), with the real
 * token store, local store and held edits. The collaboration server is out of reach throughout.
 */
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { clearAccessToken, setAccessToken } from '../auth/token-store';
import { heldEdits } from '../local/held-edits';
import { LocalStoreError } from '../local/idb';
import { localData } from '../local/local-data';
import { LocalUserStore } from '../local/user-store';
import { CollabSession, hasUnsavedChanges } from './session';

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
const later = () => new Date(Date.now() + 900_000).toISOString();
let factory: IDBFactory;
let sessions: CollabSession[] = [];

function signIn(user: string) {
  localData.setSignedIn(user);
  setAccessToken(`at-${user}`, later(), user);
}
/** What the auth layer does, in its order: the store closes before the page hears of it. */
function sessionEnds() {
  localData.setSignedIn(null);
  localData.close();
  clearAccessToken();
}
function open(userId: string, localStore?: null) {
  const s = new CollabSession({
    workspaceId: 'w1',
    documentId: 'd1',
    userId,
    color: '#e11d48',
    url: 'ws://collab.test',
    WebSocketPolyfill: SilentSocket,
    random: () => 0,
    ...(localStore === null ? { localStore } : {}),
  });
  sessions.push(s);
  return s;
}
const type = (s: CollabSession, text: string) =>
  s.doc.getText('t').insert(s.doc.getText('t').length, text);
const text = (s: CollabSession) => s.doc.getText('t').toString();
const token = (s: CollabSession) => (s as unknown as { token(): Promise<string> }).token();
const isLocal = (s: CollabSession, v: string) =>
  vi.waitFor(() => expect(s.getSnapshot().local).toBe(v));
async function onDevice(userId: string) {
  const store = await LocalUserStore.open({ factory, userId, create: () => false });
  const loaded = await store?.loadDoc('d1');
  store?.close();
  const d = new Y.Doc();
  for (const u of loaded?.updates ?? []) Y.applyUpdate(d, u);
  return { text: d.getText('t').toString(), unsynced: loaded?.record.unsynced };
}

beforeEach(() => {
  factory = new IDBFactory();
  vi.stubGlobal('indexedDB', factory);
  document.cookie = 'ss_csrf=c; path=/';
  clearAccessToken();
  localData.setSignedIn(null);
  localData.close();
  signIn('a');
});
afterEach(() => {
  sessions.forEach((s) => s.destroy());
  sessions = [];
  heldEdits.discard('a');
  heldEdits.discard('b');
});

describe('the session ends with unsynced edits', () => {
  it('edits still waiting to be written are stored before the store closes', async () => {
    const s = open('a');
    type(s, 'one ');
    await isLocal(s, 'stored');
    type(s, 'two '); // its write starts
    type(s, 'three '); // waits behind it
    type(s, 'four');
    sessionEnds();
    expect(s.getSnapshot()).toMatchObject({ status: 'signed-out', readOnly: true });
    expect(heldEdits.any()).toBe(true); // until the write is confirmed
    await vi.waitFor(() => expect(heldEdits.any()).toBe(false));
    expect(await onDevice('a')).toEqual({ text: 'one two three four', unsynced: true });
  });

  it('edits that could not be stored are held for their user, then stored and restored', async () => {
    const full = vi
      .spyOn(LocalUserStore.prototype, 'appendUpdate')
      .mockRejectedValue(new LocalStoreError('quota', 'full'));
    const s = open('a');
    type(s, 'nowhere but here');
    await isLocal(s, 'failed');
    sessionEnds();
    s.release();
    await new Promise((r) => setTimeout(r, 20));
    expect(heldEdits.any()).toBe(true);

    // Someone else uses the tab: nothing of it reaches them.
    signIn('b');
    const b = open('b');
    await new Promise((r) => setTimeout(r, 20));
    expect(text(b)).toBe('');
    expect(b.getSnapshot().pending).toBe(0);
    expect(heldEdits.any()).toBe(true);
    sessionEnds();
    b.release();

    full.mockRestore(); // room again
    signIn('a');
    const again = open('a');
    await vi.waitFor(() => expect(text(again)).toBe('nowhere but here'));
    expect(again.getSnapshot().pending).toBeGreaterThan(0); // not "Saved": the server lacks it
    expect(heldEdits.any()).toBe(false);
    await isLocal(again, 'stored');
    expect(await onDevice('a')).toEqual({ text: 'nowhere but here', unsynced: true });
    expect(await onDevice('b')).toEqual({ text: '', unsynced: undefined });
  });

  it('without storage on this device they go straight back to their user’s next session', async () => {
    const s = open('a', null);
    type(s, 'memory only');
    sessionEnds();
    s.release();
    expect(heldEdits.any()).toBe(true);
    signIn('a');
    const again = open('a', null);
    expect(text(again)).toBe('memory only');
    expect(again.getSnapshot().pending).toBeGreaterThan(0);
    expect(hasUnsavedChanges()).toBe(true);
  });
});

describe('another user signs in while a page is still syncing in the background', () => {
  it('it stops, and never gets that user’s token', async () => {
    const s = open('a');
    type(s, 'by a');
    await isLocal(s, 'stored');
    s.release(); // left the page: kept alive to finish syncing
    setAccessToken('at-b', later(), 'b');
    expect(await token(s)).toBe('');
    expect(hasUnsavedChanges()).toBe(false);
    expect(await onDevice('a')).toEqual({ text: 'by a', unsynced: true });
  });

  it('a page opened for a user who is no longer signed in gets no token either', async () => {
    setAccessToken('at-b', later(), 'b');
    const s = open('a', null);
    expect(await token(s)).toBe('');
    expect(s.getSnapshot().status).toBe('signed-out');
  });
});
