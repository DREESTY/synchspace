import { type DirectConnection, Hocuspocus } from '@hocuspocus/server';
import pino from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { validateUpdate } from '../../src/content/validate-update.js';
import { BUS_RETRY_MAX_MS, busRetryDelayMs, jitteredBackoffMs } from '../../src/fanout/bus.js';
import { CONTROL_CHANNEL, type Limits } from '../../src/fanout/envelope.js';
import { Fanout, type FanoutOptions } from '../../src/fanout/fanout.js';
import { documentContentModel } from '@syncspace/shared/editor';
import { type MemoryBus, MemoryHub } from '../support/memory-bus.js';
import { keyring as newKeyring, OTHER_ROOM, prng, ROOM } from './support.js';

/**
 * Reconnect storms (Phase 5 M6; spec §20) on the in-process test bus: bounded, jittered retry
 * delays; repeated losses of the bus while messages are delayed, duplicated and reordered; a wall
 * clock that jumps and comes back.
 */

const model = documentContentModel();
const LIMITS: Limits = { maxUpdateBytes: 64_000, maxDocumentBytes: 256_000 };
const HEARTBEAT_MS = 50;
const keys = newKeyring();

interface Node {
  fanout: Fanout;
  bus: MemoryBus;
  open(name?: string): Promise<DirectConnection>;
}

const nodes: Node[] = [];
const connections: DirectConnection[] = [];

afterEach(async () => {
  for (const c of connections.splice(0)) await c.disconnect().catch(() => undefined);
  for (const n of nodes.splice(0)) await n.fanout.stop();
});

async function node(hub: MemoryHub, opts: Partial<FanoutOptions> = {}): Promise<Node> {
  const bus = hub.connect();
  const fanout = new Fanout({
    bus,
    keyring: keys,
    limits: LIMITS,
    logger: pino({ level: 'silent' }),
    validate: (doc, update) => validateUpdate(doc, update, model),
    ownsClient: () => false,
    ownedClients: () => [],
    maxSkewMs: 30_000,
    initialSyncMs: 300,
    remoteStoreDelayMs: 0,
    heartbeatMs: HEARTBEAT_MS,
    antiEntropyMs: 60_000,
    ...opts,
  });
  const hp = new Hocuspocus({ quiet: true, debounce: 0, extensions: [fanout] });
  const n: Node = {
    fanout,
    bus,
    async open(name = ROOM) {
      const c = await hp.openDirectConnection(name, {});
      connections.push(c);
      return c;
    },
  };
  nodes.push(n);
  await fanout.start();
  return n;
}

function text(c: DirectConnection): string {
  return (c as unknown as { document: Y.Doc }).document.getXmlFragment('default').toString();
}

