import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { MAX_CLIENTS_PER_CONNECTION } from '../../src/extensions/presence.js';
import { sleep, TestClient } from '../support/client.js';
import { admin, fixture, newId, type Fixture } from '../support/db.js';
import { FakeBackend } from '../support/fake-backend.js';
import { startCollab, type Started } from '../support/harness.js';

/**
 * Presence (awareness) is stamped by the server: the user id other people see is the connection's
 * verified one, a client id can't be hijacked, and only `user` (id, colour) and `cursor` travel.
 */
const backend = new FakeBackend();
let running: Started[] = [];
let clients: TestClient[] = [];

beforeAll(() => backend.start());
afterAll(async () => {
  await backend.stop();
  await admin.end();
});
afterEach(async () => {
  for (const c of clients) await c.disconnect().catch(() => {});
  for (const s of running) await s.stop().catch(() => {});
  clients = [];
  running = [];
});

async function start(): Promise<Started> {
  const s = await startCollab(backend);
  running.push(s);
  return s;
}

async function join(
  s: Started,
  f: Fixture,
  userId: string,
  access: 'VIEW' | 'COMMENT' | 'EDIT' = 'EDIT',
): Promise<TestClient> {
  backend.document(f.workspaceId, f.documentId);
  backend.setAccess(userId, f.documentId, access);
  const c = await TestClient.open(
    s.url,
    s.room(f.workspaceId, f.documentId),
    backend.token(userId),
  );
  clients.push(c);
  expect(c.state).toBe('authenticated');
  return c;
}

const cursor = {
  anchor: { type: null, tname: 'default', item: null, assoc: 0 },
  head: { type: null, tname: 'default', item: null, assoc: 0 },
};

describe('presence', () => {
  it('stamps the verified user id over whatever the client claims, and keeps only user and cursor', async () => {
    const f = await fixture();
    const s = await start();
    const alice = newId();
    const bob = newId();
    const a = await join(s, f, alice);
    const b = await join(s, f, bob);

    a.sendPresence([
      {
        clock: 1,
        state: {
          user: {
            id: bob,
            name: 'Bob (not really)',
            color: '#ff0000',
            avatar: 'https://evil.example/x.png',
          },
          cursor,
          html: '<img src=x onerror=alert(1)>',
        },
      },
    ]);
    await b.waitPresence((p) => p.has(a.doc.clientID), 'alice presence');
    expect(b.presence.get(a.doc.clientID)).toEqual({
      user: { id: alice, color: '#ff0000' },
      cursor,
    });
  });

  it('drops a colour that is not a plain hex colour and a cursor of the wrong shape', async () => {
    const f = await fixture();
    const s = await start();
    const a = await join(s, f, newId());
    const b = await join(s, f, newId());
    a.sendPresence([
      { clock: 1, state: { user: { color: 'red; background:url(x)' }, cursor: { evil: true } } },
    ]);
    await b.waitPresence((p) => p.has(a.doc.clientID), 'alice presence');
    const seen = b.presence.get(a.doc.clientID) as { user: Record<string, unknown> };
    expect(seen.user.color).toBeUndefined();
    expect(seen).not.toHaveProperty('cursor');
  });

  it("a client can't overwrite or remove another connection's presence", async () => {
    const f = await fixture();
    const s = await start();
    const alice = newId();
    const a = await join(s, f, alice);
    const m = await join(s, f, newId()); // mallory
    const watcher = await join(s, f, newId(), 'VIEW');

    a.sendPresence([{ clock: 1, state: { user: { color: '#00aa00' }, cursor: null } }]);
    await watcher.waitPresence((p) => p.has(a.doc.clientID), 'alice presence');

    // Mallory sends a state, then a removal, under Alice's client id.
    m.sendPresence([
      { clientId: a.doc.clientID, clock: 5, state: { user: { color: '#000000' }, cursor: null } },
    ]);
    m.sendPresence([{ clientId: a.doc.clientID, clock: 6, state: null }]);
    // Her own presence still goes through, so the messages above were processed and dropped.
    m.sendPresence([{ clock: 1, state: { user: {}, cursor: null } }]);
    await watcher.waitPresence((p) => p.has(m.doc.clientID), 'mallory presence');
    await sleep(100);
    expect(watcher.presence.get(a.doc.clientID)).toEqual({
      user: { id: alice, color: '#00aa00' },
      cursor: null,
    });
  });

  it('readers are present too, and leaving removes the presence', async () => {
    const f = await fixture();
    const s = await start();
    const editor = await join(s, f, newId());
    const viewerId = newId();
    const viewer = await join(s, f, viewerId, 'VIEW');
    viewer.sendPresence([{ clock: 1, state: { user: {}, cursor: null } }]);
    await editor.waitPresence(
      (p) =>
        (p.get(viewer.doc.clientID) as { user?: { id?: string } } | null)?.user?.id === viewerId,
      'viewer presence',
    );
    await viewer.disconnect();
    await editor.waitPresence((p) => p.get(viewer.doc.clientID) === null, 'viewer removal');
  });

  it('drops cursors other editors could not decode, and keeps a real one', async () => {
    const f = await fixture();
    const s = await start();
    const a = await join(s, f, newId(), 'VIEW'); // any reader can publish presence
    const b = await join(s, f, newId());
    const bad = [
      { anchor: null, head: null },
      { anchor: { type: { client: 'x', clock: 'y' } }, head: {} },
      { anchor: { item: { client: 1, clock: -1 } }, head: {} },
      { anchor: {}, head: {}, extra: 1 },
    ];
    let clock = 1;
    for (const c of bad) {
      a.sendPresence([{ clock: clock++, state: { user: {}, cursor: c } }]);
      await b.waitPresence((p) => p.has(a.doc.clientID), 'alice presence');
      await sleep(50);
      expect(b.presence.get(a.doc.clientID)).not.toHaveProperty('cursor');
    }
    const real = {
      anchor: { item: { client: 7, clock: 3 }, assoc: 0 },
      head: { tname: 'default' },
    };
    a.sendPresence([{ clock: clock++, state: { user: {}, cursor: real } }]);
    await b.waitPresence(
      (p) => (p.get(a.doc.clientID) as { cursor?: unknown } | null)?.cursor !== undefined,
      'real cursor',
    );
    expect((b.presence.get(a.doc.clientID) as { cursor: unknown }).cursor).toEqual(real);
  });

  it('caps how many presences one connection can show', async () => {
    const f = await fixture();
    const s = await start();
    const m = await join(s, f, newId());
    const watcher = await join(s, f, newId(), 'VIEW');
    const ids = Array.from({ length: MAX_CLIENTS_PER_CONNECTION + 6 }, (_, i) => 900_000 + i);
    m.sendPresence(
      ids.map((clientId) => ({ clientId, clock: 1, state: { user: {}, cursor: null } })),
    );
    await watcher.waitPresence((p) => p.has(ids[0]!), 'first flood presence');
    await sleep(100);
    expect(ids.filter((id) => watcher.presence.has(id))).toHaveLength(MAX_CLIENTS_PER_CONNECTION);
  });
});
