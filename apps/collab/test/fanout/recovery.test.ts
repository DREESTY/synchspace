import { type DirectConnection, type Extension, Hocuspocus } from '@hocuspocus/server';
import pino from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { applyAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { validateUpdate } from '../../src/content/validate-update.js';
import { encodeAwareness } from '../../src/fanout/awareness.js';
import {
  CONTROL_CHANNEL,
  channelFor,
  type Limits,
  MessageType,
  sealEnvelope,
} from '../../src/fanout/envelope.js';
import { Fanout, type FanoutOptions } from '../../src/fanout/fanout.js';
import { Keyring } from '../../src/fanout/keys.js';
import { encodeHeartbeat, encodeSyncRequest } from '../../src/fanout/payloads.js';
import { Sender } from '../../src/fanout/replay.js';
import { documentContentModel } from '@syncspace/shared/editor';
import { type MemoryBus, MemoryHub } from '../support/memory-bus.js';
import { keyring as newKeyring, OTHER_ROOM, ROOM } from './support.js';

/**
 * Recovery and operations (M2d; spec §3.4, §3.5, §6.5): reconnects, anti-entropy, heartbeats,
 * key mismatch and rotation, with real Hocuspocus instances on the in-process test bus.
 */

const model = documentContentModel();
const LIMITS: Limits = { maxUpdateBytes: 64_000, maxDocumentBytes: 256_000 };
const UID = '0190d7a4-5f3b-7c2e-9a1d-3b4c5d6e7f80';
const HEARTBEAT_MS = 50;

interface Node {
  hp: Hocuspocus;
  fanout: Fanout;
  bus: MemoryBus;
  owned: Map<string, Set<number>>;
  logs: string[];
  open(name?: string): Promise<DirectConnection>;
}

const nodes: Node[] = [];
const connections: DirectConnection[] = [];

afterEach(async () => {
  for (const c of connections.splice(0)) await c.disconnect().catch(() => undefined);
  for (const n of nodes.splice(0)) await n.fanout.stop();
});

async function node(
  hub: MemoryHub,
  opts: Partial<FanoutOptions> = {},
  extra: Extension[] = [],
): Promise<Node> {
  const bus = hub.connect();
  const owned = new Map<string, Set<number>>();
  const logs: string[] = [];
  const fanout = new Fanout({
    bus,
    keyring: sharedKeys,
    limits: LIMITS,
    logger: pino({ level: 'info' }, { write: (l: string) => void logs.push(l) }),
    validate: (doc, update) => validateUpdate(doc, update, model),
    ownsClient: (name, id) => owned.get(name)?.has(id) ?? false,
    ownedClients: (name) => [...(owned.get(name) ?? [])],
    maxSkewMs: 30_000,
    initialSyncMs: 300,
    remoteStoreDelayMs: 0,
    heartbeatMs: HEARTBEAT_MS,
    antiEntropyMs: 60_000,
    ...opts,
  });
  const hp = new Hocuspocus({ quiet: true, debounce: 0, extensions: [fanout, ...extra] });
  const n: Node = {
    hp,
    fanout,
    bus,
    owned,
    logs,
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

const sharedKeys = newKeyring();

function doc(c: DirectConnection): Y.Doc & {
  awareness: import('y-protocols/awareness').Awareness;
} {
  return (c as unknown as { document: never }).document;
}

function text(c: DirectConnection): string {
  return doc(c).getXmlFragment('default').toString();
}

function para(c: DirectConnection, s: string, at = 0): Promise<void> {
  return c.transact((d) => {
    const p = new Y.XmlElement('paragraph');
    p.insert(0, [new Y.XmlText(s)]);
    d.getXmlFragment('default').insert(at, [p]);
  });
}

const tick = () => new Promise((r) => setImmediate(r));
async function settle(n = 10): Promise<void> {
  for (let i = 0; i < n; i++) await tick();
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(check: () => boolean, what: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await sleep(5);
  }
}

/** A publisher straight onto the bus (another instance, or anyone holding a key). */
function outsider(bus: MemoryBus, keys: Keyring = sharedKeys) {
  const sender = new Sender();
  return {
    sender,
    async send(type: MessageType, room: string, payload: Uint8Array): Promise<void> {
      const channel = room ? channelFor(room) : CONTROL_CHANNEL;
      await bus.publish(
        channel,
        sealEnvelope(
          { type, senderId: sender.id, seq: sender.next(), sentAt: Date.now(), room, payload },
          keys.active,
          channel,
          LIMITS,
        ),
      );
    },
  };
}

describe('reconnecting to the bus (§6.5)', () => {
  it('after a loss: re-subscribes everything, both sides catch up, presence is shared again', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    const b = await node(hub);
    const ca = await a.open();
    const cb = await b.open();
    await para(ca, 'before');
    await until(() => text(cb).includes('before'), 'first edit on B');
    b.owned.set(ROOM, new Set([31]));
    applyAwarenessUpdate(
      doc(cb).awareness,
      encodeAwareness([{ clientId: 31, clock: 1, state: { user: { id: UID } } }]),
      'conn',
    );
    await until(() => doc(ca).awareness.getStates().has(31), 'presence on A');

    b.bus.down();
    expect(b.fanout.health().state).toBe('bus-down');
    await para(ca, 'missed by B'); // B isn't subscribed: lost for B
    await para(cb, 'unpublished from B'); // the publish fails: B's room is marked
    await settle();
    expect(b.fanout.metrics.publishFailures).toBeGreaterThan(0);
    expect(text(cb)).not.toContain('missed by B');

    b.bus.restore();
    await until(() => text(cb).includes('missed by B'), 'B caught up');
    await until(() => text(ca).includes('unpublished from B'), 'A caught up');
    expect(text(ca)).toBe(text(cb));
    expect(b.fanout.metrics.busLost).toBe(1);
    expect(b.fanout.metrics.resubscribes).toBe(1);
    expect(b.fanout.metrics.lastRecoveryMs).toBeGreaterThanOrEqual(0);
    expect(b.fanout.metrics.syncRepairs).toBeGreaterThan(0);
    expect(b.fanout.health().state).toBe('ok');
    // Live again, both ways.
    await para(cb, 'live after');
    await until(() => text(ca).includes('live after'), 'live edit reaches A');
  });

  it('several instances losing and regaining the bus at once all converge', async () => {
    const hub = new MemoryHub();
    const ns = [await node(hub), await node(hub), await node(hub)];
    const cs = await Promise.all(ns.map((n) => n.open()));
    await para(cs[0]!, 'shared');
    await until(() => cs.every((c) => text(c).includes('shared')), 'everyone has it');
    for (const n of ns) n.bus.down();
    for (const [i, c] of cs.entries()) await para(c, `offline ${i}`);
    for (const n of ns) n.bus.restore();
    await until(
      () => cs.every((c) => [0, 1, 2].every((i) => text(c).includes(`offline ${i}`))),
      'all converge',
    );
    expect(new Set(cs.map(text)).size).toBe(1);
    for (const n of ns) expect(n.fanout.metrics.resubscribes).toBe(1);
  });

  it('retries with backoff while subscribing fails, and restarts if the bus is lost again', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    const b = await node(hub);
    const ca = await a.open();
    const cb = await b.open();
    const subscribe = b.bus.subscribe.bind(b.bus);
    let failures = 2;
    b.bus.subscribe = async (channel) => {
      if (failures-- > 0) throw new Error('refused');
      return subscribe(channel);
    };
    b.bus.down();
    await para(ca, 'during');
    b.bus.restore();
    await until(() => b.fanout.metrics.resubscribeFailures >= 1, 'a failed attempt');
    // Lost again while retrying: that attempt stops; the next ready starts over.
    b.bus.down();
    b.bus.restore();
    await until(() => text(cb).includes('during'), 'B caught up', 8_000);
    expect(b.fanout.metrics.busLost).toBe(2);
    expect(b.fanout.health().state).toBe('ok');
  });

  it('a subscribe that failed without any loss (start, or a load) is retried by the tick', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    const bus = hub.connect();
    const subscribe = bus.subscribe.bind(bus);
    let fail = true;
    bus.subscribe = async (channel) => {
      if (fail) throw new Error('refused');
      return subscribe(channel);
    };
    const c = new Fanout({
      bus,
      keyring: sharedKeys,
      limits: LIMITS,
      logger: pino({ level: 'silent' }),
      validate: (d, u) => validateUpdate(d, u, model),
      ownsClient: () => false,
      ownedClients: () => [],
      maxSkewMs: 30_000,
      initialSyncMs: 100,
      remoteStoreDelayMs: 0,
      heartbeatMs: HEARTBEAT_MS,
    });
    await c.start();
    expect(c.health().state).toBe('bus-down');
    const hp = new Hocuspocus({ quiet: true, debounce: 0, extensions: [c] });
    const cc = await hp.openDirectConnection(ROOM, {});
    connections.push(cc);
    const ca = await a.open();
    await para(ca, 'from A');
    fail = false;
    await until(() => c.health().state === 'ok', 'tick re-subscribed');
    await until(() => text(cc).includes('from A'), 'caught up after re-subscribing');
    await c.stop();
  });

  it('a failed publish while the bus is up is caught up at the next tick', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    const b = await node(hub);
    const ca = await a.open();
    const cb = await b.open();
    const publish = a.bus.publish.bind(a.bus);
    let failNext = true;
    a.bus.publish = async (channel, message) => {
      if (failNext && message.readUInt8(5) === MessageType.UPDATE) {
        failNext = false;
        throw new Error('blip');
      }
      return publish(channel, message);
    };
    await para(ca, 'blipped');
    await until(() => text(cb).includes('blipped'), 'repaired by the tick');
    expect(a.fanout.metrics.publishFailures).toBe(1);
    // Healed by the tick's catch-up (whose echo also settles the watchdog), not by a reset.
    await sleep(6 * HEARTBEAT_MS);
    expect(a.fanout.metrics.watchdogResets).toBe(0);
  });
});

