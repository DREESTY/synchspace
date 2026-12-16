import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import type { FanoutHealth } from '../../src/fanout/fanout.js';
import { DocumentStore } from '../../src/persistence/store.js';
import { contentString, sleep, TestClient, waitFor } from '../support/client.js';
import { admin, COLLAB_URL, fixture, newId, type Fixture } from '../support/db.js';
import { FakeBackend } from '../support/fake-backend.js';
import { startCollab, type Started } from '../support/harness.js';
import { spawnCollab, type CollabProcess } from '../support/process.js';
import { RedisProxy } from '../support/redis-proxy.js';

/**
 * Failure recovery and resilience (Phase 5 M4; spec §18). Real collab servers, real Postgres and
 * Redis, real WebSocket clients. Crashes are real: an instance runs in its own process and is
 * killed (SIGKILL / TerminateProcess), with proxies in front of its Redis or Postgres to stop it
 * at a chosen point of the save/publish lifecycle.
 *
 * What every test checks, in the words of the guarantee (§18.1): every edit a client saw
 * acknowledged ("Saved") is in the database afterwards, and once failures end, every instance
 * still holding the document converges to the same content, which the database also holds.
 */

const backend = new FakeBackend();
let running: Started[] = [];
let processes: CollabProcess[] = [];
let clients: TestClient[] = [];
const proxies: RedisProxy[] = [];

beforeAll(() => backend.start());
afterAll(async () => {
  await backend.stop();
  await admin.end();
});
afterEach(async () => {
  for (const c of clients) await c.disconnect().catch(() => {});
  for (const s of running) await s.stop().catch(() => {});
  for (const p of processes) await p.kill().catch(() => {});
  for (const p of proxies.splice(0)) await p.stop().catch(() => {});
  clients = [];
  running = [];
  processes = [];
  backend.down = false;
});

const FANOUT = {
  COLLAB_FANOUT: 'on',
  COLLAB_FANOUT_REMOTE_STORE_DELAY_MS: '0',
  COLLAB_FANOUT_INITIAL_SYNC_MS: '1000',
};

async function start(env: Record<string, string> = {}): Promise<Started> {
  const s = await startCollab(backend, { ...FANOUT, ...env }, { retryInitialMs: 100 });
  running.push(s);
  return s;
}

async function spawn(env: Record<string, string> = {}): Promise<CollabProcess> {
  const p = await spawnCollab(backend, env);
  processes.push(p);
  return p;
}

async function proxy(port = 6379): Promise<RedisProxy> {
  const p = new RedisProxy('127.0.0.1', port);
  await p.start();
  proxies.push(p);
  return p;
}

/** The collab database URL, through a proxy on `port`. */
function dbVia(port: number): string {
  const u = new URL(COLLAB_URL);
  u.host = `127.0.0.1:${port}`;
  return u.toString();
}

type Server = { url: string; room: (w: string, d: string) => string };

async function editor(s: Server, f: Fixture, userId = newId()): Promise<TestClient> {
  backend.document(f.workspaceId, f.documentId);
  backend.setAccess(userId, f.documentId, 'EDIT');
  const c = await TestClient.open(
    s.url,
    s.room(f.workspaceId, f.documentId),
    backend.token(userId),
  );
  clients.push(c);
  expect(c.state).toBe('authenticated');
  await waitFor(() => c.synced, 10_000, 'initial sync');
  return c;
}

