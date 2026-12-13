import { Editor } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import CollaborationCaret from '@tiptap/extension-collaboration-caret';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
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
function open(): CollabSession {
  const s = new CollabSession({
    workspaceId: 'w1',
    documentId: 'd1',
    userId: 'u1',
    color: '#e11d48',
    url: 'ws://collab.test',
    WebSocketPolyfill: SilentSocket,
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
    // A fresh attempt after the usual backoff (1 s, with jitter).
    await vi.waitFor(() => expect(SilentSocket.all).toHaveLength(2), { timeout: 5000 });
    expect(SilentSocket.all[0]!.closed).toBe(true);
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
    inner(s).onRefused('unauthenticated');
    inner(s).onRefused('unauthenticated'); // the same refusal as close + auth failure: once
    await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(1), { timeout: 2000 });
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