describe('anti-entropy and catch-up (§6.5)', () => {
  it('heals a message the bus dropped silently', async () => {
    const hub = new MemoryHub();
    const a = await node(hub, { antiEntropyMs: 200 });
    const b = await node(hub, { antiEntropyMs: 200 });
    const ca = await a.open();
    const cb = await b.open();
    let dropped = 0;
    hub.plan = (_c, m, _from, to) => {
      if (to === b.bus && m.readUInt8(5) === MessageType.UPDATE && dropped === 0) {
        dropped++;
        return [];
      }
      return [0];
    };
    await para(ca, 'dropped once');
    await settle();
    expect(text(cb)).not.toContain('dropped once');
    await until(() => text(cb).includes('dropped once'), 'anti-entropy healed it');
    // Either side's round heals it (A's request brings B's answer and A's second half).
    expect(a.fanout.metrics.antiEntropyRounds + b.fanout.metrics.antiEntropyRounds).toBeGreaterThan(
      0,
    );
    expect(b.fanout.metrics.syncRepairs).toBeGreaterThan(0);
  });

  it('delayed and duplicated catch-up messages converge, applied once', async () => {
    const hub = new MemoryHub();
    hub.ordered = false;
    const a = await node(hub);
    const b = await node(hub);
    const ca = await a.open();
    const cb = await b.open();
    b.bus.down();
    for (let i = 0; i < 5; i++) await para(ca, `p${i}`);
    hub.plan = (_c, m) => {
      const type = m.readUInt8(5);
      return type === MessageType.SYNC_REPLY || type === MessageType.SYNC_REQUEST
        ? [150, 0, 300]
        : [0];
    };
    b.bus.restore();
    await until(() => [0, 1, 2, 3, 4].every((i) => text(cb).includes(`p${i}`)), 'caught up');
    await sleep(400);
    expect(text(cb)).toBe(text(ca));
    // The copies were refused as replays wherever they arrived.
    const replays = (n: Node) => n.fanout.metrics.rejected['replay'] ?? 0;
    expect(replays(a) + replays(b)).toBeGreaterThan(0);
  });

  it('delta catch-up equals the full state, over random histories with deletions', async () => {
    for (let seed = 1; seed <= 5; seed++) {
      const hub = new MemoryHub();
      const a = await node(hub);
      const b = await node(hub);
      const room = `ws:01a27bff-b68b-7d6c-8162-2d99b2abf0${String(seed).padStart(2, '0')}:doc:01a27bff-b68b-7cfa-a2cc-0fe788ee2622`;
      const ca = await a.open(room);
      const cb = await b.open(room);
      let r = seed * 7919;
      const rand = (n: number) => {
        r = (r * 48271) % 2147483647;
        return r % n;
      };
      for (let i = 0; i < 10; i++) await para(rand(2) ? ca : cb, `shared ${i}`);
      await until(() => text(ca) === text(cb), `seed ${seed}: in step`);
      b.bus.down();
      for (let i = 0; i < 30; i++) {
        const c = rand(2) ? ca : cb;
        const frag = doc(c).getXmlFragment('default');
        if (frag.length > 0 && rand(3) === 0) {
          await c.transact((d) => d.getXmlFragment('default').delete(rand(frag.length), 1));
        } else {
          await para(c, `edit ${seed}.${i}`, rand(frag.length + 1));
        }
      }
      // The reference: both full states merged.
      const full = new Y.Doc();
      Y.applyUpdate(full, Y.encodeStateAsUpdate(doc(ca)));
      Y.applyUpdate(full, Y.encodeStateAsUpdate(doc(cb)));
      b.bus.restore();
      const want = full.getXmlFragment('default').toString();
      await until(() => text(ca) === want && text(cb) === want, `seed ${seed}: converged`);
      expect(Y.encodeStateVector(doc(ca))).toEqual(Y.encodeStateVector(full));
      expect(Y.encodeStateVector(doc(cb))).toEqual(Y.encodeStateVector(full));
      for (const n of nodes.splice(0)) await n.fanout.stop();
      for (const c of connections.splice(0)) await c.disconnect().catch(() => undefined);
    }
  }, 30_000);
});

