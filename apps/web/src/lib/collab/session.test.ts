import { Editor } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import CollaborationCaret from '@tiptap/extension-collaboration-caret';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { RECONNECT_SPREAD_MS } from '@syncspace/shared';
import { documentExtensions } from '@syncspace/shared/editor';

const auth = vi.hoisted(() => ({
  token: { token: 'access-1', expiresAt: Date.now() + 15 * 60_000 } as {
    token: string;
    expiresAt: number;
  } | null,
  refresh: vi.fn(),
}));
vi.mock('../auth/token-store', () => ({
  getAccessToken: () => auth.token,
  isExpiring: (t: { expiresAt: number } | null, skew: number) =>
    !t || t.expiresAt - Date.now() < skew,
  onAccessTokenChange: () => () => {},
}));
vi.mock('../auth/session', () => ({
  refreshSession: auth.refresh,
  subscribe: () => () => {},
}));

import { CONNECT_TIMEOUT_MS, CollabSession, hasUnsavedChanges } from './session';

/** A WebSocket that connects nowhere: each instance is recorded, none ever opens. */
class SilentSocket {
  static all: SilentSocket[] = [];
  readyState = 0;
  binaryType = 'arraybuffer';
  closed = false;
  private listeners = new Map<string, Set<(e: unknown) => void>>();
  constructor(readonly url: string) {
    SilentSocket.all.push(this);
  }
  addEventListener(name: string, fn: (e: unknown) => void) {
    (this.listeners.get(name) ?? this.listeners.set(name, new Set()).get(name)!).add(fn);
  }
  removeEventListener(name: string, fn: (e: unknown) => void) {
    this.listeners.get(name)?.delete(fn);
  }
  send() {}
  close() {
    this.closed = true;
    this.readyState = 3;
  }
}

/** Test access to the session's handlers (what the provider calls them with). */
type Internals = {
  onRefused(reason: string): void;
  onStateless(payload: string): void;
  token(): Promise<string>;
  doc: Y.Doc;
  socket: { shouldConnect: boolean };
};

let sessions: CollabSession[] = [];
/** `random`: the retry delays' random source (0: the shortest delay of each window). */
function open(random: () => number = () => 0): CollabSession {
  const s = new CollabSession({
    workspaceId: 'w1',
    documentId: 'd1',
    userId: 'u1',
    color: '#e11d48',
    url: 'ws://collab.test',
    WebSocketPolyfill: SilentSocket,
    random,
  });
  sessions.push(s);
  return s;
}
const inner = (s: CollabSession) => s as unknown as Internals;

beforeEach(() => {
  SilentSocket.all = [];
  auth.token = { token: 'access-1', expiresAt: Date.now() + 15 * 60_000 };
  auth.refresh.mockReset();
});
afterEach(() => {
  sessions.forEach((s) => s.destroy());
  sessions = [];
});