function para(c: DirectConnection, s: string): Promise<void> {
  return c.transact((d) => {
    const p = new Y.XmlElement('paragraph');
    p.insert(0, [new Y.XmlText(s)]);
    d.getXmlFragment('default').insert(0, [p]);
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(check: () => boolean, what: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await sleep(5);
  }
}

describe('retry delays (M6)', () => {
  it('jitteredBackoffMs: in the upper half of a doubling window, capped', () => {
    expect(jitteredBackoffMs(0, 100, 5_000, () => 0)).toBe(50);
    expect(jitteredBackoffMs(0, 100, 5_000, () => 1)).toBe(100);
    expect(jitteredBackoffMs(3, 100, 5_000, () => 0)).toBe(400);
    expect(jitteredBackoffMs(3, 100, 5_000, () => 1)).toBe(800);
    for (const n of [6, 7, 50, Number.MAX_SAFE_INTEGER]) {
      expect(jitteredBackoffMs(n, 100, 5_000, () => 0)).toBe(2_500);
      expect(jitteredBackoffMs(n, 100, 5_000, () => 1)).toBe(5_000);
    }
    expect(jitteredBackoffMs(-1, 100, 5_000, () => 1)).toBe(100);
    expect(jitteredBackoffMs(Number.NaN, 100, 5_000, () => 1)).toBe(100);
    expect(jitteredBackoffMs(2, 100, 5_000, () => 9)).toBe(400);
  });

  it('busRetryDelayMs: the Redis reconnect schedule, jittered, never longer than 2 s', () => {
    expect(BUS_RETRY_MAX_MS).toBe(2_000);
    // ioredis counts attempts from 1.
    expect(busRetryDelayMs(1, () => 1)).toBe(200);
    expect(busRetryDelayMs(1, () => 0)).toBe(100);
    expect(busRetryDelayMs(4, () => 1)).toBe(1_600);
    expect(busRetryDelayMs(5, () => 1)).toBe(2_000); // 100 × 2⁵ = 3 200, capped
    expect(busRetryDelayMs(100, () => 0)).toBe(1_000);
    const random = prng(17);
    for (let times = 1; times < 40; times++) {
      const d = busRetryDelayMs(times, random);
      expect(d).toBeGreaterThan(0);
      expect(d).toBeLessThanOrEqual(2_000);
    }
  });

  it('instances retrying after the same failure come back spread out, not in one instant', () => {
    const random = prng(99);
    for (const times of [1, 3, 6, 12]) {
      const delays = Array.from({ length: 200 }, () => busRetryDelayMs(times, random));
      const spread = Math.max(...delays) - Math.min(...delays);
      const window = Math.min(BUS_RETRY_MAX_MS, 100 * 2 ** times);
      expect(spread).toBeGreaterThan(window * 0.4); // over most of the upper half-window
    }
  });
});

describe('the subscriber back before the publisher (M6)', () => {
  it('publishes failing while only the publisher is down arm no watchdog: no reset once it is back', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    const b = await node(hub);
    const ca = await a.open();
    const cb = await b.open();
    await para(ca, 'before');
    await until(() => text(cb).includes('before'), 'shared');
    const watchdogMs = 3 * HEARTBEAT_MS;
    // Redis goes; the subscriber comes back at once, the publisher a while later (jittered).
    a.bus.down();
    a.bus.publisherDown = true;
    a.bus.restore();
    await para(ca, 'while-publisher-down'); // published and failed: Redis never saw it
    await sleep(watchdogMs * 4); // heartbeats keep failing meanwhile
    expect(a.fanout.metrics.publishFailures).toBeGreaterThan(1);
    expect(a.fanout.health().state).toBe('bus-down');
    a.bus.publisherDown = false;
    await until(() => text(cb).includes('while-publisher-down'), 'caught up', 5_000);
    await sleep(watchdogMs * 4);
    expect(a.fanout.metrics.watchdogResets).toBe(0);
    expect(a.bus.reconnects).toBe(0);
    expect(a.fanout.health().state).toBe('ok');
  });

  it('a publish failing because the publisher was down arms no watchdog, even if it is back by the failure', async () => {
    const hub = new MemoryHub();
    // Shaped as in production (heartbeat 5 s, watchdog 3 s): the document's retry comes after the
    // watchdog's window, so a wait left armed would be overdue before anything could clear it.
    const a = await node(hub, { heartbeatMs: 500, watchdogMs: 150 });
    const ca = await a.open();
    await sleep(200);
    a.bus.publisherDown = true;
    // The publisher reconnects while the failure travels back.
    const publish = a.bus.publish.bind(a.bus);
    a.bus.publish = async (_channel, _message) => {
      a.bus.publish = publish; // once
      a.bus.publisherDown = false;
      throw new Error('bus down');
    };
    await para(ca, 'during');
    await sleep(450); // three watchdog windows, before the next heartbeat's retry
    expect(a.fanout.metrics.publishFailures).toBeGreaterThanOrEqual(1);
    expect(a.fanout.metrics.watchdogResets).toBe(0);
    expect(a.bus.reconnects).toBe(0);
  });

  it('a publisher dropping during a publish arms no watchdog either', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    const ca = await a.open();
    await sleep(3 * HEARTBEAT_MS);
    // The next publish finds the publisher up, and it goes down under it.
    const publish = a.bus.publish.bind(a.bus);
    a.bus.publish = async (channel, message) => {
      a.bus.publish = publish; // once
      a.bus.publisherDown = true;
      return publish(channel, message);
    };
    await para(ca, 'during');
    await sleep(4 * 3 * HEARTBEAT_MS);
    expect(a.fanout.metrics.publishFailures).toBeGreaterThanOrEqual(1);
    a.bus.publisherDown = false;
    await sleep(4 * 3 * HEARTBEAT_MS);
    expect(a.fanout.metrics.watchdogResets).toBe(0);
    expect(a.bus.reconnects).toBe(0);
  });
});