describe('heartbeats and keys (§3.5)', () => {
  it('peers are known from heartbeats, forgotten when silent or leaving', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    const b = await node(hub);
    await until(() => a.fanout.health().peers === 1, 'B seen');
    expect(b.fanout.metrics.heartbeatsSent).toBeGreaterThan(0);
    expect(a.fanout.metrics.heartbeatsReceived).toBeGreaterThan(0);
    // Silent (its heartbeats stop arriving): forgotten after three periods.
    hub.plan = (_c, _m, from) => (from === b.bus ? [] : [0]);
    await until(() => a.fanout.health().peers === 0, 'B forgotten', 2_000);
    hub.plan = () => [0];
    await until(() => a.fanout.health().peers === 1, 'B back');
    await b.fanout.stop(); // INSTANCE_LEAVING
    await until(() => a.fanout.health().peers === 0, 'B left');
    expect(a.fanout.snapshot()['peers']).toBe(0);
  });

  it('mismatched keys: degraded (never failing), logged without secrets, no data loss, healed', async () => {
    const hub = new MemoryHub();
    const otherSecret = Buffer.alloc(32, 9);
    const otherKeys = Keyring.of(otherSecret);
    const a = await node(hub);
    const b = await node(hub, { keyring: otherKeys });
    const ca = await a.open();
    const cb = await b.open();
    await until(() => a.fanout.health().state === 'key-mismatch', 'A sees the mismatch');
    await until(() => b.fanout.health().state === 'key-mismatch', 'B sees it too');
    expect(Object.keys(a.fanout.health())).toEqual(['state', 'peers']); // nothing more there
    const h = a.fanout.keyStatus();
    expect(h.unknownKeyPeers).toEqual([
      { sender: b.fanout.sender.idHex, keyId: otherKeys.active.idHex },
    ]);
    expect(a.fanout.metrics.keyMismatch).toBe(1);
    expect(a.fanout.metrics.keyMismatchEvents).toBe(1);
    // Each instance keeps its own edits (stored by each); they don't cross.
    await para(ca, 'on A');
    await para(cb, 'on B');
    await sleep(150);
    expect(text(ca)).not.toContain('on B');
    expect(text(cb)).not.toContain('on A');
    // No secret in any log line: neither key's secret, in hex or base64, nor key material.
    const all = [...a.logs, ...b.logs].join('\n');
    expect(all).toContain('fan-out key mismatch');
    for (const secret of [otherSecret]) {
      expect(all).not.toContain(secret.toString('hex'));
      expect(all).not.toContain(secret.toString('base64'));
    }
    // Fixed: B is replaced by an instance with A's keys (keys come from configuration, §3.4).
    await b.fanout.stop();
    const b2 = await node(hub);
    const cb2 = await b2.open();
    await para(cb2, 'on B2');
    await until(() => a.fanout.health().state === 'ok', 'keys match again');
    expect(a.logs.join('\n')).toContain('keys match again');
    await until(() => text(cb2).includes('on A') && text(ca).includes('on B2'), 'converged');
  });

  it('a peer that does not accept our key is a mismatch too; bounded tables', async () => {
    const hub = new MemoryHub();
    const a = await node(hub, { heartbeatMs: 10_000 }); // nobody expires during the test
    const spy = hub.connect();
    const peer = outsider(spy);
    // Signs with a key A accepts, but lists only another key id as accepted.
    await peer.send(MessageType.HEARTBEAT, '', encodeHeartbeat([Buffer.alloc(8, 1)]));
    await until(() => a.fanout.health().state === 'key-mismatch', 'mismatch');
    expect(a.fanout.keyStatus().peersRejectingOurKey).toEqual([peer.sender.idHex]);
    // It starts accepting our key: fine again.
    await peer.send(MessageType.HEARTBEAT, '', encodeHeartbeat([sharedKeys.active.id]));
    await until(() => a.fanout.health().state === 'ok', 'match');
    // Forged unknown-key senders (unauthenticated): 16 new a minute, at most 256 kept.
    const stranger = Keyring.of(Buffer.alloc(32, 3));
    const tables = a.fanout as unknown as {
      unknownKeyPeers: Map<string, unknown>;
      peers: Map<string, unknown>;
      unknownKeyWindow: { start: number; added: number };
    };
    const forge = async (n: number) => {
      for (let i = 0; i < n; i++) {
        await outsider(spy, stranger).send(
          MessageType.HEARTBEAT,
          '',
          encodeHeartbeat([stranger.active.id]),
        );
      }
      await settle();
    };
    await forge(20);
    expect(tables.unknownKeyPeers.size).toBe(16); // this minute's share
    for (let minute = 0; minute < 20; minute++) {
      tables.unknownKeyWindow.start = Number.NEGATIVE_INFINITY; // a minute later
      await forge(16);
    }
    expect(tables.unknownKeyPeers.size).toBe(256);
    expect(a.fanout.keyStatus().unknownKeyPeers).toHaveLength(10); // shown: at most 10
    // A header claiming a live authenticated peer's id is not taken for it.
    const before = tables.unknownKeyPeers.size;
    tables.unknownKeyPeers.clear();
    tables.unknownKeyWindow.start = Number.NEGATIVE_INFINITY;
    const forged = Buffer.from(
      sealEnvelope(
        {
          type: MessageType.HEARTBEAT,
          senderId: peer.sender.id,
          seq: 1,
          sentAt: Date.now(),
          room: '',
          payload: encodeHeartbeat([stranger.active.id]),
        },
        stranger.active,
        CONTROL_CHANNEL,
        LIMITS,
      ),
    );
    await spy.publish(CONTROL_CHANNEL, forged);
    await settle();
    expect(tables.unknownKeyPeers.size).toBe(0);
    expect(before).toBe(256);
    // Authenticated peers: at most 1 024 (the replay guard refuses more senders).
    for (let i = 0; i < 1_100; i++) {
      await outsider(spy).send(MessageType.HEARTBEAT, '', encodeHeartbeat([sharedKeys.active.id]));
    }
    await settle();
    expect(tables.peers.size).toBe(1_024);
    // A truncated control message with an unknown key changes nothing.
    await spy.publish(CONTROL_CHANNEL, Buffer.alloc(10));
    await a.fanout.stop();
    expect(a.fanout.health().state).toBe('stopped');
  });

  it('rotation (§3.4): every step keeps peers in one group, no mismatch at any point', async () => {
    const hub = new MemoryHub();
    const OLD = Buffer.alloc(32, 21);
    const NEW = Buffer.alloc(32, 22);
    const steps: [Buffer, Buffer[]][] = [
      [OLD, []],
      [OLD, [NEW]], // 1
      [NEW, [OLD]], // 2
      [NEW, []], // 3
    ];
    // Two instances; each step restarts them one at a time (rolling).
    let x = await node(hub, { keyring: Keyring.of(...steps[0]!) });
    let y = await node(hub, { keyring: Keyring.of(...steps[0]!) });
    let cx = await x.open();
    let cy = await y.open();
    let n = 0;
    const edit = async () => {
      n++;
      await para(cx, `x${n}`);
      await para(cy, `y${n}`);
      await until(
        () => text(cx).includes(`y${n}`) && text(cy).includes(`x${n}`),
        `live edits cross (${n})`,
      );
    };
    await edit();
    for (const [active, accepted] of steps.slice(1)) {
      for (const which of ['x', 'y'] as const) {
        const old = which === 'x' ? x : y;
        const keep = which === 'x' ? cy : cx;
        await old.fanout.stop();
        const fresh = await node(hub, { keyring: Keyring.of(active, accepted) });
        const c = await fresh.open();
        // The restarted instance's document comes back from its peer (no database here).
        await until(() => text(c) === text(keep), `restarted ${which} caught up`);
        if (which === 'x') {
          x = fresh;
          cx = c;
        } else {
          y = fresh;
          cy = c;
        }
        await edit();
        await sleep(3 * HEARTBEAT_MS);
        expect(x.fanout.health().state).toBe('ok');
        expect(y.fanout.health().state).toBe('ok');
      }
    }
    expect(x.fanout.metrics.keyMismatchEvents + y.fanout.metrics.keyMismatchEvents).toBe(0);
    expect(x.fanout.metrics.watchdogResets + y.fanout.metrics.watchdogResets).toBe(0);
  }, 30_000);

  it('emergency rotation (steps 2 and 3 back to back) splits live views briefly, then heals', async () => {
    const hub = new MemoryHub();
    const OLD = Buffer.alloc(32, 31);
    const NEW = Buffer.alloc(32, 32);
    const x = await node(hub, { keyring: Keyring.of(OLD) });
    const y = await node(hub, { keyring: Keyring.of(OLD) });
    const cx = await x.open();
    const cy = await y.open();
    await para(cx, 'start');
    await until(() => text(cy).includes('start'), 'in step');
    // x goes straight to NEW only: y (OLD only) and x can't read each other.
    await x.fanout.stop();
    const x2 = await node(hub, { keyring: Keyring.of(NEW) });
    const cx2 = await x2.open();
    await para(cx2, 'x2 alone');
    await until(() => y.fanout.health().state === 'key-mismatch', 'y sees it');
    // y follows: keys match; live editing resumes and what each did merges.
    await para(cy, 'y alone');
    await y.fanout.stop();
    const y2 = await node(hub, { keyring: Keyring.of(NEW) });
    const cy2 = await y2.open();
    await until(() => text(cy2).includes('x2 alone'), 'y2 caught up from x2');
    await para(cy2, 'together');
    await until(() => text(cx2).includes('together'), 'live again');
  }, 15_000);
});

describe('recovery edges', () => {
  it.each(['room', 'control'])(
    'lost again just as a %s subscription came back: that round stops, the next one finishes',
    async (which) => {
      const hub = new MemoryHub();
      const a = await node(hub);
      const b = await node(hub);
      const ca = await a.open();
      const cb = await b.open();
      const subscribe = b.bus.subscribe.bind(b.bus);
      let dropAfter = true;
      b.bus.subscribe = async (channel) => {
        await subscribe(channel);
        if (dropAfter && (channel === CONTROL_CHANNEL) === (which === 'control')) {
          dropAfter = false;
          b.bus.down(); // acknowledged, then the connection drops
        }
      };
      b.bus.down();
      await para(ca, 'meanwhile');
      b.bus.restore();
      await until(() => b.fanout.metrics.busLost === 2, 'second loss');
      expect(b.fanout.metrics.resubscribes).toBe(0);
      b.bus.restore();
      await until(() => text(cb).includes('meanwhile'), 'caught up');
      expect(b.fanout.metrics.resubscribes).toBe(1);
      const beats = b.fanout.metrics.heartbeatsReceived;
      await until(() => b.fanout.metrics.heartbeatsReceived > beats, 'control channel live again');
      expect(b.fanout.metrics.watchdogResets).toBe(0); // recovered properly, not by the watchdog
    },
  );

  it('a tick during a slow re-subscribe waits for it; only the room was missing', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    const bus = hub.connect();
    const subscribe = bus.subscribe.bind(bus);
    let failRoom = true;
    bus.subscribe = async (channel) => {
      if (channel !== CONTROL_CHANNEL) {
        if (failRoom) {
          failRoom = false;
          throw new Error('refused once');
        }
        await sleep(4 * HEARTBEAT_MS); // slow: ticks happen meanwhile
      }
      return subscribe(channel);
    };
    const b = await node(hub, { bus } as never);
    const cb = await b.open(); // its room channel failed: degraded, control fine
    expect(b.fanout.health().state).toBe('bus-down');
    const ca = await a.open();
    await para(ca, 'later');
    await until(() => b.fanout.health().state === 'ok', 're-subscribed by the tick');
    await until(() => text(cb).includes('later'), 'caught up');
    expect(b.fanout.metrics.resubscribes).toBe(1);
  });

  it('documents still loading are left out of resyncs and anti-entropy', async () => {
    const hub = new MemoryHub();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow: Extension = {
      priority: 900,
      async onLoadDocument() {
        await gate;
      },
    };
    const a = await node(hub, { antiEntropyMs: 20 }, [slow]);
    const opening = a.open();
    await until(() => a.fanout.snapshot()['rooms'] === 1, 'room loading');
    const sent = a.fanout.metrics.syncRequestsSent;
    a.bus.down();
    a.bus.restore();
    await until(() => a.fanout.metrics.resubscribes === 1, 'resubscribed');
    await sleep(60);
    expect(a.fanout.metrics.syncRequestsSent).toBe(sent);
    expect(a.fanout.metrics.antiEntropyRounds).toBe(0);
    release();
    await opening;
  });

  it(
    'anti-entropy waits while the bus is down; a stopped instance ignores the bus',
    { timeout: 20_000 },
    async () => {
      const hub = new MemoryHub();
      const a = await node(hub, { antiEntropyMs: 20 });
      await a.open();
      a.bus.down();
      await sleep(4 * HEARTBEAT_MS);
      expect(a.fanout.metrics.antiEntropyRounds).toBe(0);
      a.bus.restore();
      // Alone, its catch-up after the reconnect gets no answer and is retried 3 times (every 2 s),
      // each pushing the 2 s request throttle: anti-entropy resumes within about 8 s.
      await until(() => a.fanout.metrics.antiEntropyRounds > 0, 'anti-entropy resumes', 12_000);
      // A ready event while nothing is missing changes nothing (Redis's first connect).
      const ready = (a.bus as unknown as { ready: (() => void)[] }).ready;
      const resubscribes = a.fanout.metrics.resubscribes;
      for (const h of ready) h();
      await settle();
      expect(a.fanout.metrics.resubscribes).toBe(resubscribes);
      await a.fanout.stop();
      a.bus.isUp = true;
      a.bus.down();
      a.bus.restore();
      expect(a.fanout.metrics.busLost).toBe(1);
    },
  );

  it('keys matching again resyncs at most every 5 s; awareness answers at most once a second', async () => {
    const hub = new MemoryHub();
    const a = await node(hub, { heartbeatMs: 10_000 });
    const ca = await a.open();
    a.owned.set(ROOM, new Set([41]));
    applyAwarenessUpdate(
      doc(ca).awareness,
      encodeAwareness([{ clientId: 41, clock: 1, state: { user: { id: UID } } }]),
      'conn',
    );
    await settle();
    const spy = hub.connect();
    await spy.subscribe(channelFor(ROOM));
    const peer = outsider(spy);
    const flip = async (accepts: boolean) => {
      await peer.send(
        MessageType.HEARTBEAT,
        '',
        encodeHeartbeat([accepts ? sharedKeys.active.id : Buffer.alloc(8, 1)]),
      );
      await settle();
    };
    await flip(false);
    await flip(true); // match again: resync (requests, queries, own presence)
    const afterFirst = a.fanout.metrics.syncRequestsSent;
    const published = a.fanout.metrics.awarenessPublished;
    await flip(false);
    await flip(true); // within 5 s: no second resync
    expect(a.fanout.metrics.syncRequestsSent).toBe(afterFirst);
    expect(a.fanout.metrics.keyMismatchEvents).toBe(2);
    // Awareness queries: one answer serves every peer, at most once a second.
    await peer.send(MessageType.AWARENESS_QUERY, ROOM, new Uint8Array(0));
    await peer.send(MessageType.AWARENESS_QUERY, ROOM, new Uint8Array(0));
    await settle();
    expect(a.fanout.metrics.awarenessPublished).toBe(published);
  });
});

