import { Redis } from 'ioredis';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { reconnectDelayMs } from '@syncspace/shared';
import { CONTROL_CHANNEL, channelFor } from '../../src/fanout/envelope.js';
import type { FanoutHealth, FanoutMetrics } from '../../src/fanout/fanout.js';
import { DocumentStore } from '../../src/persistence/store.js';
import { contentString, sleep, TestClient, waitFor } from '../support/client.js';
import { admin, COLLAB_URL, fixture, newId, REDIS_URL, type Fixture } from '../support/db.js';
import { FakeBackend } from '../support/fake-backend.js';
import { startCollab, type Started } from '../support/harness.js';
import { spawnCollab, type CollabProcess } from '../support/process.js';
import { RedisProxy } from '../support/redis-proxy.js';

/**
 * Reconnect storms and recovery under repeated failures (Phase 5 M6; spec §20). Real collab
 * servers, real Postgres and Redis, real WebSocket clients; Redis failures through a TCP proxy per
 * instance, crashes as real process kills.
 *
 * Besides the M4 guarantees (nothing acknowledged lost; open copies converge once failures end),
 * these check what a crowd of recoveries must not do: run a recovery twice, hold duplicate
 * connections or subscriptions, report `ok` while cut off, or drag healthy instances into a
 * recovery of their own.
 */

const backend = new FakeBackend();
let running: Started[] = [];
let processes: CollabProcess[] = [];
let clients: TestClient[] = [];
const proxies: RedisProxy[] = [];
const redis = new Redis(REDIS_URL, { lazyConnect: true });

beforeAll(async () => {
  await backend.start();
  await redis.connect();
});
afterAll(async () => {
  await backend.stop();
  await admin.end();
  redis.disconnect();
});
afterEach(async () => {
  for (const c of clients) await c.disconnect().catch(() => {});
  for (const s of running) await s.stop().catch(() => {});
  for (const p of processes) await p.kill().catch(() => {});
  for (const p of proxies.splice(0)) await p.stop().catch(() => {});
  clients = [];
  running = [];
  processes = [];
});

const FANOUT = {
  COLLAB_FANOUT: 'on',
  COLLAB_FANOUT_REMOTE_STORE_DELAY_MS: '0',
  COLLAB_FANOUT_INITIAL_SYNC_MS: '1000',
};

async function proxy(): Promise<RedisProxy> {
  const p = new RedisProxy('127.0.0.1', 6379);
  await p.start();
  proxies.push(p);
  return p;
}

/** An instance in this process; with a proxy, its fan-out Redis goes through it. */
async function start(via?: RedisProxy, env: Record<string, string> = {}): Promise<Started> {
  const s = await startCollab(
    backend,
    { ...FANOUT, ...(via ? { COLLAB_FANOUT_REDIS_URL: via.url } : {}), ...env },
    { retryInitialMs: 100 },
  );
  running.push(s);
  return s;
}