describe('CollabSession', () => {
  it('starts read-only and connecting, and connects to the room', async () => {
    const s = open();
    await vi.waitFor(() => expect(SilentSocket.all).toHaveLength(1));
    expect(SilentSocket.all[0]!.url).toBe('ws://collab.test');
    expect(s.getSnapshot()).toMatchObject({ status: 'connecting', readOnly: true, loaded: false });
  });

  it('drops a connection whose handshake never finishes and tries again', async () => {
    const s = open();
    await vi.waitFor(() => expect(SilentSocket.all).toHaveLength(1));
    const t = Date.now();
    s.watchConnecting(t);
    s.watchConnecting(t + CONNECT_TIMEOUT_MS / 2);
    expect(SilentSocket.all).toHaveLength(1); // not yet
    s.watchConnecting(t + CONNECT_TIMEOUT_MS + 1);
    expect(SilentSocket.all[0]!.closed).toBe(true);
    // A fresh attempt from the provider's own connect loop (this socket never opened).
    await vi.waitFor(() => expect(SilentSocket.all).toHaveLength(2), { timeout: 6000 });
    expect(SilentSocket.all[0]!.closed).toBe(true);
  });

  describe('retries without a stampede (Phase 5 M6)', () => {
    type Wire = {
      socket: { status: string; configuration: { initialDelay: number } };
      handshakeFailures: number;
    };
    const wire = (s: CollabSession) => s as unknown as Wire;
    const emit = (s: CollabSession, event: string, payload: unknown) =>
      (s.provider as unknown as { emit(e: string, p: unknown): void }).emit(event, payload);
    const dropSocket = (s: CollabSession) =>
      (wire(s).socket as unknown as { emit(e: string, p: unknown): void }).emit('close', {
        event: { code: 1006, reason: '' },
      });

    it('the first reconnect after a drop waits a random part of the spread window', async () => {
      let r = 0.75;
      const s = open(() => r);
      await vi.waitFor(() => expect(SilentSocket.all).toHaveLength(1));
      dropSocket(s);
      expect(wire(s).socket.configuration.initialDelay).toBe(0.75 * RECONNECT_SPREAD_MS);
      r = 0.1;
      dropSocket(s);
      expect(wire(s).socket.configuration.initialDelay).toBe(0.1 * RECONNECT_SPREAD_MS);
    });

    it('a handshake that timed out makes the next reconnect wait longer, and a sync resets it', async () => {
      const s = open(() => 0);
      await vi.waitFor(() => expect(SilentSocket.all).toHaveLength(1));
      const t = Date.now();
      s.watchConnecting(t);
      s.watchConnecting(t + CONNECT_TIMEOUT_MS + 1);
      expect(wire(s).handshakeFailures).toBe(1);
      expect(wire(s).socket.configuration.initialDelay).toBe(RECONNECT_SPREAD_MS); // attempt 1
      wire(s).socket.status = 'connecting'; // the next attempt's socket, stuck again
      s.watchConnecting(t + CONNECT_TIMEOUT_MS + 2);
      s.watchConnecting(t + 2 * CONNECT_TIMEOUT_MS + 3);
      expect(wire(s).handshakeFailures).toBe(2);
      expect(wire(s).socket.configuration.initialDelay).toBe(2 * RECONNECT_SPREAD_MS);

      emit(s, 'synced', { state: true });
      expect(wire(s).handshakeFailures).toBe(0);
      dropSocket(s);
      expect(wire(s).socket.configuration.initialDelay).toBe(0); // a fresh first try
    });

    it('a server making progress is not cut off: authentication restarts the handshake deadline', async () => {
      const s = open();
      await vi.waitFor(() => expect(SilentSocket.all).toHaveLength(1));
      wire(s).socket.status = 'connected';
      const t = Date.now();
      s.watchConnecting(t);
      s.watchConnecting(t + CONNECT_TIMEOUT_MS - 1_000);
      emit(s, 'authenticated', { scope: 'read-write' }); // now loading the document
      s.watchConnecting(t + CONNECT_TIMEOUT_MS + 5_000); // would have fired without the progress
      expect(SilentSocket.all[0]!.closed).toBe(false);
      s.watchConnecting(t + 2 * CONNECT_TIMEOUT_MS + 5_001); // but a stuck load still is
      expect(SilentSocket.all[0]!.closed).toBe(true);
    });

    it('"unavailable" tries the handshake again on the same socket, later after each refusal in a row', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const s = open(() => 0);
        wire(s).socket.status = 'connected';
        const sent = vi.spyOn(s.provider, 'sendToken').mockResolvedValue(undefined);
        const synced = vi.spyOn(s.provider, 'startSync').mockReturnValue(undefined);

        s.watchConnecting(0);
        inner(s).onRefused('unavailable');
        inner(s).onRefused('unavailable'); // the same refusal, told twice: counted once
        expect(wire(s).handshakeFailures).toBe(1);
        // While it waits on purpose, the handshake deadline doesn't run (it would close the socket).
        s.watchConnecting(10 * CONNECT_TIMEOUT_MS);
        expect(SilentSocket.all.every((w) => !w.closed)).toBe(true);
        vi.advanceTimersByTime(RECONNECT_SPREAD_MS - 1);
        expect(sent).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(sent).toHaveBeenCalledTimes(1);
        // The token, then the sync step: the server dropped the document with its refusal, and
        // sends it again only when asked (M6 review: a token alone authenticated, never synced).
        await vi.advanceTimersByTimeAsync(0);
        expect(synced).toHaveBeenCalledTimes(1);

        inner(s).onRefused('unavailable'); // refused again: twice as long
        vi.advanceTimersByTime(2 * RECONNECT_SPREAD_MS - 1);
        expect(sent).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(1);
        expect(sent).toHaveBeenCalledTimes(2);
        expect(s.getSnapshot().status).not.toBe('signed-out');
      } finally {
        vi.useRealTimers();
      }
    });

    it('a pending retry is cancelled when the socket drops or a new one opens', () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const s = open(() => 0);
        const sent = vi.spyOn(s.provider, 'sendToken').mockResolvedValue(undefined);
        wire(s).socket.status = 'connected';
        inner(s).onRefused('unavailable');
        dropSocket(s); // its reconnect handshakes by itself
        wire(s).socket.status = 'connected';
        vi.advanceTimersByTime(100 * RECONNECT_SPREAD_MS);
        expect(sent).not.toHaveBeenCalled();
        // And the deadline runs again: a hung new socket is not hidden behind the old retry.
        expect((s as unknown as { retryTimer: unknown }).retryTimer).toBeUndefined();

        (s as unknown as { refusalCounted: boolean }).refusalCounted = false;
        inner(s).onRefused('unavailable');
        emit(s, 'open', { event: {} }); // a new socket opened
        vi.advanceTimersByTime(100 * RECONNECT_SPREAD_MS);
        expect(sent).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('a page the server closes as "unavailable" on a socket that stays open keeps its retry', () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const s = open(() => 0);
        const sent = vi.spyOn(s.provider, 'sendToken').mockResolvedValue(undefined);
        wire(s).socket.status = 'connected';
        // The provider relays a per-page close to onClose, socket still open.
        (
          s.provider as unknown as {
            configuration: { onClose(p: { event: { code: number; reason: string } }): void };
          }
        ).configuration.onClose({ event: { code: 1000, reason: 'unavailable' } });
        vi.advanceTimersByTime(RECONNECT_SPREAD_MS);
        expect(sent).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('back online: connects after a random part of the spread only, not the backoff', () => {
      const s = open(() => 0.5);
      wire(s).handshakeFailures = 5; // the backoff would be 15–30 s
      wire(s).socket.status = 'disconnected';
      const connect = vi
        .spyOn(wire(s).socket as unknown as { connect(): Promise<void> }, 'connect')
        .mockResolvedValue(undefined);
      window.dispatchEvent(new Event('online'));
      expect(connect).toHaveBeenCalledTimes(1);
      expect(wire(s).socket.configuration.initialDelay).toBe(0.5 * RECONNECT_SPREAD_MS);
    });

    it('many pages refused together retry spread out, not in step', () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        let seed = 7;
        const random = () => (seed = (seed * 16_807) % 2_147_483_647) / 2_147_483_647;
        const at: number[] = [];
        for (let i = 0; i < 50; i++) {
          const s = open(random);
          wire(s).socket.status = 'connected';
          vi.spyOn(s.provider, 'sendToken').mockImplementation(async () => {
            at.push(Date.now());
          });
          inner(s).onRefused('unavailable');
        }
        const start = Date.now();
        vi.advanceTimersByTime(2 * RECONNECT_SPREAD_MS);
        expect(at).toHaveLength(50);
        const offsets = at.map((t) => t - start);
        // Between 1× and 2× the spread (attempt 1), and not bunched: no 100 ms holds more than 10.
        expect(Math.min(...offsets)).toBeGreaterThanOrEqual(RECONNECT_SPREAD_MS);
        const buckets = new Map<number, number>();
        for (const o of offsets)
          buckets.set(Math.floor(o / 100), (buckets.get(Math.floor(o / 100)) ?? 0) + 1);
        expect(Math.max(...buckets.values())).toBeLessThanOrEqual(10);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not retry an "unavailable" handshake once stopped, or once the socket itself dropped', () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const s = open(() => 0);
        const sent = vi.spyOn(s.provider, 'sendToken').mockResolvedValue(undefined);
        inner(s).onRefused('unavailable'); // socket not connected: its reconnect sends the token
        vi.advanceTimersByTime(10 * RECONNECT_SPREAD_MS);
        expect(sent).not.toHaveBeenCalled();

        wire(s).socket.status = 'connected';
        (s as unknown as { refusalCounted: boolean }).refusalCounted = false;
        inner(s).onRefused('unavailable');
        inner(s).onRefused('access-revoked'); // stops for good before the retry fires
        vi.advanceTimersByTime(100 * RECONNECT_SPREAD_MS);
        expect(sent).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it.each(['access-revoked', 'not-found', 'document-deleted'])(
    'stops for good when the server closes the page (%s)',
    async (reason) => {
      const s = open();
      await vi.waitFor(() => expect(SilentSocket.all).toHaveLength(1));
      inner(s).onRefused(reason);
      expect(s.getSnapshot()).toMatchObject({
        status: 'lost-access',
        closed: reason,
        readOnly: true,
      });
      expect(inner(s).socket.shouldConnect).toBe(false);
      s.watchConnecting(Date.now());
      s.watchConnecting(Date.now() + CONNECT_TIMEOUT_MS * 2); // no watchdog reconnect either
      await new Promise((r) => setTimeout(r, 50));
      expect(SilentSocket.all).toHaveLength(1);
    },
  );

  it('refreshes the token after an authentication refusal, and gives up after repeated ones', async () => {
    auth.refresh.mockResolvedValue({ accessToken: 'access-2' });
    const s = open();
    inner(s).onRefused('token-expired');
    await inner(s).token();
    expect(auth.refresh).toHaveBeenCalledTimes(1);
    expect(s.getSnapshot().status).not.toBe('signed-out');

    // Several close notices for the same socket count once.
    inner(s).onRefused('unauthenticated');
    inner(s).onRefused('unauthenticated');
    expect(s.getSnapshot().status).not.toBe('signed-out');
    for (let i = 0; i < 4; i++) {
      (s as unknown as { refusalCounted: boolean }).refusalCounted = false; // a new socket each time
      inner(s).onRefused('unauthenticated');
    }
    expect(s.getSnapshot().status).toBe('signed-out');
  });

  it('sends a fresh token again on the same socket after the server closes the page for authentication', async () => {
    auth.refresh.mockResolvedValue({ accessToken: 'access-2' });
    const s = open();
    // The server ends one page with a message; the shared socket stays open.
    (inner(s).socket as unknown as { status: string }).status = 'connected';
    const sent = vi.spyOn(s.provider, 'sendToken').mockImplementation(async () => {
      await inner(s).token(); // what the provider does: ask the session for its token
    });
    // Then the sync step: the server's close dropped the document (M6 review).
    const synced = vi.spyOn(s.provider, 'startSync').mockReturnValue(undefined);
    inner(s).onRefused('unauthenticated');
    inner(s).onRefused('unauthenticated'); // the same refusal as close + auth failure: once
    await vi.waitFor(() => expect(synced).toHaveBeenCalledTimes(1), { timeout: 2000 });
    expect(sent).toHaveBeenCalledTimes(1);
    expect(auth.refresh).toHaveBeenCalledTimes(1); // refreshed before sending
    expect(s.getSnapshot().status).not.toBe('signed-out');
  });

  it('is signed out when the server closes the page and the session is gone (signed out elsewhere, password changed)', async () => {
    auth.refresh.mockResolvedValue(null);
    const s = open();
    (inner(s).socket as unknown as { status: string }).status = 'connected';
    vi.spyOn(s.provider, 'sendToken').mockImplementation(async () => {
      await inner(s).token();
    });
    inner(s).onRefused('unauthenticated');
    await vi.waitFor(() => expect(s.getSnapshot().status).toBe('signed-out'), { timeout: 2000 });
  });

  it('does not re-send the token once stopped, or when the socket itself dropped', async () => {
    const s = open();
    const sent = vi.spyOn(s.provider, 'sendToken').mockResolvedValue(undefined);
    inner(s).onRefused('unauthenticated'); // socket not connected: its reconnect sends the token
    await new Promise((r) => setTimeout(r, 700));
    expect(sent).not.toHaveBeenCalled();

    (inner(s).socket as unknown as { status: string }).status = 'connected';
    (s as unknown as { refusalCounted: boolean }).refusalCounted = false;
    inner(s).onRefused('unauthenticated');
    inner(s).onRefused('access-revoked'); // stops for good before the retry fires
    await new Promise((r) => setTimeout(r, 1200));
    expect(sent).not.toHaveBeenCalled();
  });

  it('is signed out when the session cannot be refreshed', async () => {
    auth.refresh.mockResolvedValue(null);
    auth.token = { token: 'old', expiresAt: Date.now() + 10_000 }; // expiring soon
    const s = open();
    await inner(s).token();
    expect(s.getSnapshot().status).toBe('signed-out');
  });

  it('reports a too-large refusal as not saveable, without retrying', () => {
    const s = open();
    inner(s).onRefused('too-large');
    expect(s.getSnapshot()).toMatchObject({ status: 'cannot-save', why: 'too-large' });
    expect(inner(s).socket.shouldConnect).toBe(false);
  });

  it('reports a change refused by the content rules as not saveable, without retrying', () => {
    const s = open();
    inner(s).onRefused('invalid-content');
    expect(s.getSnapshot()).toMatchObject({ status: 'cannot-save', why: 'invalid-content' });
    expect(inner(s).socket.shouldConnect).toBe(false);
  });

  it('counts local changes as unsaved until a persisted acknowledgement covers them', () => {
    const s = open();
    const doc = inner(s).doc;
    doc.getXmlFragment('default').insert(0, [new Y.XmlText('hi')]);
    expect(s.getSnapshot().pending).toBe(1);

    const server = new Y.Doc({ gc: false });
    Y.applyUpdate(server, Y.encodeStateAsUpdate(doc));
    const snapshot = btoa(String.fromCharCode(...Y.encodeSnapshot(Y.snapshot(server))));
    inner(s).onStateless('not json');
    inner(s).onStateless(JSON.stringify({ type: 'persisted', snapshot: 42 }));
    expect(s.getSnapshot().pending).toBe(1);
    inner(s).onStateless(JSON.stringify({ type: 'persisted', snapshot }));
    expect(s.getSnapshot().pending).toBe(0);
  });

  it("neutralises a peer cursor the editor can't decode, so other people's changes still arrive", async () => {
    const s = open();
    const doc = inner(s).doc;
    const editor = new Editor({
      element: document.body.appendChild(document.createElement('div')),
      extensions: [
        ...documentExtensions(),
        Collaboration.configure({ document: doc, field: 'default' }),
        CollaborationCaret.configure({ provider: s.provider, user: { id: 'u1' } }),
      ],
    });
    try {
      editor.commands.insertContent('mine');
      const colleague = new Y.Doc();
      Y.applyUpdate(colleague, Y.encodeStateAsUpdate(doc));

      // A peer (a reader would do) publishes a cursor no editor can decode.
      const peerDoc = new Y.Doc();
      const peer = new Awareness(peerDoc);
      peer.setLocalState({ user: { id: 'mallory' }, cursor: { anchor: null, head: null } });
      applyAwarenessUpdate(
        s.provider.awareness!,
        encodeAwarenessUpdate(peer, [peerDoc.clientID]),
        'remote',
      );
      expect(s.provider.awareness!.getStates().get(peerDoc.clientID)?.cursor).toBeNull();

      // A colleague's paragraph arrives (as the provider applies it), then I type.
      const p = new Y.XmlElement('paragraph');
      p.insert(0, [new Y.XmlText('theirs')]);
      colleague.getXmlFragment('default').push([p]);
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(colleague, Y.encodeStateVector(doc)), s.provider);
      expect(editor.getText()).toContain('theirs');
      editor.commands.insertContentAt(1, 'X');
      expect(doc.getXmlFragment('default').toString()).toContain('theirs');
    } finally {
      editor.destroy();
    }
  });

  describe('unsaved changes', () => {
    /** Types as the editor does: a paragraph with text (top-level text is never written). */
    const type = (s: CollabSession, text = 'hi') => {
      const p = new Y.XmlElement('paragraph');
      p.insert(0, [new Y.XmlText(text)]);
      inner(s).doc.getXmlFragment('default').insert(0, [p]);
    };
    const ack = (s: CollabSession) => {
      const server = new Y.Doc({ gc: false });
      Y.applyUpdate(server, Y.encodeStateAsUpdate(inner(s).doc));
      inner(s).onStateless(
        JSON.stringify({
          type: 'persisted',
          snapshot: btoa(String.fromCharCode(...Y.encodeSnapshot(Y.snapshot(server)))),
        }),
      );
    };
    const internals = (s: CollabSession) =>
      s as unknown as { loaded: boolean; readOnly: boolean; update(): void };

    it('closing a page with nothing pending ends its connection at once', async () => {
      const s = open();
      await vi.waitFor(() => expect(SilentSocket.all).toHaveLength(1));
      s.release();
      expect(inner(s).socket.shouldConnect).toBe(false);
      expect(hasUnsavedChanges()).toBe(false);
    });

    it('closing a page with changes on their way keeps them going until the server confirms them', async () => {
      const s = open();
      await vi.waitFor(() => expect(SilentSocket.all).toHaveLength(1));
      s.provider.awareness!.setLocalStateField('cursor', null);
      type(s);
      expect(hasUnsavedChanges()).toBe(true);

      s.release(); // e.g. offline, then a click on another page in the sidebar
      expect(inner(s).socket.shouldConnect).toBe(true); // still connected / reconnecting
      expect(hasUnsavedChanges()).toBe(true); // sign-out still warns
      expect(s.provider.awareness!.getLocalState()).toBeNull(); // no longer shown as present

      ack(s);
      await vi.waitFor(() => expect(inner(s).socket.shouldConnect).toBe(false));
      expect(hasUnsavedChanges()).toBe(false);
    });

    it("doesn't count changes that can never be saved, and lets their page go", async () => {
      const s = open();
      type(s);
      inner(s).onRefused('access-revoked');
      expect(s.getSnapshot().pending).toBe(1); // shown as lost on the page
      expect(hasUnsavedChanges()).toBe(false);
      s.release();
      expect(inner(s).socket.shouldConnect).toBe(false);
    });

    it('shows changes made before a downgrade to view only as not saved, not as saving', () => {
      const s = open();
      const i = internals(s);
      i.loaded = true;
      i.readOnly = false;
      type(s);
      i.update();
      expect(s.getSnapshot().status).toBe('connecting');
      expect(hasUnsavedChanges()).toBe(true);
      inner(s).onStateless(JSON.stringify({ type: 'access', access: 'VIEW', readOnly: true }));
      expect(s.getSnapshot()).toMatchObject({
        status: 'cannot-save',
        why: 'read-only',
        pending: 1,
      });
      expect(hasUnsavedChanges()).toBe(false);
    });
  });
});