describe('reconnect latency', () => {
  it('recovery starts on the ready event, not at the next tick', async () => {
    const hub = new MemoryHub();
    const a = await node(hub, { heartbeatMs: 10_000 });
    const b = await node(hub, { heartbeatMs: 10_000 });
    const ca = await a.open();
    const cb = await b.open();
    b.bus.down();
    await para(ca, 'quick');
    b.bus.restore();
    await until(() => text(cb).includes('quick'), 'caught up well before a tick', 1_000);
  });

  it('failed attempts are retried with backoff, not at the next tick', async () => {
    const hub = new MemoryHub();
    const a = await node(hub, { heartbeatMs: 10_000 });
    const b = await node(hub, { heartbeatMs: 10_000 });
    const ca = await a.open();
    const cb = await b.open();
    const subscribe = b.bus.subscribe.bind(b.bus);
    let failures = 3; // backoff 100 + 200 + 400 ms
    b.bus.subscribe = async (channel) => {
      if (failures-- > 0) throw new Error('refused');
      return subscribe(channel);
    };
    b.bus.down();
    await para(ca, 'persistent');
    b.bus.restore();
    await until(() => text(cb).includes('persistent'), 'caught up after retries', 3_000);
    expect(b.fanout.metrics.resubscribeFailures).toBeGreaterThanOrEqual(1);
  });

  it('lost and back again during an attempt: a new attempt follows at once', async () => {
    const hub = new MemoryHub();
    const a = await node(hub, { heartbeatMs: 10_000 });
    const b = await node(hub, { heartbeatMs: 10_000 });
    const ca = await a.open();
    const cb = await b.open();
    const subscribe = b.bus.subscribe.bind(b.bus);
    let gate: (() => void) | undefined;
    let hold = true;
    b.bus.subscribe = async (channel) => {
      if (hold) {
        hold = false;
        await new Promise<void>((r) => (gate = r));
      }
      return subscribe(channel);
    };
    b.bus.down();
    await para(ca, 'again');
    b.bus.restore(); // attempt 1 starts and hangs on its first subscribe
    await until(() => gate !== undefined, 'attempt 1 waiting');
    b.bus.down();
    b.bus.restore(); // joins attempt 1 (resubscribeAgain)
    gate!();
    await until(() => text(cb).includes('again'), 'the follow-up attempt finished', 2_000);
  });

  it('a leaving peer is forgotten at once, not after three silent periods', async () => {
    const hub = new MemoryHub();
    const a = await node(hub, { heartbeatMs: 10_000 });
    const b = await node(hub, { heartbeatMs: 10_000 });
    await until(() => a.fanout.health().peers === 1, 'B seen');
    await b.fanout.stop();
    await until(() => a.fanout.health().peers === 0, 'B gone', 500);
  });

  it('a second catch-up request within a second is answered when it asks from another state', async () => {
    const hub = new MemoryHub();
    const a = await node(hub, { heartbeatMs: 10_000 });
    const b = await node(hub, { heartbeatMs: 10_000 });
    const ca = await a.open();
    const cb = await b.open();
    await para(cb, 'seen'); // B's client is known to A: later state vectors keep their length
    await until(() => text(ca).includes('seen'), 'in step');
    const reconnect = async () => {
      const before = a.fanout.metrics.syncRepliesSent;
      b.bus.down();
      b.bus.restore();
      await until(
        () => b.fanout.metrics.resubscribes > 0 && a.fanout.metrics.syncRepliesSent > before,
        'answered',
        1_000,
      ).catch(() => undefined);
    };
    await reconnect(); // request 1: answered
    // B's next edit never reaches A live.
    hub.plan = (_c, m, from) =>
      from === b.bus && m.readUInt8(5) === MessageType.UPDATE ? [] : [0];
    await para(cb, 'hidden');
    await settle();
    expect(text(ca)).not.toContain('hidden');
    await reconnect(); // request 2, same peer, < 1 s later, new state vector of the same length
    await until(() => text(ca).includes('hidden'), 'A got it through the two-way delta', 1_000);
  });
});

/**
 * A catch-up reply lost with the requester's bus, asked for again within a second (found by the
 * storm test). The repeat looked identical to the first request and was ignored; another peer's
 * answer then cleared the requester's catch-up, and an edit stayed missing while all said `ok`.
 * No heartbeat runs here, so no retry can repair it: only the reply that was asked for again.
 */
describe('a lost catch-up reply, asked for again within a second', () => {
  const quiet = { heartbeatMs: 30_000, watchdogMs: 30_000 };

  it('lost answer: the peer that ignored the repeat still gets the requester’s offline edit', async () => {
    const hub = new MemoryHub();
    const a = await node(hub, quiet);
    const b = await node(hub, quiet);
    const c = await node(hub, quiet);
    const [ca, cb, cc] = [await a.open(), await b.open(), await c.open()];
    await para(cb, 'before');
    await until(() => [ca, cc].every((x) => text(x).includes('before')), 'in step');
    a.bus.down();
    await para(ca, 'offline');
    await settle(); // its publish failed
    expect(a.fanout.metrics.publishFailures).toBeGreaterThan(0);
    // A is back and asks; both answer, but A's bus drops again before the answers arrive.
    const type = (m: Buffer) => m.readUInt8(5);
    hub.plan = (_ch, m, _from, to) =>
      to === a.bus && type(m) === MessageType.SYNC_REPLY ? [] : [0];
    const sent = [b, c].map((n) => n.fanout.metrics.syncRepliesSent);
    a.bus.restore();
    await until(
      () => [b, c].every((n, i) => n.fanout.metrics.syncRepliesSent > sent[i]!),
      'both answered',
    );
    a.bus.down();
    // C's copy changes and B hasn't heard: B's answer would be identical, C's is not.
    hub.plan = (_ch, m, from, to) =>
      from === c.bus && to === b.bus && type(m) === MessageType.UPDATE ? [] : [0];
    await para(cc, 'meanwhile');
    await settle();
    a.bus.restore();
    await until(() => text(cc).includes('offline'), 'C has it');
    await until(() => text(cb).includes('offline'), 'B has it too', 3_000);
    await until(() => new Set([ca, cb, cc].map(text)).size === 1, 'converged');
    expect(a.fanout.metrics.syncRetries).toBe(0);
  });

  it('lost delta: the second half whose publish failed is sent when the peer answers again', async () => {
    const hub = new MemoryHub();
    const a = await node(hub, quiet);
    const b = await node(hub, quiet);
    const [ca, cb] = [await a.open(), await b.open()];
    await para(cb, 'before');
    await until(() => text(ca).includes('before'), 'in step');
    a.bus.down();
    await para(ca, 'offline');
    await settle();
    // B's budget window begins well before A asks, so B's held answer reaches A within a second of
    // the lost delta (else that limit would have run out by then).
    await sleep(1_050);
    await outsider(hub.connect()).send(
      MessageType.SYNC_REQUEST,
      ROOM,
      encodeSyncRequest(Y.encodeStateVector(new Y.Doc())),
    );
    await sleep(500);
    // B's answer reaches A, whose bus drops as it publishes what B lacks.
    const publish = a.bus.publish.bind(a.bus);
    let lost = 0;
    a.bus.publish = async (channel, message) => {
      if (lost === 0 && message.readUInt8(5) === MessageType.SYNC_REPLY) {
        lost++;
        a.bus.down();
      }
      return publish(channel, message);
    };
    a.bus.restore();
    await until(() => lost === 1 && !a.bus.up, 'the delta is lost');
    await settle();
    expect(text(cb)).not.toContain('offline');
    a.bus.restore();
    await until(() => text(cb).includes('offline'), 'B has it', 4_000);
    expect(text(ca)).toBe(text(cb));
    expect(a.fanout.metrics.syncRetries).toBe(0);
  });
});