async function spawn(env: Record<string, string> = {}): Promise<CollabProcess> {
  const p = await spawnCollab(backend, env);
  processes.push(p);
  return p;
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

/** The same browser on another instance: its document and unacknowledged edits come along. */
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
  await waitFor(() => next.synced, 15_000, 'synced after moving');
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

async function eventually(check: () => Promise<boolean> | boolean, ms: number, what: string) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

function metrics(s: Started): FanoutMetrics {
  return s.app.fanout!.metrics;
}

function health(s: Started): FanoutHealth {
  return s.app.fanout!.health();
}

async function httpHealth(httpUrl: string): Promise<FanoutHealth> {
  const res = await fetch(`${httpUrl}/health`);
  return ((await res.json()) as { fanout: FanoutHealth }).fanout;
}

/** How many connections are subscribed to the channel (each instance should hold exactly one). */
async function numsub(channel: string): Promise<number> {
  const reply = (await redis.call('PUBSUB', 'NUMSUB', channel)) as [string, number];
  return Number(reply[1]);
}

/** Types a token; the returned check tells, later, whether the server acknowledged it ("Saved"). */
function typeTracked(c: TestClient, token: string): () => boolean {
  c.type(token, 0);
  const update = c.unacked[c.unacked.length - 1]!;
  return () => !c.unacked.includes(update);
}

/** A seeded pseudo-random source: runs are repeatable. */
function seeded(seed: number): () => number {
  let s = seed;
  return () => (s = (s * 16_807) % 2_147_483_647) / 2_147_483_647;
}

/**
 * Edits by every client, one every `everyMs`, until `stop()`: returns every token typed and a
 * check per token for "acknowledged".
 */
function keepEditing(cs: () => TestClient[], everyMs: number) {
  const typed: { token: string; acked: () => boolean }[] = [];
  let n = 0;
  let running = true;
  const loop = (async () => {
    while (running) {
      for (const c of cs()) {
        if (c.state !== 'authenticated') continue;
        const token = `[${++n}]`;
        typed.push({ token, acked: typeTracked(c, token) });
      }
      await sleep(everyMs);
    }
  })();
  return {
    typed,
    async stop() {
      running = false;
      await loop;
    },
  };
}

/** Every acknowledged token is stored; every client of the document holds the same content. */
async function expectNothingLost(
  f: Fixture,
  cs: TestClient[],
  typed: { token: string; acked: () => boolean }[],
): Promise<void> {
  await eventually(() => cs.every((c) => c.unacked.length === 0), 20_000, 'every edit saved');
  const acked = typed.filter((t) => t.acked());
  expect(acked.length).toBeGreaterThan(0);
  await eventually(
    () => new Set(cs.map((c) => c.text())).size === 1,
    20_000,
    'every client converged',
  );
  const stored = await storedText(f.documentId);
  const missing = acked.filter((t) => !stored.includes(t.token)).map((t) => t.token);
  expect(missing).toEqual([]);
  // Unacknowledged ones were resent and stored too (the clients kept them).
  const all = typed.filter((t) => !stored.includes(t.token)).map((t) => t.token);
  expect(all).toEqual([]);
  expect(cs[0]!.text()).toBe(stored);
}

describe('several instances recovering at once (M6)', () => {
  it('four instances lose Redis together and come back together: one recovery each, one connection pair and one subscription per channel each, nothing lost', async () => {
    const ps = await Promise.all([proxy(), proxy(), proxy(), proxy()]);
    const ss: Started[] = [];
    for (const p of ps) ss.push(await start(p));
    await eventually(() => ss.every((s) => health(s).peers === 3), 10_000, 'peers know each other');
    const docs = [await fixture(), await fixture()];
    const cs: TestClient[][] = [];
    for (const f of docs) cs.push(await Promise.all(ss.map((s) => editor(s, f))));
    const edits = cs.map((group) => keepEditing(() => group, 150));
    await sleep(500);
    const before = ss.map((s) => ({ ...metrics(s) }));

    for (const p of ps) p.cut();
    await eventually(() => ss.every((s) => health(s).state === 'bus-down'), 5_000, 'all cut off');
    await sleep(4_000); // edits keep landing on each instance, unseen by the others
    for (const p of ps) p.restore();
    await eventually(() => ss.every((s) => health(s).state === 'ok'), 30_000, 'all healthy again');
    await sleep(1_000);
    for (const e of edits) await e.stop();

    for (let i = 0; i < ss.length; i++) {
      // One recovery each: no second resubscribe cycle, no watchdog reset after it.
      expect(metrics(ss[i]!).resubscribes - before[i]!.resubscribes).toBe(1);
      expect(metrics(ss[i]!).watchdogResets - before[i]!.watchdogResets).toBe(0);
      // One publisher and one subscriber connection, never more.
      expect(ps[i]!.connections).toBe(2);
    }
    expect(await numsub(CONTROL_CHANNEL)).toBe(4);
    for (const f of docs) {
      expect(await numsub(channelFor(ss[0]!.room(f.workspaceId, f.documentId)))).toBe(4);
    }
    for (let d = 0; d < docs.length; d++)
      await expectNothingLost(docs[d]!, cs[d]!, edits[d]!.typed);
  }, 90_000);

  it('Redis flapping: twelve interruptions at random intervals while three instances edit', async () => {
    const random = seeded(20_261_217);
    const ps = await Promise.all([proxy(), proxy(), proxy()]);
    const ss: Started[] = [];
    for (const p of ps) ss.push(await start(p));
    await eventually(() => ss.every((s) => health(s).peers === 2), 10_000, 'peers know each other');
    const f = await fixture();
    const cs = await Promise.all(ss.map((s) => editor(s, f)));
    const edits = keepEditing(() => cs, 100);
    const before = ss.map((s) => ({ ...metrics(s) }));

    // Health sampled all along: an instance whose Redis has been cut for 300 ms or more never
    // says "ok" (it can't know what it misses).
    let lyingOk = 0;
    const cutSince: (number | undefined)[] = ps.map(() => undefined);
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        ss.forEach((s, i) => {
          const since = cutSince[i];
          if (since !== undefined && Date.now() - since >= 300 && health(s).state === 'ok') {
            lyingOk++;
          }
        });
        await sleep(25);
      }
    })();

    for (let round = 0; round < 12; round++) {
      // One instance, two, or all three at a time; down 100 ms to 2.5 s; up 50 ms to 2 s (some
      // restores land while the last recovery is still running).
      const who = ps.map((_, i) => i).filter(() => random() < 0.6);
      if (who.length === 0) who.push(Math.floor(random() * ps.length));
      for (const i of who) {
        ps[i]!.cut();
        cutSince[i] = Date.now();
      }
      await sleep(100 + random() * 2_400);
      for (const i of who) {
        ps[i]!.restore();
        cutSince[i] = undefined;
      }
      await sleep(50 + random() * 1_950);
    }
    await eventually(() => ss.every((s) => health(s).state === 'ok'), 30_000, 'all healthy again');
    await sleep(1_000);
    await edits.stop();
    sampling = false;
    await sampler;

    expect(lyingOk).toBe(0);
    for (let i = 0; i < ss.length; i++) {
      const m = metrics(ss[i]!);
      expect(ps[i]!.connections).toBe(2);
      expect(m.busLost - before[i]!.busLost).toBeGreaterThan(0);
      // Each loss ends in at most one recovery (one may cover several losses).
      expect(m.resubscribes - before[i]!.resubscribes).toBeLessThanOrEqual(
        m.busLost - before[i]!.busLost,
      );
    }
    expect(await numsub(CONTROL_CHANNEL)).toBe(3);
    expect(await numsub(channelFor(ss[0]!.room(f.workspaceId, f.documentId)))).toBe(3);
    await expectNothingLost(f, cs, edits.typed);
  }, 120_000);

  it('a healthy instance stays out of recovery while a peer loses Redis for ten seconds', async () => {
    const pa = await proxy();
    const a = await start(pa);
    const b = await start();
    const c = await start();
    await eventually(
      () => [a, b, c].every((s) => health(s).peers === 2),
      10_000,
      'peers know each other',
    );
    const f = await fixture();
    const cs = [await editor(a, f), await editor(b, f), await editor(c, f)];
    const edits = keepEditing(() => cs, 150);
    await sleep(500);
    const before = [b, c].map((s) => ({ ...metrics(s) }));
    const states = new Set<string>();
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        for (const s of [b, c]) states.add(health(s).state);
        await sleep(25);
      }
    })();

    pa.cut();
    await sleep(10_000);
    pa.restore();
    await eventually(() => health(a).state === 'ok', 20_000, 'A healthy again');
    await sleep(1_000);
    await edits.stop();
    sampling = false;
    await sampler;

    // B and C never lost their own bus, never re-subscribed and never reset a watchdog. They may
    // say "catching-up" (A went silent: they read its stored edits back, M4), never "bus-down".
    for (const [i, s] of [b, c].entries()) {
      const m = metrics(s);
      expect(m.busLost - before[i]!.busLost).toBe(0);
      expect(m.resubscribes - before[i]!.resubscribes).toBe(0);
      expect(m.resubscribeFailures - before[i]!.resubscribeFailures).toBe(0);
      expect(m.watchdogResets - before[i]!.watchdogResets).toBe(0);
      expect(m.subscribeFailures - before[i]!.subscribeFailures).toBe(0);
    }
    expect(states.has('bus-down')).toBe(false);
    expect(metrics(a).resubscribes).toBeGreaterThanOrEqual(1);
    await expectNothingLost(f, cs, edits.typed);
  }, 60_000);

  it('a long outage (60 s) for every instance while both sides edit, then recovery within seconds', async () => {
    const pa = await proxy();
    const pb = await proxy();
    const a = await start(pa);
    const b = await start(pb);
    await eventually(() => health(a).peers === 1 && health(b).peers === 1, 10_000, 'peers');
    const f = await fixture();
    const ca = await editor(a, f);
    const cb = await editor(b, f);
    const edits = keepEditing(() => [ca, cb], 500);
    await sleep(500);
    pa.cut();
    pb.cut();
    await sleep(60_000); // past the awareness timeout (30 s) and the silent-peer limit (15 s)
    // Each side stored its own clients' edits; neither has seen the other's.
    expect(ca.text()).not.toBe(cb.text());
    const marker = typeTracked(ca, '<after-the-outage>');
    pa.restore();
    pb.restore();
    const restoredAt = Date.now();
    await eventually(() => cb.text().includes('<after-the-outage>'), 15_000, 'B has A’s marker');
    const convergedMs = Date.now() - restoredAt;
    expect(convergedMs).toBeLessThan(10_000);
    await eventually(() => health(a).state === 'ok' && health(b).state === 'ok', 20_000, 'ok');
    await edits.stop();
    expect(marker()).toBe(true);
    await expectNothingLost(f, [ca, cb], edits.typed);
    process.stdout.write(
      `PERF [M6] converged ${convergedMs} ms after a 60 s outage of every instance\n`,
    );
  }, 120_000);
});

