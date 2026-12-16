import { type DirectConnection, Hocuspocus } from '@hocuspocus/server';
import pino from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { applyAwarenessUpdate } from 'y-protocols/awareness';
import type * as Y from 'yjs';
import { validateUpdate } from '../../src/content/validate-update.js';
import { encodeAwareness, type AwarenessEntry } from '../../src/fanout/awareness.js';
import {
  CONTROL_CHANNEL,
  channelFor,
  type Limits,
  MessageType,
  sealEnvelope,
} from '../../src/fanout/envelope.js';
import { Fanout, type FanoutOptions } from '../../src/fanout/fanout.js';
import { Sender } from '../../src/fanout/replay.js';
import { documentContentModel } from '@syncspace/shared/editor';
import { type MemoryBus, MemoryHub } from '../support/memory-bus.js';
import { keyring as newKeyring, ROOM } from './support.js';

/**
 * Presence across instances (Phase 5 M3; spec §4.4, §17): cleanup when a peer leaves, goes silent
 * or the bus is lost; a newly opened document learns who is there; stale, duplicated, delayed,
 * reordered and spoofed presence messages; removals that were missed. Real Hocuspocus instances
 * on the in-process test bus.
 */

const model = documentContentModel();
const LIMITS: Limits = { maxUpdateBytes: 64_000, maxDocumentBytes: 256_000 };
const UID = '0190d7a4-5f3b-7c2e-9a1d-3b4c5d6e7f80';
const UID2 = '0190d7a4-5f3b-7c2e-9a1d-3b4c5d6e7f81';
const HEARTBEAT_MS = 50;
const sharedKeys = newKeyring();

interface Node {
  hp: Hocuspocus;
  fanout: Fanout;
  bus: MemoryBus;
  owned: Map<string, Set<number>>;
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
  const owned = new Map<string, Set<number>>();
  const fanout = new Fanout({
    bus,
    keyring: sharedKeys,
    limits: LIMITS,
    logger: pino({ level: 'silent' }),
    validate: (d, u) => validateUpdate(d, u, model),
    ownsClient: (name, id) => owned.get(name)?.has(id) ?? false,
    ownedClients: (name) => [...(owned.get(name) ?? [])],
    maxSkewMs: 30_000,
    initialSyncMs: 300,
    remoteStoreDelayMs: 0,
    heartbeatMs: HEARTBEAT_MS,
    antiEntropyMs: 60_000,
    ...opts,
  });
  const hp = new Hocuspocus({ quiet: true, debounce: 0, extensions: [fanout] });
  const n: Node = {
    hp,
    fanout,
    bus,
    owned,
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

type AwarenessDoc = Y.Doc & { awareness: import('y-protocols/awareness').Awareness };
function aw(c: DirectConnection): AwarenessDoc['awareness'] {
  return (c as unknown as { document: AwarenessDoc }).document.awareness;
}

/** A local connection on `n` sets (or, with null, removes) its presence for `id`. */
async function local(
  n: Node,
  c: DirectConnection,
  id: number,
  clock: number,
  user: string | null,
): Promise<void> {
  const ids = n.owned.get(ROOM) ?? new Set<number>();
  n.owned.set(ROOM, ids);
  if (user === null) ids.delete(id);
  else ids.add(id);
  applyAwarenessUpdate(
    aw(c),
    encodeAwareness([
      { clientId: id, clock, state: user === null ? null : { user: { id: user } } },
    ]),
    'connection',
  );
  for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); // the hooks run
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, what: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await sleep(5);
  }
}

function outsider(bus: MemoryBus) {
  const sender = new Sender();
  return {
    sender,
    async send(type: MessageType, room: string, payload: Uint8Array): Promise<void> {
      const channel = room ? channelFor(room) : CONTROL_CHANNEL;
      await bus.publish(
        channel,
        sealEnvelope(
          { type, senderId: sender.id, seq: sender.next(), sentAt: Date.now(), room, payload },
          sharedKeys.active,
          channel,
          LIMITS,
        ),
      );
    },
    presence(entries: AwarenessEntry[]): Promise<void> {
      return this.send(MessageType.AWARENESS, ROOM, encodeAwareness(entries));
    },
  };
}