/** Regression tests for the independent review of M2d (spec §16.2). */
describe('review findings (§16.2)', () => {
  it('E1: subscriptions gone while the connection looks fine: the watchdog reconnects', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    const b = await node(hub);
    const ca = await a.open();
    const cb = await b.open();
    await para(ca, 'before');
    await until(() => text(cb).includes('before'), 'in step');
    b.bus.dropSilently(); // no lost event
    await para(ca, 'after the silent loss');
    await until(() => b.fanout.metrics.watchdogResets >= 1, 'noticed');
    expect(b.bus.reconnects).toBe(1);
    await until(() => text(cb).includes('after the silent loss'), 'healed');
    await until(() => b.fanout.health().state === 'ok', 'healthy again');
    await sleep(6 * HEARTBEAT_MS);
    expect(b.fanout.metrics.watchdogResets).toBe(1); // and quiet once healed
    expect(a.fanout.metrics.watchdogResets).toBe(0);
  });

  it('E1: one document channel gone silently: re-subscribed after its next publish', async () => {
    const hub = new MemoryHub();
    const a = await node(hub, { antiEntropyMs: 100 });
    const b = await node(hub, { antiEntropyMs: 100 });
    const ca = await a.open();
    const cb = await b.open();
    await para(ca, 'before');
    await until(() => text(cb).includes('before'), 'in step');
    b.bus.dropSilently(channelFor(ROOM));
    await para(ca, 'missed');
    await until(() => text(cb).includes('missed'), 'healed (anti-entropy, watchdog)', 8_000);
    expect(b.fanout.metrics.watchdogResets).toBe(1);
    expect(b.bus.reconnects).toBe(0); // only that channel
    expect(b.bus.channels.has(channelFor(ROOM))).toBe(true);
  }, 12_000);

  it('E1: every publish failing while the bus looks up: reconnected after three periods', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    const b = await node(hub);
    const ca = await a.open();
    const cb = await b.open();
    const publish = b.bus.publish.bind(b.bus);
    let blackholed = true;
    b.bus.publish = async (channel, message) => {
      if (blackholed) throw new Error('Command timed out');
      return publish(channel, message);
    };
    await para(cb, 'stuck on B');
    await until(() => b.fanout.metrics.watchdogResets >= 1, 'noticed');
    expect(b.bus.reconnects).toBe(1);
    blackholed = false;
    await until(() => text(ca).includes('stuck on B'), 'caught up');
    // A single failure is not a loss: no further reset once publishes work.
    await sleep(6 * HEARTBEAT_MS);
    expect(b.fanout.metrics.watchdogResets).toBe(1);
  });

  it('E1: publishes that fail late (a command timeout): the bus is reconnected, not one document re-subscribed', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    const b = await node(hub);
    const ca = await a.open();
    const cb = await b.open();
    const publish = b.bus.publish.bind(b.bus);
    let blackholed = true;
    // The document's echo is awaited from before the publish, its failure known 60 ms later: in
    // between, the echo alone is overdue.
    b.bus.publish = async (channel, message) => {
      if (!blackholed) return publish(channel, message);
      await sleep(60);
      throw new Error('Command timed out');
    };
    await para(cb, 'stuck on B');
    await until(() => b.fanout.metrics.watchdogResets >= 1, 'noticed');
    expect(b.bus.reconnects).toBe(1);
    blackholed = false;
    await until(() => text(ca).includes('stuck on B'), 'caught up');
    expect(b.logs.some((l) => l.includes('document channel silent'))).toBe(false);
  });

  it('E1: overdue echoes while every publish fails are one fault: judged at any moment, never per document', async () => {
    const hub = new MemoryHub();
    let now = 1_000;
    const b = await node(hub, { heartbeatMs: 60_000, watchdogMs: 1_000, mono: () => now });
    const cb = await b.open();
    await settle();
    b.bus.publish = async () => {
      now += 1; // sealing and failing take time: the failure is noted after the echo is armed
      throw new Error('Command timed out');
    };
    await para(cb, 'stuck on B');
    await settle();
    const internal = b.fanout as unknown as {
      watchdog(): boolean;
      echoWaits: Map<string, number>;
      failingSince: number;
    };
    const armed = internal.echoWaits.get(channelFor(ROOM))!;
    expect(internal.failingSince).toBeGreaterThan(armed);
    now = armed + 1_000.5; // the echo is overdue, the failing publishes not quite
    expect(internal.watchdog()).toBe(false);
    expect(b.fanout.metrics.watchdogResets).toBe(0);
    now = internal.failingSince + 1_000.5;
    expect(internal.watchdog()).toBe(true);
    expect(b.fanout.metrics.watchdogResets).toBe(1);
    expect(b.bus.reconnects).toBe(1);
  });

  for (const publisherToo of [true, false]) {
    it(`E1: a dead subscriber that looks up (${publisherToo ? 'and publisher' : 'publisher fine'}): a document re-subscribe that can't succeed ends in a reconnect`, async () => {
      const hub = new MemoryHub();
      const a = await node(hub);
      const b = await node(hub);
      const ca = await a.open();
      const cb = await b.open();
      const publish = b.bus.publish.bind(b.bus);
      const subscribe = b.bus.subscribe.bind(b.bus);
      const reconnect = b.bus.reconnect.bind(b.bus);
      let dead = true; // until the connections are replaced
      const timeout = async () => {
        await sleep(200); // longer than the watchdog's limit (150 ms)
        throw new Error('Command timed out');
      };
      if (publisherToo) b.bus.publish = (c, m) => (dead ? timeout() : publish(c, m));
      b.bus.subscribe = (c) => (dead ? timeout() : subscribe(c));
      b.bus.reconnect = () => {
        dead = false;
        reconnect();
      };
      b.bus.dropSilently();
      await para(cb, 'typed on B');
      await para(ca, 'typed on A');
      await until(() => b.bus.reconnects >= 1, 'connections replaced', 3_000);
      await until(
        () => text(ca) === text(cb) && text(ca).includes('typed on B'),
        'converged',
        3_000,
      );
      expect(text(cb)).toContain('typed on A');
      await until(() => b.fanout.health().state === 'ok', 'healthy again');
    });
  }

  it('E1: a document re-subscribe that keeps failing while everything else works: the bus is reconnected', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    const b = await node(hub);
    const ca = await a.open();
    const cb = await b.open();
    const subscribe = b.bus.subscribe.bind(b.bus);
    const reconnect = b.bus.reconnect.bind(b.bus);
    let dead = true; // until the connections are replaced
    b.bus.subscribe = async (channel) => {
      if (!dead) return subscribe(channel);
      await sleep(200); // longer than the watchdog's limit (150 ms)
      throw new Error('Command timed out');
    };
    b.bus.reconnect = () => {
      dead = false;
      reconnect();
    };
    // Heartbeats keep coming back and publishes work, so the watchdog has no reason of its own to
    // reconnect: only the re-subscribe can notice (whatever the timing).
    b.bus.dropSilently(channelFor(ROOM));
    await para(cb, 'typed on B');
    await para(ca, 'typed on A');
    await until(() => b.bus.reconnects >= 1, 'connections replaced', 3_000);
    expect(b.logs.filter((l) => l.includes('no subscription succeeds'))).toHaveLength(1);
    expect(b.logs.some((l) => l.includes('no longer come back'))).toBe(false);
    expect(b.logs.some((l) => l.includes('every publish fails'))).toBe(false);
    await until(() => text(ca) === text(cb) && text(cb).includes('typed on A'), 'converged', 3_000);
    expect(text(ca)).toContain('typed on B');
    await until(() => b.fanout.health().state === 'ok', 'healthy again');
  });

  it('E1: a late publish for a document no longer open waits for no echo', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    await a.open();
    const internal = a.fanout as unknown as {
      echoWaits: Map<string, number>;
      publish(
        channel: string,
        type: MessageType,
        room: string,
        payload: Uint8Array,
      ): Promise<boolean>;
    };
    await internal.publish(
      channelFor(OTHER_ROOM),
      MessageType.SYNC_REQUEST,
      OTHER_ROOM,
      encodeSyncRequest(new Uint8Array([0])),
    );
    expect(internal.echoWaits.has(channelFor(OTHER_ROOM))).toBe(false);
    await sleep(6 * HEARTBEAT_MS);
    expect(a.fanout.metrics.watchdogResets).toBe(0);
  });

  it('a peer that rejected our key and then went silent no longer counts as a mismatch', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    const peer = outsider(hub.connect());
    await peer.send(MessageType.HEARTBEAT, '', encodeHeartbeat([Buffer.alloc(8, 1)]));
    await until(() => a.fanout.health().state === 'key-mismatch', 'mismatch');
    // No more heartbeats from it: forgotten after three periods.
    await until(() => a.fanout.health().state === 'ok', 'silent peer forgotten', 2_000);
    expect(a.fanout.keyStatus().peersRejectingOurKey).toEqual([]);
  });

  it('E2: a document whose subscribe fails during a resubscribe is retried; health tells', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    const b = await node(hub);
    await a.open();
    await b.open();
    const subscribe = b.bus.subscribe.bind(b.bus);
    let slowControl = false;
    let failOther = true;
    b.bus.subscribe = async (channel) => {
      if (slowControl && channel === CONTROL_CHANNEL) {
        slowControl = false;
        await sleep(100); // the resubscribe barrier is still running
      }
      if (failOther && channel === channelFor(OTHER_ROOM)) {
        failOther = false;
        throw new Error('timed out');
      }
      return subscribe(channel);
    };
    b.bus.down();
    slowControl = true;
    b.bus.restore();
    const cbo = await b.open(OTHER_ROOM); // its own subscribe fails during the barrier
    await until(() => b.fanout.metrics.resubscribes >= 1, 'resubscribe finished');
    await until(() => b.bus.channels.has(channelFor(OTHER_ROOM)), 'other room subscribed');
    const cao = await a.open(OTHER_ROOM);
    await para(cao, 'on A, other room');
    await until(() => text(cbo).includes('on A, other room'), 'live in the other room');
    // (`catching-up` until the other room's recovery catch-up is answered: M4.)
    await until(() => b.fanout.health().state === 'ok', 'health ok', 8_000);
  });

  it('E3: one sender id flooding requests leaves an honest first sync its share', async () => {
    const hub = new MemoryHub();
    const a = await node(hub, { heartbeatMs: 10_000 });
    const ca = await a.open();
    await para(ca, 'unsaved on A');
    const mallory = outsider(hub.connect());
    let i = 1;
    let flooding = true;
    const flood = (async () => {
      while (flooding) {
        for (let k = 0; k < 9; k++) {
          const sv = Y.encodeStateVector(new Map([[i++, 0]]) as never);
          await mallory.send(MessageType.SYNC_REQUEST, ROOM, encodeSyncRequest(sv));
        }
        await sleep(20);
      }
    })();
    await sleep(50);
    const b = await node(hub, { heartbeatMs: 10_000 });
    const cb = await b.open();
    expect(text(cb)).toContain('unsaved on A'); // in the first sync already
    flooding = false;
    await flood;
    expect(a.fanout.metrics.syncRepliesThrottled).toBeGreaterThan(0);
  });

  it('E3: an unanswered catch-up is asked again', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    const ca = await a.open();
    await para(ca, 'unsaved on A');
    await sleep(20); // published and gone before B subscribes: only a catch-up brings it
    let dropped = 0;
    hub.plan = (_c, m, from, to) => {
      if (m.readUInt8(5) === MessageType.SYNC_REPLY && from !== to && dropped < 1) {
        dropped++;
        return [];
      }
      return [0];
    };
    const b = await node(hub);
    const cb = await b.open(); // first answer lost: the first sync times out
    expect(b.fanout.metrics.initialSyncTimeouts).toBe(1);
    await until(() => text(cb).includes('unsaved on A'), 'asked again', 4_000);
    expect(b.fanout.metrics.syncRetries).toBeGreaterThanOrEqual(1);
  });

  it('E3: retries stop after three unanswered attempts', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    const ca = await a.open();
    await para(ca, 'x');
    await sleep(20);
    // (Own copies still arrive: a bus that drops those trips the watchdog, as it should.)
    hub.plan = (_c, m, from, to) =>
      m.readUInt8(5) === MessageType.SYNC_REPLY && from !== to ? [] : [0];
    const b = await node(hub);
    await b.open();
    await until(() => b.fanout.metrics.syncRetries === 3, 'three retries', 10_000);
    await sleep(2_500);
    expect(b.fanout.metrics.syncRetries).toBe(3);
    expect(a.fanout.metrics.watchdogResets + b.fanout.metrics.watchdogResets).toBe(0);
  }, 15_000);

  it('E4: a resync within the interval is postponed, not dropped', async () => {
    const hub = new MemoryHub();
    const a = await node(hub, { heartbeatMs: 10_000 });
    await a.open();
    const peer = outsider(hub.connect());
    const internal = a.fanout as unknown as { lastResyncAll: number };
    const sent = () => a.fanout.metrics.syncRequestsSent;
    await peer.send(MessageType.HEARTBEAT, '', encodeHeartbeat([Buffer.alloc(8, 1)]));
    await settle();
    internal.lastResyncAll = performance.now() - 29_800; // the last resync was ~30 s ago
    const before = sent();
    await peer.send(MessageType.HEARTBEAT, '', encodeHeartbeat([sharedKeys.active.id]));
    await settle();
    expect(sent()).toBe(before); // not now
    await until(() => sent() > before, 'postponed resync ran', 1_000);
  });

  it('E5: /health has no effects', async () => {
    const hub = new MemoryHub();
    const a = await node(hub, { heartbeatMs: 10_000 });
    await a.open();
    const internal = a.fanout as unknown as {
      unknownKeyPeers: Map<string, { keyId: string; seen: number }>;
    };
    internal.unknownKeyPeers.set('ff'.repeat(16), { keyId: '00'.repeat(8), seen: -1e9 });
    const sent = a.fanout.metrics.syncRequestsSent;
    for (let i = 0; i < 5; i++) a.fanout.health();
    expect(internal.unknownKeyPeers.size).toBe(1); // nothing pruned or recomputed by reading
    expect(a.fanout.metrics.syncRequestsSent).toBe(sent);
  });

  it('E6: no second half when the responder lacks nothing (deletions included)', async () => {
    const hub = new MemoryHub();
    const a = await node(hub, { heartbeatMs: 10_000, antiEntropyMs: 100 });
    const b = await node(hub, { heartbeatMs: 10_000 });
    const ca = await a.open();
    const cb = await b.open();
    await para(ca, 'one');
    await para(ca, 'two');
    await ca.transact((d) => d.getXmlFragment('default').delete(0, 1));
    await until(() => text(cb) === text(ca), 'converged');
    const replies = a.fanout.metrics.syncRepliesSent;
    const answered = b.fanout.metrics.syncRepliesSent;
    await until(() => b.fanout.metrics.syncRepliesSent > answered, 'a round answered', 4_000);
    await settle();
    expect(a.fanout.metrics.syncRepliesSent).toBe(replies);
  }, 10_000);

  it('E6: a deletion the responder lacks is still sent', async () => {
    const hub = new MemoryHub();
    const a = await node(hub, { heartbeatMs: 10_000, antiEntropyMs: 100 });
    const b = await node(hub, { heartbeatMs: 10_000 });
    const ca = await a.open();
    const cb = await b.open();
    await para(ca, 'one');
    await para(ca, 'two');
    await until(() => text(cb) === text(ca), 'converged');
    hub.plan = (_c, m, from, to) =>
      from === a.bus && to === b.bus && m.readUInt8(5) === MessageType.UPDATE ? [] : [0];
    await ca.transact((d) => d.getXmlFragment('default').delete(0, 1)); // B never sees it live
    await settle();
    expect(text(cb)).not.toBe(text(ca));
    await until(() => text(cb) === text(ca), 'deletion delivered by the second half', 4_000);
  }, 10_000);
});

