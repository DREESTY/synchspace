/**
 * CollabSession with a local store (Phase 6 M2): what is stored, restored, acknowledged and
 * reported. The socket never opens (as in session.test.ts); the server's messages are delivered
 * through the session's handlers.
 */
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { LocalStoreError } from '../local/idb';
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

import { describeStatus } from './save-status';
import { CollabSession, LOCAL_RESTORE_TIMEOUT_MS, hasUnsavedChanges } from './session';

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

const type = (s: CollabSession, text: string) =>
  s.doc.getText('t').insert(s.doc.getText('t').length, text);
const ackOf = (doc: Y.Doc) => btoa(String.fromCharCode(...Y.encodeSnapshot(Y.snapshot(doc))));
const persisted = (s: CollabSession) =>
  inner(s).onStateless(JSON.stringify({ type: 'persisted', snapshot: ackOf(s.doc) }));

const local = (s: CollabSession) => s.getSnapshot().local;
async function stored(s: CollabSession) {
  await vi.waitFor(() => expect(local(s)).toBe('stored'));
}

describe('storing and reporting', () => {
  it('changes made here are stored on this device; that is never shown as saved', async () => {
    const s = open();
    synced(s);
    disconnected(s);
    type(s, 'written offline');
    expect(s.getSnapshot()).toMatchObject({ status: 'reconnecting', pending: 1 });
    await stored(s);
    expect(s.getSnapshot().status).toBe('reconnecting');
    const label = describeStatus('reconnecting', 1, undefined, undefined, 'stored').label;
    expect(label).toBe('Reconnecting · stored on this device');
    expect((await store.loadDoc('d1'))!.record.unsynced).toBe(true);
  });

  it('saved only after the server acknowledges; the acknowledgement is recorded on this device', async () => {
    const s = open();
    synced(s);
    type(s, 'hello');
    await stored(s);
    expect(s.getSnapshot().status).toBe('saving');
    persisted(s);
    expect(s.getSnapshot()).toMatchObject({ status: 'saved', pending: 0, local: 'none' });
    await vi.waitFor(async () => expect((await store.loadDoc('d1'))!.record.unsynced).toBe(false));
  });

  it('a failed local write shows as storage failed and keeps the old advice to keep the tab open', async () => {
    const s = open();
    synced(s);
    disconnected(s);
    vi.spyOn(store, 'appendUpdate').mockRejectedValue(new LocalStoreError('quota', 'full'));
    type(s, 'not stored');
    await vi.waitFor(() => expect(local(s)).toBe('failed'));
    const snap = s.getSnapshot();
    expect(snap.localError).toBe('quota');
    const d = describeStatus(
      snap.status,
      snap.pending,
      undefined,
      undefined,
      snap.local,
      snap.localError,
    );
    expect(d.label).toBe('Storage failed');
    expect(d.detail).toContain('keep this tab open');
  });

  it('without IndexedDB the page behaves as before Phase 6', async () => {
    const s = open(null);
    synced(s);
    type(s, 'x');
    expect(s.getSnapshot().local).toBe('off');
    expect(s.provider.isAttached).toBe(true); // attached at once, as before
  });
});

describe('recovering after a reload, tab close or browser restart', () => {
  it('restores unsynced changes before connecting and keeps them pending until acknowledged', async () => {
    const first = open();
    synced(first);
    type(first, 'acknowledged. ');
    await stored(first);
    persisted(first);
    disconnected(first);
    type(first, 'Unsynced.');
    await stored(first);
    first.destroy(); // the tab closes

    const s = open();
    expect(s.provider.isAttached).toBe(false); // not before the local copy is applied
    await vi.waitFor(() => expect(s.provider.isAttached).toBe(true));
    expect(s.doc.getText('t').toString()).toBe('acknowledged. Unsynced.');
    expect(s.getSnapshot()).toMatchObject({
      restored: true,
      pending: 1,
      local: 'stored',
      status: 'connecting',
    });
    expect(hasUnsavedChanges()).toBe(true); // the sign-out guard still sees them
    synced(s);
    expect(s.getSnapshot().status).toBe('saving'); // not saved until the server says so
    persisted(s);
    expect(s.getSnapshot()).toMatchObject({ status: 'saved', pending: 0 });
  });

  it('a fully saved page restores with nothing pending', async () => {
    const first = open();
    synced(first);
    type(first, 'saved');
    await stored(first);
    persisted(first);
    await vi.waitFor(async () => expect((await store.loadDoc('d1'))!.record.unsynced).toBe(false));
    first.destroy();
    const s = open();
    await vi.waitFor(() => expect(s.getSnapshot().restored).toBe(true));
    expect(s.getSnapshot().pending).toBe(0);
  });

  it('a local copy that takes too long is not applied: the page connects without it', async () => {
    const first = open();
    synced(first);
    type(first, 'slow disk');
    await stored(first);
    first.destroy();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const realLoad = store.loadDoc.bind(store);
    vi.spyOn(store, 'loadDoc').mockImplementation(async (id) => {
      await gate;
      return realLoad(id);
    });
    const s = open();
    await vi.waitFor(() => expect(s.provider.isAttached).toBe(true), {
      timeout: LOCAL_RESTORE_TIMEOUT_MS + 2000,
    });
    release();
    await new Promise((r) => setTimeout(r, 50));
    expect(s.doc.getText('t').toString()).toBe(''); // not sent as one big change
    expect(s.getSnapshot().restored).toBe(false);
    expect((await realLoad('d1'))!.record.unsynced).toBe(true); // still kept for next time
  }, 15_000);
});