function roomOf(n: Node): {
  remoteClients: Map<number, string>;
  presumedGone: Map<number, { owner: string | undefined; floor: number }>;
  recentRemovals: Map<number, number>;
} {
  return (n.fanout as unknown as { rooms: Map<string, never> }).rooms.get(ROOM)!;
}

function awarenessSent(n: Node): number {
  return n.bus.sent.filter((m) => m.channel === channelFor(ROOM)).length;
}

describe('who is there (M3)', () => {
  it('a document opened on another instance shows the presence already there, without waiting for a renewal', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    const ca = await a.open();
    await local(a, ca, 101, 3, UID);
    const b = await node(hub);
    const cb = await b.open(); // its load asks who is there
    await until(() => aw(cb).getStates().has(101), 'A’s user shown on B');
    expect(aw(cb).getStates().get(101)).toEqual({ user: { id: UID } });
  });

  it('a lone instance asks nobody', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    await a.open();
    await sleep(50);
    expect(a.bus.sent.filter((m) => m.channel === channelFor(ROOM))).toHaveLength(0);
  });
});

describe('cleanup across instances (M3)', () => {
  it('bus lost: peers’ presence goes after one heartbeat period (no frozen cursors), and comes back after the resubscribe with its old clock', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    const b = await node(hub);
    const ca = await a.open();
    const cb = await b.open();
    await local(a, ca, 101, 5, UID);
    await until(() => aw(cb).getStates().has(101), '101 on B');
    b.bus.down();
    expect(aw(cb).getStates().has(101)).toBe(true); // a blip doesn't flicker
    await until(() => !aw(cb).getStates().has(101), 'removed after the grace');
    expect(b.fanout.metrics.presenceRemoved).toBe(1);
    expect(roomOf(b).presumedGone.get(101)).toEqual({ owner: a.fanout.sender.idHex, floor: 5 });
    // Below the floor (a delayed older state, or a key holder's clock 0): never shown, and the
    // clock is never left missing for Hocuspocus to encode (review M3-F1).
    const k = outsider(hub.connect());
    await k.presence([{ clientId: 101, clock: 0, state: { user: { id: UID } } }]);
    await sleep(30);
    expect(aw(cb).getStates().has(101)).toBe(false);
    expect(aw(cb).meta.has(101)).toBe(true);
    b.bus.restore();
    // A's answer carries clock 5, below the removal's 6: shown anyway (the presumption lapses).
    await until(() => aw(cb).getStates().has(101), '101 back on B');
    expect(roomOf(b).presumedGone.has(101)).toBe(false);
    expect(roomOf(b).remoteClients.get(101)).toBe(a.fanout.sender.idHex);
  });

  it('a silent peer’s users go after three heartbeat periods; they show again with its next message', async () => {
    const hub = new MemoryHub();
    let cut = false;
    const a = await node(hub);
    const b = await node(hub);
    hub.plan = (channel, _m, from, to) =>
      cut && from === a.bus && to === b.bus && channel === CONTROL_CHANNEL ? [] : [0];
    await until(() => b.fanout.health().peers === 1, 'B hears A');
    const ca = await a.open();
    const cb = await b.open();
    await local(a, ca, 101, 5, UID);
    await until(() => aw(cb).getStates().has(101), '101 on B');
    cut = true; // A crashed or lost Redis, as far as B can tell
    await until(() => !aw(cb).getStates().has(101), 'removed on B', 2_000);
    expect(b.fanout.health().peers).toBe(0);
    cut = false; // it was only stalled: its next heartbeat makes B ask (review M3-F5)
    await until(() => aw(cb).getStates().has(101), 'back on B');
  });

  it('a removal a peer missed is published again: with the next answer, a reconnect, a failed publish', async () => {
    const hub = new MemoryHub();
    let dropRoom = false;
    const a = await node(hub);
    const b = await node(hub);
    hub.plan = (channel, _m, from) =>
      dropRoom && from === a.bus && channel === channelFor(ROOM) ? [] : [0];
    const ca = await a.open();
    const cb = await b.open();
    await local(a, ca, 101, 5, UID);
    await until(() => aw(cb).getStates().has(101), '101 on B');
    dropRoom = true;
    await local(a, ca, 101, 6, null); // the user left (or was revoked): the removal is lost
    await sleep(30);
    expect(aw(cb).getStates().has(101)).toBe(true);
    dropRoom = false;
    await sleep(1_050); // A's answers are throttled to one a second
    const asker = outsider(hub.connect());
    await asker.send(MessageType.AWARENESS_QUERY, ROOM, new Uint8Array(0));
    await until(() => !aw(cb).getStates().has(101), 'removed on B');

    // Failed publish: A's bus down when its user leaves; the tick after the restore resends it.
    await local(a, ca, 102, 1, UID2);
    await until(() => aw(cb).getStates().has(102), '102 on B');
    a.bus.down();
    await local(a, ca, 102, 2, null);
    a.bus.restore();
    await until(() => !aw(cb).getStates().has(102), '102 removed on B');
  });

  it('removals older than the awareness timeout, or of an id shown again, are not resent', async () => {
    const hub = new MemoryHub();
    let offset = 0;
    const mono = () => performance.now() + offset;
    const a = await node(hub, { mono });
    const ca = await a.open();
    await local(a, ca, 101, 1, UID);
    await local(a, ca, 101, 2, null);
    await local(a, ca, 102, 1, UID);
    await local(a, ca, 102, 2, null);
    await local(a, ca, 103, 1, UID);
    await local(a, ca, 103, 2, null);
    await local(a, ca, 102, 3, UID); // shown again
    await until(() => roomOf(a).recentRemovals.size === 3, 'three removals noted');
    // An answer within the timeout forgets only the id shown again.
    const first = outsider(hub.connect());
    await first.send(MessageType.AWARENESS_QUERY, ROOM, new Uint8Array(0));
    await until(() => roomOf(a).recentRemovals.size === 2, '102 no longer a removal');
    expect([...roomOf(a).recentRemovals.keys()]).toEqual([101, 103]);
    await sleep(1_050); // (answers: one a second)
    aw(ca).meta.delete(103); // (defensive: nothing to encode a removal from)
    offset = 31_000;
    a.owned.set(ROOM, new Set());
    const asker = outsider(hub.connect());
    const sent = awarenessSent(a);
    await asker.send(MessageType.AWARENESS_QUERY, ROOM, new Uint8Array(0));
    await sleep(20);
    expect(roomOf(a).recentRemovals.size).toBe(0);
    expect(awarenessSent(a)).toBe(sent); // nothing left to say
    // Within the timeout but without a meta: not encoded (and nothing breaks).
    offset = 0;
    await local(a, ca, 104, 1, UID);
    await local(a, ca, 104, 2, null);
    await until(() => roomOf(a).recentRemovals.has(104), '104 noted');
    aw(ca).meta.delete(104);
    await asker.send(MessageType.AWARENESS_QUERY, ROOM, new Uint8Array(0));
    await sleep(20);
    expect(awarenessSent(a)).toBe(sent + 2); // 104's state, then its removal: no answer after
  });

  it('a browser that moved here: the peer it left drops its old state and gets ours at once', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    const ca = await a.open();
    await local(a, ca, 101, 7, UID);
    const p = outsider(hub.connect());
    await until(() => awarenessSent(a) === 1, '101 published');
    await sleep(1_050); // (answers are throttled to one a second)
    const before = awarenessSent(a);
    // The other instance's old connection for 101 closed: it publishes the removal.
    await p.presence([{ clientId: 101, clock: 8, state: null }]);
    await until(() => awarenessSent(a) === before + 1, 'A re-shared 101');
    expect(aw(ca).getStates().has(101)).toBe(true);
    // A removal of the server's own client id prompts nothing.
    await sleep(1_050);
    await p.presence([{ clientId: aw(ca).clientID, clock: 99, state: null }]);
    await sleep(20);
    expect(awarenessSent(a)).toBe(before + 1);
  });
});