/** A stored document state: one paragraph. */
function storedState(textValue: string): Uint8Array {
  const d = new Y.Doc();
  const p = new Y.XmlElement('paragraph');
  p.insert(0, [new Y.XmlText(textValue)]);
  d.getXmlFragment('default').insert(0, [p]);
  return Y.encodeStateAsUpdate(d);
}

/** A peer `a` whose control messages to `b` can be cut (it goes silent for b). */
function silenceable(hub: MemoryHub) {
  const state = {
    cut: false,
    a: undefined as MemoryBus | undefined,
    b: undefined as MemoryBus | undefined,
  };
  hub.plan = (channel, _m, from, to) =>
    state.cut && from === state.a && to === state.b && channel === CONTROL_CHANNEL ? [] : [0];
  return state;
}

/** A stand-in for the database's update log, with marks as `readSince` gives them. */
function fakeDb() {
  const rows = new Map<string, Uint8Array[]>();
  const reads: Array<{ name: string; mark: string | undefined }> = [];
  return {
    reads,
    store(name: string, update: Uint8Array) {
      rows.set(name, [...(rows.get(name) ?? []), update]);
    },
    read: async (name: string, mark: string | undefined) => {
      reads.push({ name, mark });
      const all = rows.get(name) ?? [];
      const from = mark === undefined ? all.length : Number(mark); // (a load has the rest)
      const fresh = all.slice(from);
      return { update: fresh.length ? Y.mergeUpdates(fresh) : null, mark: String(all.length) };
    },
  };
}