async function moveTo(c: TestClient, s: Server, f: Fixture): Promise<TestClient> {
  await c.disconnect().catch(() => {});
  const next = new TestClient(
    s.url,
    s.room(f.workspaceId, f.documentId),
    c.token,
    c.doc,
    c.unacked,
  );
  clients.push(next);
  await next.connect();
  await waitFor(() => next.synced, 10_000, 'synced after moving');
  return next;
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

async function rowCount(documentId: string): Promise<number> {
  const r = await admin.query<{ n: string }>(
    'SELECT count(*) AS n FROM document_updates WHERE document_id = $1',
    [documentId],
  );
  return Number(r.rows[0]!.n);
}

async function eventually(check: () => Promise<boolean>, timeoutMs: number, what: string) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

async function health(url: string): Promise<{ status: number; fanout: FanoutHealth }> {
  const res = await fetch(`${url.replace('ws://', 'http://')}/health`);
  const body = (await res.json()) as { fanout: FanoutHealth };
  return { status: res.status, fanout: body.fanout };
}

function serverText(s: Started, f: Fixture): string | undefined {
  const d = s.app.server.hocuspocus.documents.get(s.room(f.workspaceId, f.documentId));
  return d ? contentString(d) : undefined;
}

/**
 * Types `token` and returns a check telling, later, whether that edit was acknowledged
 * ("Saved") by the server the client was connected to.
 */
function typeTracked(c: TestClient, token: string): () => boolean {
  c.type(token, 0);
  const update = c.unacked[c.unacked.length - 1]!;
  return () => !c.unacked.includes(update);
}

describe('Redis failures (M4)', () => {
  it('Redis unavailable at startup: the instance starts, serves and stores; it joins the others once Redis is up', async () => {
    const f = await fixture();
    const redis = await proxy();
    redis.cut();
    const a = await start();
    const b = await start({ COLLAB_FANOUT_REDIS_URL: redis.url });
    expect((await health(b.url)).fanout.state).toBe('bus-down');
    expect((await health(b.url)).status).toBe(200);
    const ca = await editor(a, f);
    const cb = await editor(b, f);
    cb.type('from B while Redis was down ');
    await cb.waitPersisted();
    ca.type('from A ', 0);
    await ca.waitPersisted();
    await sleep(300);
    expect(ca.text()).not.toContain('from B');
    redis.restore();
    await waitFor(() => ca.text() === cb.text() && ca.text().includes('from B'), 20_000, 'joined');
    await waitFor(() => b.app.fanout!.health().state === 'ok', 10_000, 'B ok');
    await eventually(async () => (await storedText(f.documentId)) === ca.text(), 5_000, 'stored');
  }, 40_000);

  it('a prolonged outage (20 s) during active editing on both sides: nothing acknowledged is lost, all converge after', async () => {
    const f = await fixture();
    const redis = await proxy();
    const a = await start();
    const b = await start({ COLLAB_FANOUT_REDIS_URL: redis.url });
    const ca = await editor(a, f);
    const cb = await editor(b, f);
    ca.type('start ');
    await cb.waitText('start ');
    redis.cut();
    const acked: Array<[string, () => boolean]> = [];
    const end = Date.now() + 20_000;
    for (let i = 0; Date.now() < end; i++) {
      acked.push([`a${i} `, typeTracked(ca, `a${i} `)]);
      acked.push([`b${i} `, typeTracked(cb, `b${i} `)]);
      await sleep(400);
    }
    await ca.waitPersisted();
    await cb.waitPersisted();
    expect(acked.every(([, ok]) => ok())).toBe(true); // each instance stored its own
    const restoredAt = Date.now();
    redis.restore();
    await waitFor(() => ca.text() === cb.text(), 20_000, 'converged after the outage');
    console.log(
      `M4: 20 s outage, ${acked.length} edits on two instances, converged ${Date.now() - restoredAt} ms after Redis came back`,
    );
    const stored = await storedText(f.documentId);
    for (const [token] of acked) expect(stored).toContain(token);
    expect(serverText(a, f)).toBe(serverText(b, f));
  }, 60_000);

  it('a silent subscription loss (default settings) is noticed within seconds, not 15 s', async () => {
    const f = await fixture();
    const redis = await proxy();
    const a = await start();
    const b = await start({ COLLAB_FANOUT_REDIS_URL: redis.url });
    const ca = await editor(a, f);
    const cb = await editor(b, f);
    ca.type('in step ');
    await cb.waitText('in step ');
    await sleep(2_000); // idle: only heartbeats and probes
    const t0 = Date.now();
    redis.muteSubscribers(); // B's subscriptions receive nothing; nothing tells it
    await waitFor(() => b.app.fanout!.metrics.watchdogResets >= 1, 15_000, 'noticed');
    const took = Date.now() - t0;
    console.log(
      `M4 watchdog: a silent subscription loss noticed after ${took} ms (was up to ~15–20 s)`,
    );
    expect(took).toBeLessThan(8_000);
    ca.type('meanwhile ', 0);
    redis.restore();
    await waitFor(() => cb.text().includes('meanwhile'), 15_000, 'caught up');
  }, 40_000);

  it('health tells while an instance may lack peers’ updates (catching-up), and says ok only once it has them', async () => {
    const f = await fixture();
    const redis = await proxy();
    const a = await start();
    const b = await start({ COLLAB_FANOUT_REDIS_URL: redis.url });
    const ca = await editor(a, f);
    const cb = await editor(b, f);
    ca.type('x ');
    await cb.waitText('x ');
    redis.blackhole(); // B's publishes time out: its room is marked; health must not say ok
    cb.type('stuck on B ');
    await cb.waitPersisted();
    await waitFor(() => b.app.fanout!.metrics.publishFailures >= 1, 6_000, 'publish failed');
    expect(['catching-up', 'bus-down']).toContain((await health(b.url)).fanout.state);
    redis.restore();
    // Sampled until A has the edit: B must never say ok before that.
    const seen = new Set<string>();
    while (!ca.text().includes('stuck on B')) {
      seen.add((await health(b.url)).fanout.state);
      await sleep(50);
    }
    expect(seen.has('ok')).toBe(false);
    await eventually(async () => (await health(b.url)).fanout.state === 'ok', 20_000, 'B ok');
  }, 40_000);
});

describe('instance crashes (real process kills, M4)', () => {
  it('killed after storing but before publishing: peers holding the document read the edit back from the database', async () => {
    const f = await fixture();
    const redis = await proxy();
    const victim = await spawn({ COLLAB_FANOUT_REDIS_URL: redis.url });
    const b = await start({ COLLAB_FANOUT_ANTI_ENTROPY_MS: '5000' });
    // B started after the victim: it learns of it from its answer to B's first heartbeat (M4).
    await waitFor(() => b.app.fanout!.health().peers === 1, 2_000, 'B knows the victim');
    const onB = await editor(b, f);
    const onVictim = await editor(victim, f);
    onVictim.type('before ');
    await onB.waitText('before ');
    redis.cut(); // the victim's publishes fail from now on; it keeps serving and storing
    onVictim.type('stored early ', 0);
    await onVictim.waitPersisted();
    await waitFor(() => onB.text().includes('stored early'), 25_000, 'read back after the silence');
    const rowsBefore = await rowCount(f.documentId);
    // Already forgotten by B: a later store must still reach it (the next reconciliation round).
    onVictim.type('stored after B forgot it ', 0);
    await onVictim.waitPersisted();
    const killedAt = Date.now();
    await victim.kill(); // no INSTANCE_LEAVING, no retry: only the database has it
    await onVictim.disconnect(); // and its browser is gone too (closed tab)
    await waitFor(() => onB.text().includes('stored after B forgot it'), 15_000, 'read back later');
    console.log(
      `M4 read-back: a crashed instance's last stored edit reached a peer ${Date.now() - killedAt} ms after the kill (anti-entropy 5 s)`,
    );
    expect(b.app.fanout!.metrics.readBackRepairs).toBeGreaterThanOrEqual(2);
    expect(await rowCount(f.documentId)).toBe(rowsBefore + 1); // B stored nothing again
    expect(await storedText(f.documentId)).toBe(onB.text());
    await eventually(async () => (await health(b.url)).fanout.state === 'ok', 10_000, 'B ok');
  }, 90_000);

  it('a document unloaded while its publishes were failing: a peer still holding it reads the edit back', async () => {
    const f = await fixture();
    const redis = await proxy();
    const a = await start({ COLLAB_FANOUT_REDIS_URL: redis.url });
    const b = await start({ COLLAB_FANOUT_ANTI_ENTROPY_MS: '5000' });
    const onB = await editor(b, f);
    const onA = await editor(a, f);
    onA.type('in step ');
    await onB.waitText('in step ');
    redis.blackhole(); // A's publishes time out
    onA.type('unpublished, then unloaded ', 0);
    await onA.waitPersisted();
    await waitFor(() => a.app.fanout!.metrics.publishFailures >= 1, 6_000, 'publish failed');
    await onA.disconnect(); // last client: A stores and unloads; its dirty mark goes with it
    await waitFor(
      () => !a.app.server.hocuspocus.documents.has(a.room(f.workspaceId, f.documentId)),
      10_000,
      'unloaded',
    );
    redis.restore(); // A is healthy again and keeps heartbeating: nobody treats it as silent
    await waitFor(
      () => onB.text().includes('unpublished, then unloaded'),
      20_000,
      'read back on B',
    );
    expect(await storedText(f.documentId)).toBe(onB.text());
  }, 60_000);

  it('killed after publishing but before storing: the peer stores it; the client resends what was not acknowledged', async () => {
    const f = await fixture();
    const db = await proxy(5433);
    const victim = await spawn({ COLLAB_DATABASE_URL: dbVia(db.port) });
    const b = await start();
    const onB = await editor(b, f);
    let onVictim = await editor(victim, f);
    onVictim.type('base ');
    await onVictim.waitPersisted();
    db.cut(); // the victim can't commit: nothing more is acknowledged
    const unsaved = typeTracked(onVictim, 'published, never stored by the victim ');
    await onB.waitText(onVictim.text()); // published and applied on B
    await sleep(300);
    expect(unsaved()).toBe(false);
    await victim.kill();
    onVictim = await moveTo(onVictim, b, f); // the browser reconnects elsewhere, resending
    await onVictim.waitPersisted(10_000);
    await eventually(
      async () => (await storedText(f.documentId)).includes('published, never stored'),
      10_000,
      'stored',
    );
    expect(await storedText(f.documentId)).toBe(onB.text());
  }, 60_000);

  it('killed at random points of a burst (5 runs): every acknowledged edit survives; clients finish on the survivor', async () => {
    for (let run = 0; run < 5; run++) {
      const f = await fixture();
      const victim = await spawn();
      const b = await start();
      const onB = await editor(b, f);
      let onVictim = await editor(victim, f);
      const tracked: Array<[string, () => boolean]> = [];
      const killAfter = 50 + Math.floor(Math.random() * 600);
      const t0 = Date.now();
      for (let i = 0; Date.now() - t0 < killAfter; i++) {
        tracked.push([`v${run}.${i} `, typeTracked(onVictim, `v${run}.${i} `)]);
        if (i % 3 === 0) onB.type(`b${run}.${i} `, 0);
        await sleep(15);
      }
      await victim.kill();
      const acknowledged = tracked.filter(([, ok]) => ok()).map(([t]) => t);
      await eventually(
        async () => {
          const stored = await storedText(f.documentId);
          return acknowledged.every((t) => stored.includes(t));
        },
        10_000,
        `run ${run}: acknowledged edits stored`,
      );
      onVictim = await moveTo(onVictim, b, f);
      await onVictim.waitPersisted(10_000);
      await waitFor(() => onVictim.text() === onB.text(), 10_000, 'converged on the survivor');
      const stored = await storedText(f.documentId);
      for (const [t] of tracked) expect(stored).toContain(t); // resent ones too
      console.log(
        `M4 kill run ${run}: killed after ${killAfter} ms, ${acknowledged.length}/${tracked.length} acknowledged, all stored`,
      );
      await onVictim.disconnect();
      await onB.disconnect();
      await b.stop();
      running = running.filter((s) => s !== b);
    }
  }, 180_000);

  it('an instance killed and restarted while others keep editing: its clients come back, and it catches up', async () => {
    const f = await fixture();
    const b = await start();
    let victim = await spawn();
    const onB = await editor(b, f);
    let onVictim = await editor(victim, f);
    onVictim.type('one ');
    await onB.waitText('one ');
    await victim.kill();
    onB.type('while it was down ', 0);
    await onB.waitPersisted();
    victim = await spawn();
    onVictim = await moveTo(onVictim, victim, f);
    await waitFor(() => onVictim.text() === onB.text(), 10_000, 'converged after restart');
    onVictim.type('after ', 0);
    await onB.waitText(onVictim.text());
    await onVictim.waitPersisted();
    await eventually(async () => (await storedText(f.documentId)) === onB.text(), 5_000, 'stored');
  }, 60_000);
});

describe('other failures (M4)', () => {
  it('backend unavailable: connected editors on two instances keep editing and storing; new connections wait for it', async () => {
    const f = await fixture();
    const a = await start();
    const b = await start();
    const ca = await editor(a, f);
    const cb = await editor(b, f);
    backend.down = true;
    ca.type('during backend outage ');
    await cb.waitText('during backend outage ');
    await ca.waitPersisted();
    const late = new TestClient(b.url, b.room(f.workspaceId, f.documentId), backend.token(newId()));
    clients.push(late);
    await late.connect().catch(() => {});
    expect(late.state).not.toBe('authenticated');
    backend.down = false;
    const again = await editor(b, f);
    await waitFor(() => again.text() === ca.text(), 5_000, 'new client synced');
    await eventually(async () => (await storedText(f.documentId)) === ca.text(), 5_000, 'stored');
  }, 40_000);

  it('key rotation while one instance is cut off from Redis: it rejoins after rotating, nothing acknowledged lost', async () => {
    const f = await fixture();
    const oldKey = randomBytes(32).toString('base64');
    const newKey = randomBytes(32).toString('base64');
    const redis = await proxy();
    const a = await start({ COLLAB_FANOUT_SECRET: oldKey, COLLAB_FANOUT_SECRETS_ACCEPTED: newKey });
    let b = await start({
      COLLAB_FANOUT_SECRET: oldKey,
      COLLAB_FANOUT_REDIS_URL: redis.url,
    });
    const ca = await editor(a, f);
    let cb = await editor(b, f);
    ca.type('k ');
    await cb.waitText('k ');
    redis.cut();
    cb.type('B cut off ', 0);
    await cb.waitPersisted();
    // B restarts with the new key while still cut off (step 2 of §3.4 for it), then Redis returns.
    await b.stop();
    running = running.filter((s) => s !== b);
    b = await start({
      COLLAB_FANOUT_SECRET: newKey,
      COLLAB_FANOUT_SECRETS_ACCEPTED: oldKey,
      COLLAB_FANOUT_REDIS_URL: redis.url,
    });
    cb = await moveTo(cb, b, f);
    ca.type('A meanwhile ', 0);
    await ca.waitPersisted();
    redis.restore();
    await waitFor(
      () => ca.text() === cb.text() && cb.text().includes('A meanwhile'),
      20_000,
      'converged across keys',
    );
    await eventually(async () => (await storedText(f.documentId)) === ca.text(), 5_000, 'stored');
  }, 60_000);
});