describe('review findings (M3)', () => {
  it('F1/F3: after a local close, only states at or above the browser’s last clock bring it back', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    const ca = await a.open();
    await local(a, ca, 101, 7, UID);
    await local(a, ca, 101, 8, null); // its connection closed (meta 8: the browser's next is 8)
    expect(roomOf(a).presumedGone.get(101)).toEqual({ owner: undefined, floor: 7 });
    const p = outsider(hub.connect());
    await p.presence([{ clientId: 101, clock: 4, state: { user: { id: UID } } }]); // delayed
    await p.presence([{ clientId: 101, clock: 0, state: { user: { id: UID } } }]);
    await sleep(30);
    expect(aw(ca).getStates().has(101)).toBe(false);
    expect(aw(ca).meta.get(101)!.clock).toBe(8);
    await p.presence([{ clientId: 101, clock: 8, state: { user: { id: UID } } }]); // moved there
    await until(() => aw(ca).getStates().has(101), 'shown at its own next clock');
    expect(roomOf(a).presumedGone.has(101)).toBe(false);
  });

  it('F3: a removal ends a presumption', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    const ca = await a.open();
    await local(a, ca, 101, 7, UID);
    await local(a, ca, 101, 8, null);
    const p = outsider(hub.connect());
    await p.presence([{ clientId: 101, clock: 9, state: null }]);
    await sleep(20);
    expect(roomOf(a).presumedGone.has(101)).toBe(false);
  });

  it('F2: a clock jump is refused, presumed or not, so a key holder can’t bury a user', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    const b = await node(hub);
    const ca = await a.open();
    const cb = await b.open();
    await local(a, ca, 101, 5, UID);
    await until(() => aw(cb).getStates().has(101), '101 on B');
    b.bus.down();
    await until(() => roomOf(b).presumedGone.has(101), 'presumed');
    const k = outsider(hub.connect());
    b.bus.restore();
    await until(() => aw(cb).getStates().has(101), 'back');
    // Not presumed now: a jump from 5 to 2^50 is refused, and so is a removal far ahead.
    await k.presence([{ clientId: 101, clock: 2 ** 50, state: { user: { id: UID2 } } }]);
    await sleep(30);
    expect(aw(cb).getStates().get(101)).toEqual({ user: { id: UID } });
    // Presumed: the same jump past the floor is refused too.
    b.bus.down();
    await until(() => roomOf(b).presumedGone.has(101), 'presumed again');
    await k.presence([{ clientId: 101, clock: 2 ** 50, state: { user: { id: UID2 } } }]);
    await sleep(30);
    expect(aw(cb).getStates().has(101)).toBe(false);
    expect(roomOf(b).remoteClients.has(101)).toBe(false);
    b.bus.restore();
    await until(() => aw(cb).getStates().get(101) !== undefined, 'A’s user back, not buried');
    expect(aw(cb).getStates().get(101)).toEqual({ user: { id: UID } });
    // An owner's own removal far ahead of its clock is refused as well.
    await k.presence([{ clientId: 303, clock: 1, state: { user: { id: UID2 } } }]);
    await until(() => aw(cb).getStates().has(303), '303');
    await k.presence([{ clientId: 303, clock: 2 ** 40, state: null }]);
    await sleep(30);
    expect(aw(cb).getStates().has(303)).toBe(true);
  });

  it('F4: a bus blip shorter than a heartbeat period removes nobody', async () => {
    const hub = new MemoryHub();
    const a = await node(hub, { heartbeatMs: 400 });
    const b = await node(hub, { heartbeatMs: 400 });
    const ca = await a.open();
    const cb = await b.open();
    await local(a, ca, 101, 5, UID);
    await until(() => aw(cb).getStates().has(101), '101 on B');
    b.bus.down();
    b.bus.restore();
    await until(() => b.fanout.health().state === 'ok', 'back');
    await sleep(500);
    expect(b.fanout.metrics.presenceRemoved).toBe(0);
    expect(aw(cb).getStates().has(101)).toBe(true);
  });
});

