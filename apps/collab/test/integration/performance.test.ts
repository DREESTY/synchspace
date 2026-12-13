import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { contentText, TestClient, waitFor } from '../support/client.js';
import { admin, fixture, snapshotSeq, updateRows, type Fixture } from '../support/db.js';
import { FakeBackend } from '../support/fake-backend.js';
import { startCollab, type Started } from '../support/harness.js';

/**
 * Performance smoke tests (Phase 4 M9): not benchmarks, but guards against an order-of-magnitude
 * regression, with the measured times printed (`PERF …` lines) for PROGRESS.md. Limits are
 * generous on purpose (CI machines vary); the targets they guard are in the comments.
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

async function start(env: Record<string, string> = {}): Promise<Started> {
  const s = await startCollab(backend, env, { retryInitialMs: 100 });
  running.push(s);
  return s;
}

async function join(s: Started, f: Fixture, userId = f.userId): Promise<TestClient> {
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

/** Written straight to stdout: vitest's console capture would hide passing tests' output. */
const perf = (what: string, ms: number, extra = '') =>
  process.stdout.write(`PERF ${what}: ${ms.toFixed(0)} ms${extra ? ` (${extra})` : ''}\n`);

describe('performance smoke', () => {
  it('a 4.5 MB page (just under the 5 MiB limit) is stored, loaded and synced quickly', async () => {
    const f = await fixture();
    const s1 = await start();
    const writer = await join(s1, f);
    // Five updates of 900,000 characters: each under the 1 MiB update limit.
    const chunk = 'lorem ipsum '.repeat(75_000);
    let t = performance.now();
    for (let i = 0; i < 5; i++) {
      writer.type(chunk, contentText(writer.doc).length);
      await writer.waitPersisted(20_000);
    }
    perf('write and store 4.5 MB in 5 updates', performance.now() - t);
    expect(writer.text().length).toBe(5 * chunk.length);

    // Another person opens it on the same server (in memory).
    t = performance.now();
    const reader = await join(s1, f, (await fixture()).userId);
    const warm = performance.now() - t;
    expect(reader.text().length).toBe(5 * chunk.length);
    perf('open 4.5 MB page, server warm', warm);

    // A fresh server loads it from Postgres first.
    await writer.disconnect();
    await reader.disconnect();
    await s1.stop();
    running = running.filter((r) => r !== s1);
    const s2 = await start();
    t = performance.now();
    const cold = await join(s2, f);
    const coldMs = performance.now() - t;
    expect(cold.text().length).toBe(5 * chunk.length);
    perf('open 4.5 MB page, loaded from the database', coldMs);
    // Target: under 2 s on a developer machine.
    expect(warm).toBeLessThan(5_000);
    expect(coldMs).toBeLessThan(5_000);
  }, 120_000);

  it('2,000 small updates keep the stored log bounded by compaction', async () => {
    const f = await fixture();
    // Production thresholds (500 rows or 1 MiB); a short debounce so about 1,000 rows are written.
    const s = await start({
      COLLAB_PERSIST_DEBOUNCE_MS: '5',
      COLLAB_PERSIST_MAX_DEBOUNCE_MS: '20',
    });
    const a = await join(s, f);
    const t = performance.now();
    let expected = '';
    for (let i = 0; i < 2_000; i++) {
      const piece = `${i % 10}`;
      a.type(piece, expected.length);
      expected += piece;
      if (i % 2 === 1) await a.waitPersisted(10_000);
    }
    await a.waitPersisted(10_000);
    const ms = performance.now() - t;
    const rows = await updateRows(f.documentId);
    perf(
      '2,000 updates typed and stored',
      ms,
      `${rows} log rows, ${s.app.metrics.compactions} compactions`,
    );
    expect(a.text()).toBe(expected);
    // Bounded: never more than the threshold plus the batch being stored.
    expect(rows).toBeLessThanOrEqual(501);
    const fresh = await join(s, f, (await fixture()).userId);
    expect(fresh.text()).toBe(expected);
    expect(s.app.metrics.compactions).toBeGreaterThanOrEqual(1);
    expect(await snapshotSeq(f.documentId)).not.toBeNull();
    expect(ms).toBeLessThan(60_000);
  }, 120_000);

  it('20 people typing at once converge, and the stored state matches', async () => {
    const f = await fixture();
    const s = await start();
    const people: TestClient[] = [];
    for (let i = 0; i < 20; i++) people.push(await join(s, f, (await fixture()).userId));
    const t = performance.now();
    for (let round = 0; round < 25; round++) {
      for (const [i, p] of people.entries()) p.type(`${String.fromCharCode(97 + i)}`, 0);
    }
    await waitFor(
      () => people.every((p) => p.text().length === 500 && p.text() === people[0]!.text()),
      30_000,
      'convergence',
    );
    const converged = performance.now() - t;
    for (const p of people) await p.waitPersisted(15_000);
    perf('20 writers × 25 edits converge', converged, 'every client sees the same 500 characters');
    const check = await join(s, f, (await fixture()).userId);
    expect(check.text()).toBe(people[0]!.text());
    expect(converged).toBeLessThan(15_000);
  }, 120_000);
});
