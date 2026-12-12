import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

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

import { CONNECT_TIMEOUT_MS, CollabSession } from './session';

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

  it('is signed out when the session cannot be refreshed', async () => {
    auth.refresh.mockResolvedValue(null);
    auth.token = { token: 'old', expiresAt: Date.now() + 10_000 }; // expiring soon
    const s = open();
    await inner(s).token();
    expect(s.getSnapshot().status).toBe('signed-out');
  });

  it('reports a too-large refusal as an error, without retrying', () => {
    const s = open();
    inner(s).onRefused('too-large');
    expect(s.getSnapshot().status).toBe('error');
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
});