describe('review findings, the edges (M3)', () => {
  it('F2: with a peer presumed gone while the bus is up, a key holder’s jump is refused; the owner’s state shows', async () => {
    const hub = new MemoryHub();
    let cut = false;
    const a = await node(hub);
    const b = await node(hub);
    hub.plan = (channel, _m, from, to) =>
      cut && from === a.bus && to === b.bus && channel === CONTROL_CHANNEL ? [] : [0];
    await until(() => b.fanout.health().peers === 1, 'B hears A');
    const ca = await a.open();
    const cb = await b.open();
    await local(a, ca, 101, 5, UID);
    await until(() => aw(cb).getStates().has(101), '101 on B');
    cut = true;
    await until(() => roomOf(b).presumedGone.has(101), 'A presumed gone');
    const k = outsider(hub.connect());
    await k.presence([{ clientId: 101, clock: 2 ** 50, state: { user: { id: UID2 } } }]);
    await sleep(30);
    expect(aw(cb).getStates().has(101)).toBe(false);
    expect(roomOf(b).presumedGone.has(101)).toBe(true);
    cut = false;
    await until(() => aw(cb).getStates().has(101), 'A’s user back');
    expect(aw(cb).getStates().get(101)).toEqual({ user: { id: UID } });
  });

  it('F2: an owner’s own state far ahead of its clock is refused', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    const ca = await a.open();
    const k = outsider(hub.connect());
    await k.presence([{ clientId: 303, clock: 1, state: { user: { id: UID } } }]);
    await until(() => aw(ca).getStates().has(303), '303');
    await k.presence([{ clientId: 303, clock: 2 ** 40, state: { user: { id: UID2 } } }]);
    await sleep(30);
    expect(aw(ca).getStates().get(303)).toEqual({ user: { id: UID } });
    await k.presence([{ clientId: 303, clock: 2, state: { user: { id: UID2 } } }]);
    await until(() => aw(ca).meta.get(303)?.clock === 2, 'a normal step applies');
  });

  it('a state removed while its connection still counts as the owner (Hocuspocus’s order) is a removal', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    const ca = await a.open();
    await local(a, ca, 101, 1, UID);
    // Hocuspocus removes the closing connection's state before Presence forgets the owner.
    applyAwarenessUpdate(aw(ca), encodeAwareness([{ clientId: 101, clock: 2, state: null }]), 'c');
    for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
    a.owned.get(ROOM)!.delete(101);
    expect(roomOf(a).recentRemovals.has(101)).toBe(true);
    const p = outsider(hub.connect()); // the browser, now on another instance
    await p.presence([{ clientId: 101, clock: 2, state: { user: { id: UID } } }]);
    await until(() => aw(ca).getStates().has(101), 'shown from its new instance');
  });
});