describe('repeated bus losses under a hostile carrier (M6)', () => {
  // `redis`: one publisher's messages keep their order (as Redis keeps them), but are delayed and
  // duplicated, so different publishers' messages are reordered: deferral repairs that at once.
  // `tampered`: one publisher's messages reordered too (only someone tampering with Redis can do
  // that): the replay guard refuses an older seq after a newer one, and a refused last edit is
  // repaired by anti-entropy rounds (spec §13, "Duplicates, reordering"), run here every second.
  it.each(['redis', 'tampered'] as const)(
    'thirty losses and returns at random moments, messages delayed, duplicated and reordered (%s): one recovery at a time, all converge, health honest',
    async (carrier) => {
      const random = prng(20_261_217);
      const hub = new MemoryHub();
      hub.ordered = carrier === 'redis';
      hub.plan = () => {
        const r = random();
        if (r < 0.1) return [Math.floor(random() * 40), Math.floor(random() * 40)]; // duplicated
        return [Math.floor(random() * 25)]; // delayed, so reordered
      };
      // The watchdog at its production minimum (1 s; here 20 heartbeats), not 3 heartbeats: losses
      // are explicit in this test, and under machine load a document's echo can come back later
      // than 150 ms, which resubscribes once more by design and would blur "one recovery per loss".
      const opts = { watchdogMs: 1_000 };
      const ns = [await node(hub, opts), await node(hub, opts), await node(hub, opts)];
      // Concurrent subscribe calls per endpoint and channel: two recoveries at once would overlap.
      let overlap = 0;
      for (const n of ns) {
        const inFlight = new Map<string, number>();
        const subscribe = n.bus.subscribe.bind(n.bus);
        n.bus.subscribe = async (channel: string) => {
          const k = (inFlight.get(channel) ?? 0) + 1;
          inFlight.set(channel, k);
          if (k > 1) overlap++;
          try {
            await sleep(Math.floor(random() * 15)); // Redis takes a moment to acknowledge
            await subscribe(channel);
          } finally {
            inFlight.set(channel, (inFlight.get(channel) ?? 1) - 1);
          }
        };
      }
      await until(() => ns.every((n) => n.fanout.health().peers === 2), 'peers know each other');
      const cs = [] as DirectConnection[][];
      for (const room of [ROOM, OTHER_ROOM])
        cs.push(await Promise.all(ns.map((n) => n.open(room))));

      let typed = 0;
      let downWhileOk = 0;
      for (let round = 0; round < 30; round++) {
        const n = ns[Math.floor(random() * ns.length)]!;
        n.bus.down();
        for (const group of cs) await para(group[Math.floor(random() * 3)]!, `e${++typed}`);
        await sleep(5);
        if (n.fanout.health().state === 'ok') downWhileOk++;
        await sleep(random() * 60);
        n.bus.restore();
        for (const group of cs) await para(group[Math.floor(random() * 3)]!, `e${++typed}`);
        await sleep(random() * 60); // sometimes the next loss lands mid-recovery
      }
      await until(() => ns.every((n) => n.fanout.health().state === 'ok'), 'all ok again', 20_000);
      // Under tampering any message may be refused (a catch-up reply too), so it takes repeated
      // anti-entropy rounds, one a second here (every 60 s in production), each sent again.
      const rounds =
        carrier === 'tampered'
          ? setInterval(() => {
              for (const n of ns) (n.fanout as unknown as { antiEntropy(): void }).antiEntropy();
            }, 1_000)
          : undefined;
      try {
        for (const group of cs) {
          await until(() => new Set(group.map(text)).size === 1, 'converged', 20_000);
        }
      } finally {
        clearInterval(rounds);
      }
      expect(downWhileOk).toBe(0);
      expect(overlap).toBe(0);
      for (const group of cs) {
        for (let i = 1; i <= typed; i++) {
          // Every edit typed anywhere is in every copy of the document it was typed into.
          const inAny = group.some((c) => text(c).includes(`>e${i}<`));
          if (inAny) for (const c of group) expect(text(c)).toContain(`>e${i}<`);
        }
      }
      for (const n of ns) {
        const m = n.fanout.metrics;
        expect(m.resubscribes).toBeLessThanOrEqual(m.busLost);
        expect(m.resubscribes).toBeGreaterThan(0);
        expect(n.bus.channels.has(CONTROL_CHANNEL)).toBe(true);
        expect(n.bus.channels.size).toBe(3); // control + two documents, once each
      }
    },
    60_000,
  );
});

