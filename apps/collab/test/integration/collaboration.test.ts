import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { DocumentStore } from '../../src/persistence/store.js';
import { sleep, TestClient, waitFor, contentString, contentText } from '../support/client.js';
import { admin, COLLAB_URL, fixture, newId, updateRows, type Fixture } from '../support/db.js';
import { FakeBackend } from '../support/fake-backend.js';
import { startCollab, type Started } from '../support/harness.js';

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

async function start(env: Record<string, string> = {}): Promise<Started> {
  const s = await startCollab(backend, env);
  running.push(s);
  return s;
}

async function join(
  s: Started,
  f: Fixture,
  access: 'VIEW' | 'COMMENT' | 'EDIT' = 'EDIT',
  userId = newId(),
  doc?: Y.Doc,
): Promise<TestClient> {
  backend.document(f.workspaceId, f.documentId);
  backend.setAccess(userId, f.documentId, access);
  const c = await TestClient.open(
    s.url,
    s.room(f.workspaceId, f.documentId),
    backend.token(userId),
    doc,
  );
  clients.push(c);
  expect(c.state).toBe('authenticated');
  return c;
}

async function storedText(documentId: string): Promise<string> {
  const pool = new pg.Pool({ connectionString: COLLAB_URL, max: 1 });
  try {
    const stored = await new DocumentStore(pool).load(documentId);
    const doc = new Y.Doc();
    for (const u of stored.updates) Y.applyUpdate(doc, u);
    return contentString(doc);
  } finally {
    await pool.end();
  }
}

function serverText(s: Started, f: Fixture): string | undefined {
  const d = s.app.server.hocuspocus.documents.get(s.room(f.workspaceId, f.documentId));
  return d ? contentString(d) : undefined;
}

describe('collaboration', () => {
  it('converges when several editors type at the same place at the same time, and stores the result', async () => {
    const f = await fixture();
    const s = await start();
    const writers = await Promise.all([0, 1, 2, 3, 4].map(() => join(s, f)));
    // Everyone types 20 times at position 0, interleaved, without waiting for each other.
    for (let round = 0; round < 20; round++) {
      writers.forEach((w, i) => w.type(String.fromCharCode(97 + i)));
      if (round % 5 === 0) await sleep(5);
    }
    const expectedLength = 5 * 20;
    await waitFor(
      () => writers.every((w) => w.text().length === expectedLength),
      10_000,
      'all updates everywhere',
    );
    const text = writers[0]!.text();
    for (const w of writers) expect(w.text()).toBe(text);
    expect(serverText(s, f)).toBe(text);
    for (const w of writers) await w.waitPersisted();
    expect(await storedText(f.documentId)).toBe(text);
  });

  it('merges edits made while disconnected when the client reconnects', async () => {
    const f = await fixture();
    const s = await start();
    const a = await join(s, f);
    const b = await join(s, f);
    a.type('shared ');
    await b.waitText('shared ');

    await b.disconnect();
    b.type('offline-b ', 7); // while away
    a.type('online-a ', 7);
    await a.waitPersisted();

    const back = new TestClient(b.url, b.name, b.token, b.doc, b.unacked);
    clients.push(back);
    await back.connect();
    await waitFor(
      () => a.text() === back.text() && a.text().length === 'shared online-a offline-b '.length,
    );
    await back.waitPersisted();
    expect(await storedText(f.documentId)).toBe(a.text());
    expect(a.text()).toContain('offline-b ');
    expect(a.text()).toContain('online-a ');
  });

  it('drops document updates from VIEW and COMMENT connections, server side', async () => {
    const f = await fixture();
    const s = await start();
    const editor = await join(s, f, 'EDIT');
    editor.type('original');
    await editor.waitPersisted();
    const rows = await updateRows(f.documentId);

    for (const level of ['VIEW', 'COMMENT'] as const) {
      const reader = await join(s, f, level);
      expect(reader.scope).toBe('readonly');
      await reader.waitText('original');
      const refusalsBefore = reader.syncStatus.filter((x) => !x).length;
      reader.type(`${level} was here `); // a modified client would send this anyway
      await waitFor(
        () => reader.syncStatus.filter((x) => !x).length > refusalsBefore,
        5_000,
        'refusal',
      );
      await sleep(300);
      expect(serverText(s, f)).toBe('original');
      expect(editor.text()).toBe('original');
      // Still a reader: edits by others keep arriving (its own refused text stays only in its copy).
      editor.type('!', editor.text().length);
      await waitFor(() => reader.text().endsWith('original!'), 5_000, 'edit reaches reader');
      contentText(editor.doc).delete(editor.text().length - 1, 1);
      await editor.waitPersisted();
    }
    expect(await storedText(f.documentId)).toBe('original');
    expect(await updateRows(f.documentId)).toBeGreaterThan(rows);
  });

  it('closes a connection that sends an update over the size limit, without applying it', async () => {
    const f = await fixture();
    const s = await start({ COLLAB_MAX_UPDATE_BYTES: '2048' });
    const a = await join(s, f);
    a.type('small');
    await a.waitPersisted();
    const big = new Y.Doc();
    contentText(big).insert(0, 'x'.repeat(4096));
    a.sendUpdate(Y.encodeStateAsUpdate(big));
    expect(await a.waitClosed()).toBe('too-large');
    await sleep(200);
    expect(serverText(s, f) ?? (await storedText(f.documentId))).toBe('small');
    expect(await storedText(f.documentId)).toBe('small');
  });

  it('refuses to grow a document past the document size limit', async () => {
    const f = await fixture();
    const s = await start({ COLLAB_MAX_DOCUMENT_BYTES: '3000', COLLAB_MAX_UPDATE_BYTES: '2048' });
    const a = await join(s, f);
    let typed = '';
    for (let i = 0; i < 10 && a.state === 'authenticated'; i++) {
      const chunk = `${i}`.repeat(500);
      a.type(chunk, typed.length);
      typed += chunk;
      await sleep(100);
    }
    expect(await a.waitClosed()).toBe('too-large');
    const stored = await storedText(f.documentId);
    expect(stored.length).toBeLessThan(typed.length);
    expect(typed.startsWith(stored)).toBe(true);
  });
});