describe('answers and silent channels (M3)', () => {
  it('a query within the second after an answer is answered when the second ends', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    const ca = await a.open();
    await local(a, ca, 101, 1, UID);
    const asker = outsider(hub.connect());
    const base = awarenessSent(a);
    await asker.send(MessageType.AWARENESS_QUERY, ROOM, new Uint8Array(0));
    await until(() => awarenessSent(a) === base + 1, 'first answer');
    const t0 = Date.now();
    await asker.send(MessageType.AWARENESS_QUERY, ROOM, new Uint8Array(0));
    await asker.send(MessageType.AWARENESS_QUERY, ROOM, new Uint8Array(0)); // one timer only
    await until(() => awarenessSent(a) === base + 2, 'postponed answer', 3_000);
    expect(Date.now() - t0).toBeGreaterThan(500);
    await sleep(1_200);
    expect(awarenessSent(a)).toBe(base + 2);
  });

  it('a silent document channel: peers’ presence there goes with it, and comes back after', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    const b = await node(hub);
    const ca = await a.open();
    const cb = await b.open();
    await local(a, ca, 101, 1, UID);
    await until(() => aw(cb).getStates().has(101), '101 on B');
    b.bus.dropSilently(channelFor(ROOM));
    await local(b, cb, 202, 1, UID2); // B publishes there; its echo never comes
    await until(() => b.fanout.metrics.watchdogResets >= 1, 'watchdog on the channel');
    expect(b.fanout.metrics.presenceRemoved).toBeGreaterThanOrEqual(1);
    await until(() => aw(cb).getStates().has(101), '101 back on B');
  });
});