describe('when the server ends the page', () => {
  it('lost access: a saved copy on this device is deleted', async () => {
    const s = open();
    synced(s);
    type(s, 'secret');
    await stored(s);
    persisted(s);
    await vi.waitFor(async () => expect((await store.loadDoc('d1'))!.record.unsynced).toBe(false));
    inner(s).onRefused('access-revoked');
    await vi.waitFor(async () => expect(await store.listDocs()).toEqual([]));
    expect(s.getSnapshot().status).toBe('lost-access');
  });

  it('lost access with unsynced changes: set aside for its owner, not sent again', async () => {
    const s = open();
    synced(s);
    disconnected(s);
    type(s, 'offline edit');
    await stored(s);
    inner(s).onRefused('document-deleted');
    await vi.waitFor(async () => expect(await store.loadDoc('d1')).toBeNull());
    expect(await store.listDocs()).toEqual([
      expect.objectContaining({ state: 'quarantined', unsynced: true }),
    ]);
  });

  it('too large: set aside, so a reload does not send it again', async () => {
    const s = open();
    synced(s);
    type(s, 'huge');
    await stored(s);
    inner(s).onRefused('too-large');
    await vi.waitFor(async () => expect(await store.loadDoc('d1')).toBeNull());
    expect((await store.listDocs()).some((d) => d.state === 'quarantined')).toBe(true);
  });

  it('signed out: kept for the next sign-in', async () => {
    const s = open();
    synced(s);
    type(s, 'mine');
    await stored(s);
    inner(s).onRefused('unauthenticated');
    inner(s).onRefused('unauthenticated');
    await new Promise((r) => setTimeout(r, 20));
    expect((await store.loadDoc('d1'))!.record.unsynced).toBe(true);
  });
});

describe('leaving the page', () => {
  const unload = () => {
    const e = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(e);
    return e.defaultPrevented;
  };

  it('no leave-page prompt once every waiting change is stored on this device', async () => {
    const s = open();
    synced(s);
    disconnected(s);
    type(s, 'x');
    expect(unload()).toBe(true); // not stored yet
    await stored(s);
    expect(unload()).toBe(false);
  });

  it('still prompts when changes are not stored (no IndexedDB, or storing failed)', () => {
    const s = open(null);
    synced(s);
    disconnected(s);
    type(s, 'x');
    expect(unload()).toBe(true);
  });
});

describe('property: "Saved" only when the server holds every change (plan §4 M2 acceptance)', () => {
  /** Deterministic PRNG (mulberry32), so a failing sequence can be replayed from its seed. */
  const rng = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  it('random edits, deliveries, stale acknowledgements, disconnects and reloads', async () => {
    const seen = { saved: 0, reload: 0, staleAck: 0, restoredPending: 0 };
    for (let seed = 1; seed <= 25; seed++) {
      const random = rng(seed);
      const server = new Y.Doc({ gc: false });
      const acks: string[] = []; // every acknowledgement the server could still send (stale ones too)
      let s = open();
      synced(s);
      const trace: string[] = [];
      for (let step = 0; step < 30; step++) {
        const r = random();
        const text = s.doc.getText('t');
        if (r < 0.35) {
          text.insert(
            Math.floor(random() * (text.length + 1)),
            String.fromCharCode(97 + (step % 26)),
          );
          trace.push('type');
        } else if (r < 0.45 && text.length > 0) {
          text.delete(Math.floor(random() * text.length), 1);
          trace.push('delete');
        } else if (r < 0.6) {
          // The server receives what the page has (as the sync exchange would) and persists it.
          Y.applyUpdate(server, Y.encodeStateAsUpdate(s.doc, Y.encodeStateVector(server)));
          acks.push(ackOf(server));
          trace.push('deliver');
        } else if (r < 0.75 && acks.length > 0) {
          // An acknowledgement arrives: the latest, or an older one delivered late.
          const ack = acks[Math.floor(random() * acks.length)]!;
          if (ack !== acks.at(-1)) seen.staleAck++;
          inner(s).onStateless(JSON.stringify({ type: 'persisted', snapshot: ack }));
          trace.push('ack');
        } else if (r < 0.85) {
          if (inner(s).connected) disconnected(s);
          else synced(s);
          trace.push('toggle');
        } else if (r < 0.92) {
          // Reload: what was stored comes back; the server's copy is what it persisted.
          await vi.waitFor(() => expect(s.getSnapshot().local).not.toBe('saving'));
          s.destroy();
          s = open();
          await vi.waitFor(() => expect(s.provider.isAttached).toBe(true));
          if (s.getSnapshot().pending > 0) seen.restoredPending++;
          seen.reload++;
          Y.applyUpdate(s.doc, Y.encodeStateAsUpdate(server), s.provider); // the server's sync
          synced(s);
          trace.push('reload');
        }
        const snap = s.getSnapshot();
        if (snap.status === 'saved') {
          seen.saved++;
          const ok = server.getText('t').toString() === s.doc.getText('t').toString();
          expect(ok, `seed ${seed}: ${trace.join(' ')}`).toBe(true);
          expect(snap.pending).toBe(0);
        }
        expect(snap.local === 'stored' && snap.pending === 0, `seed ${seed}`).toBe(false);
      }
      s.destroy();
      sessions = [];
      store.close();
      factory = new IDBFactory();
      store = (await LocalUserStore.open({ factory, userId: 'u1', create: () => true }))!;
    }
    // The property was exercised, not vacuously true.
    expect(seen.saved).toBeGreaterThan(20);
    expect(seen.reload).toBeGreaterThan(5);
    expect(seen.staleAck).toBeGreaterThan(5);
    expect(seen.restoredPending).toBeGreaterThan(0);
  }, 120_000);
});
