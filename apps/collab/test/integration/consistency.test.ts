import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { DocumentStore } from '../../src/persistence/store.js';
import { contentString, sleep, TestClient, waitFor } from '../support/client.js';
import { admin, COLLAB_URL, fixture, snapshotSeq, type Fixture } from '../support/db.js';
import { FakeBackend } from '../support/fake-backend.js';
import { startCollab, type Started } from '../support/harness.js';

/**
 * Consistency under retries and reconnects (Phase 4 M9): an update that arrives more than once
 * is applied once; edits made offline merge into a document that was compacted, or whose server
 * restarted, in the meantime; and what is stored always loads back to what clients see.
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
  backend.down = false;
});

async function start(env: Record<string, string> = {}): Promise<Started> {
  const s = await startCollab(backend, env, { retryInitialMs: 100 });
  running.push(s);
  return s;
}

async function editor(s: Started, f: Fixture, userId = f.userId): Promise<TestClient> {
  backend.document(f.workspaceId, f.documentId);
  backend.setAccess(userId, f.documentId, 'EDIT');
  const c = await TestClient.open(
    s.url,
    s.room(f.workspaceId, f.documentId),
    backend.token(userId),
  );
  clients.push(c);
  expect(c.state).toBe('authenticated');
  return c;
}

/** The same person coming back with the document and the unacknowledged updates they kept. */
async function reconnect(s: Started, f: Fixture, away: TestClient): Promise<TestClient> {
  const c = new TestClient(
    s.url,
    s.room(f.workspaceId, f.documentId),
    away.token,
    away.doc,
    away.unacked,
  );
  clients.push(c);
  await c.connect();
  return c;
}

async function stored(documentId: string): Promise<{ text: string; rows: number }> {
  const pool = new pg.Pool({ connectionString: COLLAB_URL, max: 1 });
  try {
    const s = await new DocumentStore(pool).load(documentId);
    const doc = new Y.Doc();
    for (const u of s.updates) Y.applyUpdate(doc, u);
    return { text: contentString(doc), rows: s.updates.length };
  } finally {
    await pool.end();
  }
}

describe('consistency under retries and reconnects', () => {
  it('applies an update delivered several times once, and stores it once in effect', async () => {
    const f = await fixture();
    const s = await start();
    const a = await editor(s, f);
    const b = await editor(s, f);
    a.type('hello');
    await a.waitPersisted();
    await b.waitText('hello');

    // The same bytes again, as an update and as a sync step 2 (a resend after a lost ack).
    const update = Y.encodeStateAsUpdate(a.doc);
    a.sendUpdate(update);
    a.sendSyncStep2(update);
    a.sendUpdate(update);
    await sleep(300);
    expect(b.text()).toBe('hello');
    expect(a.authenticated).toBe(true);

    // A reconnect that resends everything it ever sent.
    await a.disconnect();
    const back = new TestClient(a.url, a.name, a.token, a.doc, [update, update]);
    clients.push(back);
    await back.connect();
    await back.waitPersisted();
    await sleep(200);
    expect(b.text()).toBe('hello');
    expect((await stored(f.documentId)).text).toBe('hello');
  });

  it('merges offline edits into a document that was compacted while they were away', async () => {
    const f = await fixture();
    const s = await start({ COLLAB_COMPACT_AFTER_UPDATES: '5' });
    const a = await editor(s, f);
    const b = await editor(s, f, (await fixture()).userId);
    a.type('base ');
    await b.waitText('base ');

    await b.disconnect();
    b.type('offline ', 5);
    for (let i = 0; i < 12; i++) {
      a.type(`${i}`, 0);
      await a.waitPersisted();
    }
    await waitFor(() => s.app.metrics.compactions >= 1, 5_000, 'a compaction');
    expect(await snapshotSeq(f.documentId)).not.toBeNull();

    const back = await reconnect(s, f, b);
    await waitFor(() => back.text() === a.text() && a.text().includes('offline '), 5_000, 'merge');
    await back.waitPersisted();
    expect((await stored(f.documentId)).text).toBe(a.text());
  });

  it('merges offline edits after the server restarted, and a fresh server loads the same state', async () => {
    const f = await fixture();
    const s1 = await start({ COLLAB_COMPACT_AFTER_UPDATES: '5' });
    const a = await editor(s1, f);
    const b = await editor(s1, f, (await fixture()).userId);
    a.type('start ');
    await b.waitText('start ');
    await b.disconnect();
    b.type('from-b ', 6);
    for (let i = 0; i < 7; i++) {
      a.type(`a${i} `, 0);
      await a.waitPersisted();
    }
    await a.disconnect();
    await s1.stop();
    running = running.filter((r) => r !== s1);

    // Both come back to a new server instance: one with offline edits, one with none.
    const s2 = await start({ COLLAB_COMPACT_AFTER_UPDATES: '5' });
    const backB = await reconnect(s2, f, b);
    const backA = await reconnect(s2, f, a);
    await waitFor(() => backA.text() === backB.text() && backA.text().includes('from-b '), 5_000);
    await backB.waitPersisted();
    const expected = backA.text();
    expect(expected).toContain('a6 ');

    await backA.disconnect();
    await backB.disconnect();
    await s2.stop();
    running = running.filter((r) => r !== s2);
    expect((await stored(f.documentId)).text).toBe(expected);
    const s3 = await start();
    const fresh = await editor(s3, f);
    expect(fresh.text()).toBe(expected);
  });

  it('refuses offline edits to a page whose access ended while away, and stores none of them', async () => {
    const f = await fixture();
    const s = await start();
    const owner = await editor(s, f);
    const otherUser = (await fixture()).userId;
    const b = await editor(s, f, otherUser);
    owner.type('kept');
    await b.waitText('kept');

    await b.disconnect();
    b.type('should not land ', 0);
    backend.setAccess(otherUser, f.documentId, null);
    const back = new TestClient(b.url, b.name, b.token, b.doc, b.unacked);
    clients.push(back);
    await back.connect();
    expect(back.authenticated).toBe(false);
    await sleep(300);
    expect(owner.text()).toBe('kept');
    expect((await stored(f.documentId)).text).toBe('kept');
  });
});