describe('a wall clock that jumps (M6)', () => {
  it('ten minutes ahead: both sides refuse the other’s messages as stale; once the clock is back, they converge without a reconnect', async () => {
    const hub = new MemoryHub();
    let offset = 0;
    const a = await node(hub);
    const b = await node(hub, { wall: () => Date.now() + offset });
    await until(() => a.fanout.health().peers === 1 && b.fanout.health().peers === 1, 'peers');
    const ca = await a.open();
    const cb = await b.open();
    await para(ca, 'before');
    await until(() => text(cb).includes('before'), 'normal propagation');

    offset = 10 * 60_000; // an operator, NTP stepping, a VM resumed
    const rejectedBefore = Object.values(a.fanout.metrics.rejected).reduce((x, y) => x + y, 0);
    await para(cb, 'during-b');
    await para(ca, 'during-a');
    await sleep(300);
    expect(text(ca)).not.toContain('during-b');
    expect(text(cb)).not.toContain('during-a');
    const rejectedAfter = Object.values(a.fanout.metrics.rejected).reduce((x, y) => x + y, 0);
    expect(rejectedAfter).toBeGreaterThan(rejectedBefore);
    // The bus itself is fine: no loss, no reconnect, on either side.
    expect(a.fanout.metrics.busLost + b.fanout.metrics.busLost).toBe(0);
    expect(a.bus.reconnects + b.bus.reconnects).toBe(0);

    offset = 0;
    await para(cb, 'after-b');
    await until(
      () =>
        text(ca).includes('during-b') &&
        text(cb).includes('during-a') &&
        text(ca).includes('after-b'),
      'converged once the clock is right',
      10_000,
    );
    expect(text(ca)).toBe(text(cb));
    expect(a.bus.reconnects + b.bus.reconnects).toBe(0);
    // A noticed B accepted again and caught up, both ways (its request, then the delta B lacks),
    // not anti-entropy 60 s away. B, its clock 10 min ahead, had forgotten A (the replay guard's
    // idle window): it records nothing, and needs nothing, A's catch-up covers it.
    expect(a.fanout.metrics.clockRecoveries).toBe(1);
    expect(b.fanout.metrics.clockRecoveries).toBe(0);
    expect(a.fanout.metrics.syncRepairs + b.fanout.metrics.syncRepairs).toBeGreaterThanOrEqual(1);
  }, 30_000);
});