describe('stale, duplicated, delayed, reordered and spoofed presence (M3)', () => {
  it('a delayed state older than its removal is not shown, and claims nothing', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    const ca = await a.open();
    const p = outsider(hub.connect());
    const q = outsider(hub.connect());
    await p.presence([{ clientId: 9, clock: 3, state: { user: { id: UID } } }]);
    await until(() => aw(ca).getStates().has(9), '9 shown');
    await p.presence([{ clientId: 9, clock: 4, state: null }]);
    await until(() => !aw(ca).getStates().has(9), '9 removed');
    await p.presence([{ clientId: 9, clock: 2, state: { user: { id: UID } } }]); // delayed
    await sleep(20);
    expect(aw(ca).getStates().has(9)).toBe(false);
    expect(roomOf(a).remoteClients.has(9)).toBe(false);
    expect(a.fanout.metrics.awarenessStale).toBe(1);
    // So the same browser, now on another instance with its clock moving on, shows.
    await q.presence([{ clientId: 9, clock: 5, state: { user: { id: UID } } }]);
    await until(() => aw(ca).getStates().has(9), '9 via Q');
    expect(roomOf(a).remoteClients.get(9)).toBe(q.sender.idHex);
  });

  it('copies of one message apply once; a burst delivered out of order ends at the newest state', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    const ca = await a.open();
    const spy = hub.connect();
    hub.plan = (_c, _m, from) => (from === spy ? [0, 5, 10] : [0]);
    const p = outsider(spy);
    await p.presence([{ clientId: 9, clock: 1, state: { user: { id: UID } } }]);
    await until(() => aw(ca).getStates().has(9), '9 shown');
    await sleep(30);
    expect(a.fanout.metrics.awarenessApplied).toBe(1);
    expect(a.fanout.metrics.rejected['replay']).toBe(2);
    hub.ordered = false;
    let n = 0;
    hub.plan = (_c, _m, from) => (from === spy ? [[40, 10, 30, 0, 20][n++ % 5]!] : [0]);
    for (let clock = 2; clock <= 6; clock++) {
      const at = { item: { client: 1, clock } };
      const cursor = { anchor: at, head: at };
      await p.presence([{ clientId: 9, clock, state: { user: { id: UID }, cursor } }]);
    }
    await sleep(100);
    expect(aw(ca).getStates().get(9)).toEqual({
      user: { id: UID },
      cursor: {
        anchor: { item: { client: 1, clock: 6 } },
        head: { item: { client: 1, clock: 6 } },
      },
    });
  });

  it('a state set here outside fan-out is never cleared of its clock by a presumption', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    const ca = await a.open();
    const p = outsider(hub.connect());
    await p.presence([{ clientId: 9, clock: 3, state: { user: { id: UID } } }]);
    await until(() => aw(ca).getStates().has(9), '9 shown');
    a.bus.down();
    await until(() => roomOf(a).presumedGone.has(9), 'presumed');
    a.bus.restore();
    await until(() => !a.fanout.health().state.startsWith('bus'), 'back');
    applyAwarenessUpdate(
      aw(ca),
      encodeAwareness([{ clientId: 9, clock: 20, state: { user: { id: UID2 } } }]),
      'elsewhere',
    );
    // An older remote clock than the live state's: Yjs keeps the live one (its clock stays).
    await p.presence([{ clientId: 9, clock: 10, state: { user: { id: UID } } }]);
    await sleep(30);
    expect(aw(ca).getStates().get(9)).toEqual({ user: { id: UID2 } });
    await p.presence([{ clientId: 9, clock: 21, state: { user: { id: UID } } }]);
    await until(() => aw(ca).meta.get(9)?.clock === 21, 'applied over it');
  });

  it('presumptions and resendable removals stay bounded', async () => {
    const hub = new MemoryHub();
    const a = await node(hub);
    const ca = await a.open();
    const spy = hub.connect();
    for (let round = 0; round < 2; round++) {
      for (let s = 0; s < 16; s++) {
        const p = outsider(spy);
        const base = round * 100_000 + s * 1_000;
        await p.presence(
          Array.from({ length: 64 }, (_, i) => ({
            clientId: base + i,
            clock: 1,
            state: { user: { id: UID } },
          })),
        );
      }
      await until(() => roomOf(a).remoteClients.size === 1_024, `round ${round} shown`);
      a.bus.down();
      const removed = (round + 1) * 1_024;
      await until(() => a.fanout.metrics.presenceRemoved === removed, 'removed after the grace');
      expect(roomOf(a).presumedGone.size).toBe(1_024);
      a.bus.restore();
      await until(() => a.fanout.metrics.resubscribes === round + 1, 'resubscribed');
    }
    expect(roomOf(a).presumedGone.has(100_000)).toBe(true); // the newest kept
    for (let id = 50_001; id <= 51_030; id++) {
      await local(a, ca, id, 1, UID);
      await local(a, ca, id, 2, null);
    }
    await until(() => roomOf(a).recentRemovals.has(51_030), 'last removal noted');
    expect(roomOf(a).recentRemovals.size).toBe(1_024);
    expect(roomOf(a).recentRemovals.has(51_030)).toBe(true);
  });
});