describe('instances restarting again and again (M6)', () => {
  it('one instance killed and restarted four times while the others edit: its clients come back each time, nothing lost', async () => {
    const b = await start();
    const f = await fixture();
    const cb = await editor(b, f);
    let victim = await spawn();
    let onVictim = await editor(victim, f);
    const all = () => [cb, onVictim];
    const edits = keepEditing(all, 150);
    const before = { ...metrics(b) };

    for (let round = 0; round < 4; round++) {
      await eventually(() => health(b).peers === 1, 15_000, `B knows the instance (${round})`);
      await sleep(700);
      await victim.kill(); // a crash: no goodbye, no final store
      // Its browser reconnects to the survivor, then to the restarted instance.
      onVictim = await moveTo(onVictim, b, f);
      victim = await spawn();
      onVictim = await moveTo(onVictim, victim, f);
    }
    await sleep(1_000);
    await edits.stop();

    // The survivor never lost its own bus: restarts of a peer are not its recovery.
    expect(metrics(b).busLost - before.busLost).toBe(0);
    expect(metrics(b).resubscribes - before.resubscribes).toBe(0);
    expect(metrics(b).watchdogResets - before.watchdogResets).toBe(0);
    await eventually(async () => (await httpHealth(victim.httpUrl)).state === 'ok', 20_000, 'ok');
    expect(await numsub(CONTROL_CHANNEL)).toBe(2); // the dead ones' subscriptions are gone
    await expectNothingLost(f, all(), edits.typed);
  }, 180_000);

  // The server's side of the web client's policy: the clients here wait as the web session does
  // (its delays come from the same reconnectDelayMs; that the session applies them is tested in
  // apps/web session.test.ts, and end to end in M7). What this checks is that the survivor, met
  // with that spread, authorizes at a bounded rate and resyncs every client within the target.
  it('clients of a dead instance, waiting as the web client does, reach the survivor at a bounded rate and all resync within 10 s', async () => {
    const b = await start();
    const victim = await spawn();
    const docs = [await fixture(), await fixture(), await fixture()];
    const moving: { c: TestClient; f: Fixture }[] = [];
    for (const f of docs) {
      await editor(b, f);
      for (let i = 0; i < 10; i++) moving.push({ c: await editor(victim, f), f });
    }
    const callsBefore = backend.calls.length;
    await victim.kill();
    const killedAt = performance.now();
    // The provider waits one second after a drop, then the session's spread (M6).
    const random = seeded(4_242);
    const moved = await Promise.all(
      moving.map(async ({ c, f }) => {
        await sleep(1_000 + reconnectDelayMs(0, random));
        const next = await moveTo(c, b, f);
        return { next, at: performance.now() - killedAt };
      }),
    );
    const calls = backend.calls.slice(callsBefore).map((c) => c.at);
    // Thirty arrivals over two seconds: no 100 ms window holds more than a third of them (all at
    // once, as without the spread, would be thirty in one window).
    let peak = 0;
    calls.sort((x, y) => x - y);
    for (let i = 0, j = 0; i < calls.length; i++) {
      while (calls[i]! - calls[j]! >= 100) j++;
      peak = Math.max(peak, i - j + 1);
    }
    expect(calls.length).toBeGreaterThanOrEqual(moving.length);
    expect(peak).toBeLessThanOrEqual(10);
    expect(Math.max(...moved.map((m) => m.at))).toBeLessThan(10_000); // the §5.2 reconnect target
    expect(moved.every((m) => m.next.synced)).toBe(true);
    process.stdout.write(
      `PERF [M6] ${moved.length} clients moved; authorize peak ${peak} per 100 ms over ${Math.round(
        calls.at(-1)! - calls[0]!,
      )} ms; last resynced ${Math.round(Math.max(...moved.map((m) => m.at)))} ms after the kill\n`,
    );
  }, 60_000);
});