describe('M4: faster detection, reconciliation with the database, honest health', () => {
  it('a silent loss is noticed by the probing watchdog well before three heartbeat periods', async () => {
    const hub = new MemoryHub();
    const a = await node(hub, { heartbeatMs: 1_000, watchdogMs: 300 });
    await until(() => a.fanout.health().state === 'ok', 'up');
    await sleep(200);
    const t0 = Date.now();
    a.bus.dropSilently(); // everything, the connection still "up"
    await until(() => a.fanout.metrics.watchdogResets >= 1, 'noticed', 1_500);
    const took = Date.now() - t0;
    expect(took).toBeLessThan(1_500); // the old rule: 3 × 1 s plus a tick
    expect(a.fanout.metrics.watchdogProbes).toBeGreaterThan(0);
    await until(() => a.fanout.health().state !== 'bus-down', 'recovered');
  });

  it('an idle control channel is probed: a silent loss is noticed even with heartbeats a minute apart', async () => {
    const hub = new MemoryHub();
    const a = await node(hub, { heartbeatMs: 60_000, watchdogMs: 300 });
    await sleep(400);
    a.bus.dropSilently();
    await until(() => a.fanout.metrics.watchdogResets >= 1, 'noticed by a probe', 1_500);
    expect(a.fanout.metrics.watchdogProbes).toBeGreaterThan(0);
  });

  it('health: each condition alone says catching-up', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    await a.open();
    const f = a.fanout as unknown as {
      failingSince: number | undefined;
      rooms: Map<string, { dirty: boolean; catchUp: unknown; readBack: { failures: number } }>;
    };
    const room = f.rooms.get(ROOM)!;
    await until(() => a.fanout.health().state === 'ok', 'ok');
    const alone = (set: () => void, unset: () => void) => {
      set();
      const state = a.fanout.health().state;
      unset();
      return state;
    };
    expect(
      alone(
        () => (f.failingSince = 1),
        () => (f.failingSince = undefined),
      ),
    ).toBe('catching-up');
    expect(
      alone(
        () => (room.dirty = true),
        () => (room.dirty = false),
      ),
    ).toBe('catching-up');
    expect(
      alone(
        () => (room.catchUp = { since: 0, tries: 0 }),
        () => (room.catchUp = undefined),
      ),
    ).toBe('catching-up');
    expect(
      alone(
        () => (room.readBack.failures = 1),
        () => (room.readBack.failures = 0),
      ),
    ).toBe('catching-up');
    expect(a.fanout.health().state).toBe('ok');
  });

  it('a new instance learns of existing ones at once, not at their next heartbeat', async () => {
    const hub = new MemoryHub();
    const a = await node(hub, { heartbeatMs: 60_000 });
    await sleep(50);
    const b = await node(hub, { heartbeatMs: 60_000 });
    await until(() => b.fanout.health().peers === 1, 'B knows A', 1_000);
    expect(a.fanout.health().peers).toBe(1);
    // A third newcomer within the second: the introductions are postponed, not dropped.
    const sent = a.fanout.metrics.heartbeatsSent;
    const c = await node(hub, { heartbeatMs: 60_000 });
    await until(() => a.fanout.health().peers === 2, 'A knows C', 1_000);
    expect(a.fanout.metrics.heartbeatsSent).toBe(sent); // not yet: within A's second
    await until(() => c.fanout.health().peers === 2, 'C knows both', 2_000);
    expect(a.fanout.metrics.heartbeatsSent).toBe(sent + 1); // one, postponed
    await b.fanout.stop();
    await c.fanout.stop(); // stopping clears a pending introduction
  });

  it('a peer gone silent: stored edits read back at once, and edits it stores later at the next round', async () => {
    const hub = new MemoryHub();
    const s = silenceable(hub);
    const db = fakeDb();
    const a = await node(hub);
    const b = await node(hub, { readStored: db.read });
    s.a = a.bus;
    s.b = b.bus;
    await until(() => b.fanout.health().peers === 1, 'B hears A');
    const cb = await b.open();
    await b.open(OTHER_ROOM);
    await until(() => db.reads.length === 2, 'marks set at load');
    expect(db.reads.every((r) => r.mark === undefined)).toBe(true);
    const sent = b.bus.sent.filter((m) => m.channel === channelFor(ROOM)).length;
    db.store(ROOM, storedState('stored by A, never published'));
    s.cut = true;
    await until(() => b.fanout.health().state === 'catching-up', 'urgent read pending');
    await until(() => text(cb).includes('stored by A, never published'), 'read back');
    expect(b.fanout.metrics.readBackRepairs).toBe(1);
    // Both open documents are read (ROOM's text can arrive before OTHER_ROOM's read is made).
    await until(() => db.reads.length === 4, 'both open documents read');
    expect(db.reads.slice(2).map((r) => r.mark)).toEqual(['0', '0']); // incremental
    // Neither republished nor stored again (STORED_ORIGIN).
    expect(b.bus.sent.filter((m) => m.channel === channelFor(ROOM)).length).toBe(sent);
    await until(() => b.fanout.health().state === 'ok', 'done');
    // A, already forgotten, stores more and never publishes it: the next round reads it.
    db.store(ROOM, storedState('stored later'));
    await sleep(5_100); // the gap after the last read
    (b.fanout as unknown as { antiEntropy(): void }).antiEntropy();
    await until(() => text(cb).includes('stored later'), 'read at the round');
    expect(b.fanout.health().state).toBe('ok'); // routine rounds don't flip health
  }, 20_000);

  it('a peer saying goodbye: open documents read back at once (its last publishes may have failed)', async () => {
    const hub = new MemoryHub();
    const db = fakeDb();
    const a = await node(hub);
    const b = await node(hub, { readStored: db.read });
    await until(() => b.fanout.health().peers === 1, 'B hears A');
    const cb = await b.open();
    await until(() => db.reads.length === 1, 'mark set');
    await sleep(5_100);
    db.store(ROOM, storedState('stored before leaving'));
    await a.fanout.stop();
    await until(() => text(cb).includes('stored before leaving'), 'read back on goodbye');
  }, 15_000);

  it('reads: deduplicated, spaced, at most four at once, failures retried with backoff and shown in health', async () => {
    const hub = new MemoryHub();
    const s = silenceable(hub);
    let running = 0;
    let most = 0;
    let failNext = 0;
    const gates: (() => void)[] = [];
    const calls: string[] = [];
    let gated = false;
    const a = await node(hub);
    const b = await node(hub, {
      readStored: async (name) => {
        calls.push(name);
        running++;
        most = Math.max(most, running);
        if (gated) await new Promise<void>((r) => gates.push(r));
        running--;
        if (failNext > 0) {
          failNext--;
          throw new Error('db down');
        }
        return { update: null, mark: '0' };
      },
    });
    s.a = a.bus;
    s.b = b.bus;
    await until(() => b.fanout.health().peers === 1, 'B hears A');
    const rooms = Array.from({ length: 6 }, (_, i) => `${ROOM.slice(0, -2)}${String(10 + i)}`);
    const conns = [];
    for (const r of rooms) conns.push(await b.open(r));
    await until(() => calls.length === 6, 'marks set');
    await sleep(5_100);
    gated = true;
    s.cut = true;
    await until(() => gates.length === 4, 'four at once');
    expect(b.fanout.health().state).toBe('catching-up');
    const internalsOf = b.fanout as unknown as {
      scheduleReadBack(room: unknown, urgent: boolean): void;
      rooms: Map<string, { readBack: { again: boolean } }>;
    };
    // Asked again: the running ones read once more afterwards; the two waiting don't.
    for (const r of rooms) internalsOf.scheduleReadBack(internalsOf.rooms.get(r), true);
    expect(rooms.map((r) => internalsOf.rooms.get(r)!.readBack.again)).toEqual([
      true,
      true,
      true,
      true,
      false,
      false,
    ]);
    await conns[5]!.disconnect(); // closed while queued: skipped
    failNext = 1; // the first to finish fails
    gated = false;
    while (gates.length > 0) {
      gates.shift()!();
      await sleep(5);
    }
    await until(() => b.fanout.metrics.readBackFailures === 1, 'one failed');
    expect(most).toBe(4);
    expect(b.fanout.health().state).toBe('catching-up'); // until the retry succeeds
    // Retried by itself, after a 10 s backoff (5 s × 2).
    const before = calls.length;
    await sleep(5_500);
    expect(calls.length).toBe(before + 3); // three `again` reads; the failed one waits longer
    await until(() => b.fanout.health().state === 'ok', 'retry succeeded', 8_000);
    expect(b.fanout.metrics.readBacks).toBe(6 + 5 + 3 + 1);
    for (const c of conns.slice(0, 5)) await c.disconnect(); // closing clears pending timers
  }, 30_000);

  it('a read whose document closes, or whose instance stops, meanwhile applies nothing', async () => {
    const hub = new MemoryHub();
    const gates: (() => void)[] = [];
    const b = await node(hub, {
      readStored: async () => {
        await new Promise<void>((r) => gates.push(r));
        return { update: storedState('late'), mark: '1' };
      },
    });
    const c1 = await b.open();
    const c2 = await b.open(OTHER_ROOM);
    await until(() => gates.length === 2, 'reading');
    await c1.disconnect();
    gates.shift()!();
    await sleep(20);
    await b.fanout.stop();
    gates.shift()!();
    await sleep(20);
    expect(text(c2)).not.toContain('late');
    expect(b.fanout.metrics.readBackRepairs).toBe(0);
  });

  it('no read without a reader, nor for a room that is not open here', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    const room = { name: 'x', readBack: { queued: false } };
    (a.fanout as unknown as { scheduleReadBack(r: unknown, u: boolean): void }).scheduleReadBack(
      room,
      true,
    );
    expect(room.readBack.queued).toBe(false);
    const b = await node(hub, { readStored: async () => ({ update: null, mark: '0' }) });
    (b.fanout as unknown as { scheduleReadBack(r: unknown, u: boolean): void }).scheduleReadBack(
      room,
      true,
    );
    expect(room.readBack.queued).toBe(false);
  });

  it('read-back content that breaks the content rules is applied as on a load, and logged', async () => {
    const hub = new MemoryHub();
    const bad = new Y.Doc();
    bad.getXmlFragment('default').insert(0, [new Y.XmlElement('script')]);
    let first = true;
    const b = await node(hub, {
      readStored: async () => {
        if (first) {
          first = false;
          return { update: null, mark: '0' };
        }
        return { update: Y.encodeStateAsUpdate(bad), mark: '1' };
      },
    });
    const cb = await b.open();
    await until(() => !first, 'mark');
    await sleep(5_100);
    (b.fanout as unknown as { antiEntropy(): void }).antiEntropy();
    await until(() => b.fanout.metrics.readBackInvalid === 1, 'flagged');
    expect(b.fanout.metrics.readBackRepairs).toBe(1);
    expect(b.logs.some((l) => l.includes('breaks the content rules'))).toBe(true);
    void cb;
  }, 12_000);

  it('a read-back that brings what deferred updates wait for applies them', async () => {
    const hub = new MemoryHub();
    const src = new Y.Doc();
    const p = new Y.XmlElement('paragraph');
    src.getXmlFragment('default').insert(0, [p]);
    const parent = Y.encodeStateAsUpdate(src);
    const sv = Y.encodeStateVector(src);
    p.insert(0, [new Y.XmlText('child')]);
    const child = Y.encodeStateAsUpdate(src, sv);
    let reads = 0;
    const a = await node(hub, {
      readStored: async () =>
        ++reads === 1
          ? { update: Y.encodeStateAsUpdate(new Y.Doc()), mark: '0' } // nothing new: no repair
          : { update: parent, mark: '1' },
    });
    const ca = await a.open();
    await until(() => reads === 1, 'mark');
    const o = outsider(hub.connect());
    await o.send(MessageType.UPDATE, ROOM, child);
    await until(() => a.fanout.deferredCount(ROOM) === 1, 'deferred');
    await sleep(5_100);
    (a.fanout as unknown as { antiEntropy(): void }).antiEntropy();
    await until(() => text(ca).includes('child'), 'deferred applied after the read-back');
    expect(a.fanout.deferredCount(ROOM)).toBe(0);
  }, 12_000);

  it('the watchdog takes an event-loop stall for what it is, not for a lost subscription', async () => {
    const hub = new MemoryHub();
    const a = await node(hub, { heartbeatMs: 1_000, watchdogMs: 300 });
    await until(() => a.fanout.health().state === 'ok', 'up');
    await sleep(200);
    const echoWaits = (a.fanout as unknown as { echoWaits: Map<string, number> }).echoWaits;
    echoWaits.set('awaited', -1); // an echo awaited across the stall
    const end = Date.now() + 900;
    while (Date.now() < end) {
      /* a synchronous stall (a large merge, GC) */
    }
    await sleep(30);
    expect(echoWaits.get('awaited')).toBeGreaterThan(0); // a fresh window, not a loss
    echoWaits.delete('awaited');
    await sleep(400);
    expect(a.fanout.metrics.watchdogStalls).toBeGreaterThanOrEqual(1);
    expect(a.fanout.metrics.watchdogResets).toBe(0);
  });

  it('health says catching-up while a failed publish is unrepaired, and ok once repaired', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    const b = await node(hub);
    const ca = await a.open();
    const cb = await b.open();
    const publish = b.bus.publish.bind(b.bus);
    let failing = true;
    b.bus.publish = async (channel, message) => {
      if (failing && channel === channelFor(ROOM)) throw new Error('timeout');
      return publish(channel, message);
    };
    await para(cb, 'unpublished');
    await until(() => b.fanout.metrics.publishFailures >= 1, 'failed');
    expect(b.fanout.health().state).toBe('catching-up');
    failing = false;
    await until(() => text(ca).includes('unpublished'), 'repaired');
    await until(() => b.fanout.health().state === 'ok', 'ok');
  });

  it('health: catching-up while updates wait for content, and while peers hold a document that never answers', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    const ca = await a.open();
    // A deferred update (its parent never came).
    const src = new Y.Doc();
    const p = new Y.XmlElement('paragraph');
    src.getXmlFragment('default').insert(0, [p]);
    const sv = Y.encodeStateVector(src);
    p.insert(0, [new Y.XmlText('child')]);
    const child = Y.encodeStateAsUpdate(src, sv);
    const o = outsider(hub.connect());
    await o.send(MessageType.UPDATE, ROOM, child);
    await until(() => a.fanout.deferredCount(ROOM) === 1, 'deferred');
    expect(a.fanout.health().state).toBe('catching-up');
    void ca;
    // A peer subscribed to the document that never answers: once retries run out, unsynced.
    const mute = hub.connect();
    await mute.subscribe(channelFor(OTHER_ROOM));
    const internalsOf = a.fanout as unknown as {
      rooms: Map<string, { unsynced: boolean; catchUp: unknown }>;
      markUnsyncedIfShared(room: unknown): Promise<void>;
      antiEntropy(): void;
    };
    await a.open(OTHER_ROOM);
    const other = internalsOf.rooms.get(OTHER_ROOM)!;
    await internalsOf.markUnsyncedIfShared(other);
    expect(other.unsynced).toBe(true);
    // Anti-entropy never sets it, and leaves it while peers are there.
    internalsOf.antiEntropy();
    await sleep(50);
    expect(other.unsynced).toBe(true);
    // A document still loading counts for nothing yet.
    const fresh = await node(hub);
    const freshRooms = (fresh.fanout as unknown as { rooms: Map<string, unknown> }).rooms;
    freshRooms.set('loading', { state: 'loading', dirty: true });
    expect(fresh.fanout.health().state).toBe('ok');
    freshRooms.delete('loading');
    // Nobody else there any more: the next anti-entropy round clears it.
    await mute.unsubscribe(channelFor(OTHER_ROOM));
    internalsOf.antiEntropy();
    await until(() => !other.unsynced, 'cleared when alone');
    // The bus failing: left as it is.
    other.unsynced = true;
    a.bus.down();
    await internalsOf.markUnsyncedIfShared(other);
    expect(other.unsynced).toBe(true);
    // Closed meanwhile: nothing to mark.
    const ghost = { name: 'gone', channel: channelFor('gone'), unsynced: false };
    a.bus.restore();
    await until(() => a.fanout.health().state !== 'bus-down', 'back');
    await internalsOf.markUnsyncedIfShared(ghost);
    expect(ghost.unsynced).toBe(false);
  });

  it('catch-up retries run out with peers holding the document: unsynced until a reply comes', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    const mute = hub.connect(); // subscribed, never answers
    await mute.subscribe(channelFor(ROOM));
    await a.open();
    const room = (a.fanout as unknown as { rooms: Map<string, { unsynced: boolean }> }).rooms.get(
      ROOM,
    )!;
    await until(() => room.unsynced, 'unsynced after the retries', 12_000);
    expect(a.fanout.health().state).toBe('catching-up');
    const b = await node(hub);
    await b.open(); // a real peer: it answers the next request
    (a.fanout as unknown as { antiEntropy(): void }).antiEntropy();
    await until(() => !room.unsynced, 'a reply clears it', 5_000);
  }, 20_000);

  it('NUMSUB failing after the retries ran out: assumed shared (unsynced), not ok', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    await a.open();
    const room = a.fanout as unknown as {
      rooms: Map<string, { unsynced: boolean }>;
      markUnsyncedIfShared(r: unknown): Promise<void>;
    };
    a.bus.subscribers = async () => {
      throw new Error('timeout');
    };
    await room.markUnsyncedIfShared(room.rooms.get(ROOM));
    expect(room.rooms.get(ROOM)!.unsynced).toBe(true);
    expect(a.fanout.health().state).toBe('catching-up');
  });
});
