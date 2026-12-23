import { type DirectConnection, type Extension, Hocuspocus } from '@hocuspocus/server';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyAwarenessUpdate, removeAwarenessStates } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { validateUpdate } from '../../src/content/validate-update.js';
import { encodeAwareness } from '../../src/fanout/awareness.js';
import type { FanoutBus } from '../../src/fanout/bus.js';
import {
  CONTROL_CHANNEL,
  channelFor,
  type Limits,
  MessageType,
  openEnvelope,
  sealEnvelope,
} from '../../src/fanout/envelope.js';
import { FANOUT_REMOTE, Fanout, type FanoutOptions } from '../../src/fanout/fanout.js';
import { Keyring } from '../../src/fanout/keys.js';
import { decodePayload, encodeSyncReply, encodeSyncRequest } from '../../src/fanout/payloads.js';
import { Sender } from '../../src/fanout/replay.js';
import { documentContentModel } from '@syncspace/shared/editor';
import { MemoryBus, MemoryHub } from '../support/memory-bus.js';
import { keyring as newKeyring, OTHER_ROOM, ROOM } from './support.js';

/**
 * The fan-out extension in process (M2c): real Hocuspocus instances (no network) sharing a test
 * bus, the real envelope, replay guard, validator and deferral queue. Covers the receive pipeline
 * (§2.7), publish rules (§2.8), presence rules (§4.4), loading and catch-up (§6.5) and the store
 * of remote changes (§6.1).
 */

const model = documentContentModel();
const LIMITS: Limits = { maxUpdateBytes: 4_096, maxDocumentBytes: 16_384 };
const UID = '0190d7a4-5f3b-7c2e-9a1d-3b4c5d6e7f80';
const tick = () => new Promise((r) => setImmediate(r));
async function settle(n = 10): Promise<void> {
  for (let i = 0; i < n; i++) await tick();
}
async function until(check: () => boolean, what: string, ms = 3_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

interface Node {
  hp: Hocuspocus;
  fanout: Fanout;
  bus: FanoutBus;
  stores: string[];
  owned: Map<string, Set<number>>;
  logs: string[];
  conns: DirectConnection[];
  open(name?: string): Promise<DirectConnection>;
}

const nodes: Node[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const n of nodes.splice(0)) {
    for (const c of n.conns) await c.disconnect().catch(() => {});
    await n.fanout.stop().catch(() => {});
  }
});

const sharedKeys = newKeyring();

function node(
  hub: MemoryHub | FanoutBus,
  opts: Partial<FanoutOptions> = {},
  extra: Extension[] = [],
): Node {
  const bus = hub instanceof MemoryHub ? hub.connect() : hub;
  const owned = new Map<string, Set<number>>();
  const stores: string[] = [];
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
    ...opts,
  });
  const hp = new Hocuspocus({
    quiet: true,
    debounce: 0,
    extensions: [
      fanout,
      ...extra,
      {
        async onStoreDocument({ documentName }) {
          stores.push(documentName);
        },
      },
    ],
  });
  const n: Node = {
    hp,
    fanout,
    bus,
    stores,
    owned,
    logs,
    conns: [],
    async open(name = ROOM) {
      const c = await hp.openDirectConnection(name, {});
      n.conns.push(c);
      return c;
    },
  };
  nodes.push(n);
  return n;
}

function doc(
  c: DirectConnection,
): Y.Doc & { awareness: import('y-protocols/awareness').Awareness } {
  return (c as unknown as { document: never }).document;
}

function text(c: DirectConnection): string {
  return doc(c).getXmlFragment('default').toString();
}

function para(c: DirectConnection, s: string, at = 0): Promise<void> {
  return c.transact((doc) => {
    const p = new Y.XmlElement('paragraph');
    p.insert(0, [new Y.XmlText(s)]);
    doc.getXmlFragment('default').insert(at, [p]);
  });
}

/** A publisher outside the instances (a peer, or a key holder), straight onto the bus. */
class Outsider {
  readonly sender = new Sender();
  constructor(
    readonly bus: FanoutBus,
    readonly keys: Keyring = sharedKeys,
  ) {}
  seal(type: MessageType, room: string, payload: Uint8Array, sentAt = Date.now()): Buffer {
    const channel = room ? channelFor(room) : CONTROL_CHANNEL;
    return sealEnvelope(
      { type, senderId: this.sender.id, seq: this.sender.next(), sentAt, room, payload },
      this.keys.active,
      channel,
      LIMITS,
    );
  }
  async send(type: MessageType, room: string, payload: Uint8Array): Promise<Buffer> {
    const m = this.seal(type, room, payload);
    await this.bus.publish(room ? channelFor(room) : CONTROL_CHANNEL, m);
    return m;
  }
}

function paragraphUpdate(s: string, client?: number): Uint8Array {
  const d = new Y.Doc();
  if (client !== undefined) d.clientID = client;
  const p = new Y.XmlElement('paragraph');
  p.insert(0, [new Y.XmlText(s)]);
  d.getXmlFragment('default').insert(0, [p]);
  return Y.encodeStateAsUpdate(d);
}

/** Text inside a paragraph that never reaches anyone (an unknown parent). */
function orphanUpdate(seed: number): Uint8Array {
  const ghost = new Y.Doc();
  ghost.clientID = 2_000_000 + seed;
  ghost.getXmlFragment('default').insert(0, [new Y.XmlElement('paragraph')]);
  const sv = Y.encodeStateVector(ghost);
  const writer = new Y.Doc();
  writer.clientID = 3_000_000 + seed; // another client: an unknown parent, not a clock gap
  Y.applyUpdate(writer, Y.encodeStateAsUpdate(ghost));
  (writer.getXmlFragment('default').get(0) as Y.XmlElement).insert(0, [new Y.XmlText('o')]);
  return Y.encodeStateAsUpdate(writer, sv);
}

/** The SYNC_REPLY messages a node published. */
function sentReplies(n: Node): Buffer[] {
  return (n.bus as MemoryBus).sent
    .filter((m) => m.message.readUInt8(5) === MessageType.SYNC_REPLY)
    .map((m) => m.message);
}

/** A SYNC_REPLY's diff. */
function replyDiff(message: Buffer): Uint8Array {
  const opened = openEnvelope(message, channelFor(ROOM), sharedKeys, LIMITS);
  if (!opened.ok) throw new Error(opened.reason);
  const decoded = decodePayload(opened.envelope, LIMITS);
  if (!decoded.ok || decoded.payload.type !== MessageType.SYNC_REPLY)
    throw new Error('not a reply');
  return decoded.payload.diff;
}

/** Whom a SYNC_REPLY (on ROOM) is addressed to. */
function decodeTarget(message: Buffer): Buffer {
  const opened = openEnvelope(message, channelFor(ROOM), sharedKeys, LIMITS);
  if (!opened.ok) throw new Error(opened.reason);
  const decoded = decodePayload(opened.envelope, LIMITS);
  if (!decoded.ok || decoded.payload.type !== MessageType.SYNC_REPLY)
    throw new Error('not a reply');
  return decoded.payload.target;
}

/** What a reply's diff shows when applied to an empty document. */
function shownBy(message: Buffer): string {
  const d = new Y.Doc();
  Y.applyUpdate(d, replyDiff(message));
  return d.getXmlFragment('default').toString();
}

const internals = (f: Fanout) =>
  f as unknown as {
    rooms: Map<string, unknown>;
    logged: Map<string, number>;
    handle(channel: string, message: Buffer): void;
    onDeferralDropped(room: string, reason: string): void;
    closeRoom(room: unknown): void;
    flushOutgoing(room: unknown): void;
    subscribedChannels: Set<string>;
    reconcile(channel: string): Promise<void>;
    channelOps: Map<string, Promise<void>>;
  };

describe('fan-out between two instances', () => {
  it('publishes local changes, applies peers’ changes, and stores them (remote store)', async () => {
    const hub = new MemoryHub();
    const a = node(hub);
    const b = node(hub);
    await a.fanout.start();
    await b.fanout.start();
    const ca = await a.open();
    const cb = await b.open();
    await para(ca, 'one');
    await settle();
    await para(ca, 'two');
    await until(() => text(cb) === text(ca), 'B has A’s changes');
    await until(() => b.stores.includes(ROOM), 'B stored the remote change');
    expect(b.fanout.metrics.remoteStores).toBeGreaterThanOrEqual(1);
    await para(cb, 'from B');
    await until(() => text(ca) === text(cb), 'A has B’s change');
    // Nothing remote is published again (no echo): A published 2 updates, B 1 (+ sync traffic).
    const updates = (bus: FanoutBus) =>
      (bus as MemoryBus).sent.filter((m) => m.message.readUInt8(5) === MessageType.UPDATE).length;
    expect(updates(a.bus)).toBe(2);
    expect(updates(b.bus)).toBe(1);
    const snap = a.fanout.snapshot();
    expect(snap.rooms).toBe(1);
    expect(snap.busUp).toBe(true);
    expect(snap.validateMsAvg).toBeGreaterThanOrEqual(0);
    expect(snap).not.toHaveProperty('instanceName');
    // M5 samples: one delivery lag per update received (B's one), one time per validation.
    const samples = snap as unknown as Record<string, { count: number }>;
    expect(samples['deliveryLagMs']!.count).toBe(1);
    expect(a.fanout.metrics.validations).toBeGreaterThan(0);
    expect(samples['validateMs']!.count).toBe(a.fanout.metrics.validations);
  });

  it('merges one turn’s changes into one message, and leaves oversize ones to catch-up', async () => {
    const hub = new MemoryHub();
    const a = node(hub);
    const b = node(hub, { instanceName: 'b-1' });
    await a.fanout.start();
    const ca = await a.open();
    const cb = await b.open();
    const before = (a.bus as MemoryBus).published;
    void para(ca, 'x');
    void para(ca, 'y');
    await until(() => text(cb) === text(ca), 'merged arrives');
    expect((a.bus as MemoryBus).published - before).toBe(1);
    expect(b.fanout.snapshot().instanceName).toBe('b-1');
    // A change bigger than one message: not published, counted.
    await para(ca, 'z'.repeat(5_000));
    await settle();
    expect(a.fanout.metrics.unpublishable).toBe(1);
    // Two changes in one turn that together exceed the merge limit go one by one.
    void para(ca, 'p'.repeat(3_000));
    void para(ca, 'q'.repeat(3_000));
    await until(() => text(cb).includes('qqq') && text(cb).includes('ppp'), 'split');
  });

  it('a later instance’s first sync includes what peers hold, and answers what they lack', async () => {
    const hub = new MemoryHub();
    const a = node(hub);
    const ca = await a.open();
    await para(ca, 'only on A');
    const b = node(hub);
    const cb = await b.open(); // afterLoadDocument waited for A's reply
    expect(text(cb)).toContain('only on A');
    expect(b.fanout.metrics.syncRepliesReceived).toBe(1);
    expect(a.fanout.metrics.syncRepliesSent).toBe(1);
    // A asks: it gets B's state back (the second half of the delta, addressed to A alone).
    await para(cb, 'from B');
    await until(() => text(ca) === text(cb), 'converged');
  });

  it('a peer that never answers: the first sync gives up after the initial wait', async () => {
    const hub = new MemoryHub();
    const a = node(hub);
    await a.open();
    hub.plan = (_c, m) => (m.readUInt8(5) === MessageType.SYNC_REPLY ? [] : [0]);
    const b = node(hub);
    const started = Date.now();
    await b.open();
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(b.fanout.metrics.initialSyncTimeouts).toBe(1);
  });

  it('answers sync requests at most once a second per requester, and reuses diffs', async () => {
    const hub = new MemoryHub();
    const a = node(hub);
    const ca = await a.open();
    await para(ca, 'state');
    const spy = hub.connect();
    await spy.subscribe(channelFor(ROOM));
    const o1 = new Outsider(spy);
    const o2 = new Outsider(spy);
    const sv = encodeSyncRequest(Y.encodeStateVector(new Y.Doc()));
    await o1.send(MessageType.SYNC_REQUEST, ROOM, sv);
    await o1.send(MessageType.SYNC_REQUEST, ROOM, sv); // within the second: ignored
    await o2.send(MessageType.SYNC_REQUEST, ROOM, sv); // same state vector, same turn: reused diff
    await settle();
    expect(a.fanout.metrics.syncRepliesSent).toBe(2);
    await settle();
  });

  it('a diff over the document limit is not sent (logged once)', async () => {
    const hub = new MemoryHub();
    const a = node(hub, { limits: { maxUpdateBytes: 64_000, maxDocumentBytes: 16_384 } });
    const ca = await a.open();
    for (let i = 0; i < 4; i++) await para(ca, 'w'.repeat(5_000));
    await settle();
    const spy = hub.connect();
    await spy.subscribe(channelFor(ROOM));
    for (let i = 0; i < 2; i++) {
      await new Outsider(spy).send(
        MessageType.SYNC_REQUEST,
        ROOM,
        encodeSyncRequest(Y.encodeStateVector(new Y.Doc())),
      );
    }
    await settle();
    expect(a.fanout.metrics.syncDiffTooLarge).toBe(2);
    expect(a.logs.filter((l) => l.includes('over the document limit'))).toHaveLength(1);
  });

  it('sync replies: only ours are used; the second half is sent only when it carries something', async () => {
    const hub = new MemoryHub();
    const a = node(hub);
    const ca = await a.open();
    await para(ca, 'A');
    const spy = hub.connect();
    await spy.subscribe(channelFor(ROOM));
    const peer = new Outsider(spy);
    const peerDoc = new Y.Doc();
    const diff = paragraphUpdate('P', 4242);
    Y.applyUpdate(peerDoc, diff);
    // Addressed to someone else: ignored.
    await peer.send(
      MessageType.SYNC_REPLY,
      ROOM,
      encodeSyncReply(Buffer.alloc(16, 1), diff, new Uint8Array(0)),
    );
    await settle();
    expect(text(ca)).not.toContain('P');
    // Ours, no state vector: applied, nothing sent back.
    const sentBefore = (a.bus as MemoryBus).sent.length;
    await peer.send(
      MessageType.SYNC_REPLY,
      ROOM,
      encodeSyncReply(a.fanout.sender.id, diff, new Uint8Array(0)),
    );
    await until(() => text(ca).includes('P'), 'applied');
    expect((a.bus as MemoryBus).sent.length).toBe(sentBefore);
    // Ours, with a state vector that lacks A's content: A sends it back, once per second.
    await peer.send(
      MessageType.SYNC_REPLY,
      ROOM,
      encodeSyncReply(a.fanout.sender.id, diff, Y.encodeStateVector(peerDoc)),
    );
    await peer.send(
      MessageType.SYNC_REPLY,
      ROOM,
      encodeSyncReply(a.fanout.sender.id, diff, Y.encodeStateVector(peerDoc)),
    );
    await settle();
    const replies = (a.bus as MemoryBus).sent.filter(
      (m) => m.message.readUInt8(5) === MessageType.SYNC_REPLY,
    );
    expect(replies).toHaveLength(1);
    // With a state vector that has everything: nothing to send.
    const full = new Y.Doc();
    Y.applyUpdate(full, Y.encodeStateAsUpdate(doc(ca)));
    const other = new Outsider(spy);
    await other.send(
      MessageType.SYNC_REPLY,
      ROOM,
      encodeSyncReply(a.fanout.sender.id, diff, Y.encodeStateVector(full)),
    );
    await settle();
    expect(
      (a.bus as MemoryBus).sent.filter((m) => m.message.readUInt8(5) === MessageType.SYNC_REPLY),
    ).toHaveLength(1);
  });

  it('a second-half diff over the document limit is not sent', async () => {
    const hub = new MemoryHub();
    const a = node(hub, { limits: { maxUpdateBytes: 64_000, maxDocumentBytes: 16_384 } });
    const ca = await a.open();
    for (let i = 0; i < 4; i++) await para(ca, 'w'.repeat(5_000));
    await settle();
    const spy = hub.connect();
    await spy.subscribe(channelFor(ROOM));
    const peer = new Outsider(spy);
    const before = (a.bus as MemoryBus).sent.length;
    await peer.send(
      MessageType.SYNC_REPLY,
      ROOM,
      encodeSyncReply(
        a.fanout.sender.id,
        paragraphUpdate('x', 77),
        Y.encodeStateVector(new Y.Doc()),
      ),
    );
    await settle();
    expect((a.bus as MemoryBus).sent.length).toBe(before);
  });
});

describe('the receive pipeline refuses, in order, without throwing', () => {
  it('forged, wrong-key, replayed, own, malformed and quarantined messages', async () => {
    const hub = new MemoryHub();
    const a = node(hub);
    const ca = await a.open();
    const spy = hub.connect();
    await spy.subscribe(channelFor(ROOM));
    const ch = channelFor(ROOM);
    const insider = new Outsider(spy);
    const stranger = new Outsider(spy, newKeyring());
    await stranger.send(MessageType.UPDATE, ROOM, paragraphUpdate('x'));
    const m = insider.seal(MessageType.UPDATE, ROOM, paragraphUpdate('ok', 5));
    await spy.publish(ch, m);
    await spy.publish(ch, m); // replay
    // Own messages come back through the bus and are ignored silently.
    const own = sealEnvelope(
      {
        type: MessageType.UPDATE,
        senderId: a.fanout.sender.id,
        seq: 1e9,
        sentAt: Date.now(),
        room: ROOM,
        payload: paragraphUpdate('own'),
      },
      sharedKeys.active,
      ch,
      LIMITS,
    );
    await spy.publish(ch, own);
    // Well signed, but an empty update: malformed payload.
    await spy.publish(ch, insider.seal(MessageType.UPDATE, ROOM, new Uint8Array(0)));
    // Stale (sent 10 minutes ago).
    await spy.publish(
      ch,
      insider.seal(MessageType.UPDATE, ROOM, paragraphUpdate('old'), Date.now() - 600_000),
    );
    await until(() => text(ca).includes('ok'), 'authentic one applied');
    await settle();
    const r = a.fanout.metrics.rejected;
    expect(r).toMatchObject({ 'unknown-key': 1, replay: 1, malformed: 1, stale: 1 });
    expect(text(ca)).not.toContain('own');
    // Content the rules forbid: refused, sender quarantined, later messages dropped.
    const bad = new Y.Doc();
    bad.getXmlFragment('default').insert(0, [new Y.XmlElement('script')]);
    await insider.send(MessageType.UPDATE, ROOM, Y.encodeStateAsUpdate(bad));
    await insider.send(MessageType.UPDATE, ROOM, paragraphUpdate('after'));
    await settle();
    expect(a.fanout.isQuarantined(insider.sender.idHex)).toBe(true);
    expect(a.fanout.metrics.invalidContentBy).toEqual({ 'unknown-node': 1 });
    expect(r['quarantined']).toBe(1);
    expect(text(ca)).not.toContain('after');
    expect(a.logs.some((l) => l.includes('fanout_invalid_content'))).toBe(true);
    // Not subscribed: ignored (and never counted as received).
    const received = a.fanout.metrics.received;
    internals(a.fanout).handle(channelFor(OTHER_ROOM), m);
    expect(a.fanout.metrics.received).toBe(received);
  });

  it('defers updates whose parent is missing, applies them when it arrives, drops duplicates', async () => {
    const hub = new MemoryHub();
    const a = node(hub);
    const ca = await a.open();
    const spy = hub.connect();
    const p1 = new Outsider(spy);
    const p2 = new Outsider(spy);
    const p3 = new Outsider(spy);
    const d = new Y.Doc();
    d.clientID = 900;
    d.getXmlFragment('default').insert(0, [new Y.XmlElement('paragraph')]);
    const parent = Y.encodeStateAsUpdate(d);
    const sv = Y.encodeStateVector(d);
    const w = new Y.Doc();
    w.clientID = 901;
    Y.applyUpdate(w, parent);
    (w.getXmlFragment('default').get(0) as Y.XmlElement).insert(0, [new Y.XmlText('kid')]);
    const child = Y.encodeStateAsUpdate(w, sv);
    await p2.send(MessageType.UPDATE, ROOM, child);
    await p3.send(MessageType.UPDATE, ROOM, child); // same bytes from another sender
    await settle();
    expect(a.fanout.deferredCount(ROOM)).toBe(1);
    await p1.send(MessageType.UPDATE, ROOM, parent);
    await until(() => text(ca) === '<paragraph>kid</paragraph>', 'applied after its parent');
    expect(a.fanout.deferredCount(ROOM)).toBe(0);
    expect(a.fanout.metrics.deferred).toBe(1);
  });

  it('per-sender deferral cap: that sender’s message is dropped and counted', async () => {
    const hub = new MemoryHub();
    const a = node(hub, { remoteLimits: { maxBytesPerSender: 200 } });
    await a.open();
    const spy = hub.connect();
    const greedy = new Outsider(spy);
    for (let i = 0; i < 20; i++) await greedy.send(MessageType.UPDATE, ROOM, orphanUpdate(i));
    await settle();
    expect(a.fanout.metrics.deferralDrops['sender']).toBeGreaterThan(0);
  });

  it('a full deferral queue is dropped and a catch-up requested (at most once per 2 s)', async () => {
    const hub = new MemoryHub();
    const a = node(hub, { remoteLimits: { maxEntriesPerDocument: 2 } });
    await a.open();
    const spy = hub.connect();
    const sent = () => a.fanout.metrics.syncRequestsSent;
    const before = sent();
    for (let i = 0; i < 9; i++)
      await new Outsider(spy).send(MessageType.UPDATE, ROOM, orphanUpdate(i));
    await settle();
    expect(a.fanout.metrics.deferralDrops['entries']).toBeGreaterThanOrEqual(2);
    expect(sent() - before).toBe(1);
    // A room that is gone is simply not asked for.
    internals(a.fanout).onDeferralDropped('not-open-here', 'expired');
  });

  it('an apply that throws is counted, never escapes', async () => {
    const hub = new MemoryHub();
    const a = node(hub, {
      applyUpdate: () => {
        throw new Error('boom');
      },
    });
    await a.open();
    await new Outsider(hub.connect()).send(MessageType.UPDATE, ROOM, paragraphUpdate('x'));
    await settle();
    expect(a.fanout.metrics.applyFailures).toBe(1);
    expect(a.fanout.metrics.rejected['apply-failed']).toBe(1);
  });

  it('an internal error is caught and counted (the listener never throws)', async () => {
    const hub = new MemoryHub();
    const a = node(hub, {
      ownsClient: () => {
        throw new Error('presence broke');
      },
    });
    const ca = await a.open();
    applyAwarenessUpdate(
      doc(ca).awareness,
      encodeAwareness([{ clientId: 11, clock: 1, state: { user: { id: UID } } }]),
      'a-connection',
    );
    await settle();
    expect(a.fanout.metrics.rejected['internal-error']).toBe(1);
    applyAwarenessUpdate(
      doc(ca).awareness,
      encodeAwareness([{ clientId: 11, clock: 2, state: { user: { id: UID } } }]),
      'a-connection',
    );
    await settle();
    expect(a.logs.filter((l) => l.includes('internal error'))).toHaveLength(1);
  });

  it('log lines are rate-limited, and their memory bounded', async () => {
    const hub = new MemoryHub();
    const a = node(hub);
    await a.open();
    const logged = internals(a.fanout).logged;
    // Full of keys that may be logged again: they are forgotten, the new line is logged.
    for (let i = 0; i < 10_000; i++) logged.set(`k${i}`, Number.NEGATIVE_INFINITY);
    const stranger = new Outsider(hub.connect(), newKeyring());
    await stranger.send(MessageType.UPDATE, ROOM, paragraphUpdate('x'));
    await settle();
    expect(logged.size).toBe(1);
    // Full of recent keys (a flood): they are kept (their suppression holds), a new key is not
    // tracked or logged, and the table doesn't grow.
    logged.clear();
    const now = performance.now();
    for (let i = 0; i < 10_000; i++) logged.set(`k${i}`, now);
    const other = new Outsider(hub.connect(), newKeyring());
    await other.send(MessageType.UPDATE, ROOM, paragraphUpdate('y'));
    await settle();
    expect(logged.size).toBe(10_000);
    expect(logged.has('k0')).toBe(true);
  });
});

describe('opening a document', () => {
  it('buffers messages while the document loads and applies them after (quarantine honoured)', async () => {
    const hub = new MemoryHub();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow: Extension = {
      priority: 600,
      async onLoadDocument({ documentName }) {
        if (documentName === ROOM) await gate;
      },
    };
    const b = node(hub, {}, [slow]);
    const opening = b.open();
    await until(() => internals(b.fanout).subscribedChannels.has(channelFor(ROOM)), 'B subscribed');
    const spy = hub.connect();
    const good = new Outsider(spy);
    const bad = new Outsider(spy);
    await good.send(MessageType.UPDATE, ROOM, paragraphUpdate('buffered', 31));
    await good.send(
      MessageType.AWARENESS,
      ROOM,
      encodeAwareness([{ clientId: 55, clock: 1, state: { user: { id: UID } } }]),
    );
    await good.send(MessageType.AWARENESS_QUERY, ROOM, new Uint8Array(0)); // not buffered
    await bad.send(
      MessageType.UPDATE,
      ROOM,
      paragraphUpdate('from a sender quarantined later', 32),
    );
    // `bad` is quarantined on another open document while B's load is still running.
    const other = await b.hp.openDirectConnection(OTHER_ROOM, {});
    b.conns.push(other);
    const evil = new Y.Doc();
    evil.getXmlFragment('default').insert(0, [new Y.XmlElement('script')]);
    await bad.send(MessageType.UPDATE, OTHER_ROOM, Y.encodeStateAsUpdate(evil));
    await settle();
    expect(b.fanout.isQuarantined(bad.sender.idHex)).toBe(true);
    release();
    const cb = await opening;
    expect(text(cb)).toContain('buffered');
    expect(text(cb)).not.toContain('quarantined later');
    expect(doc(cb).awareness.getStates().has(55)).toBe(true);
  });

  it('too much while loading: the buffer is dropped and the load asks its peers', async () => {
    const hub = new MemoryHub();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const b = node(hub, {}, [{ priority: 600, onLoadDocument: () => gate }]);
    const opening = b.open();
    await until(() => internals(b.fanout).subscribedChannels.has(channelFor(ROOM)), 'subscribed');
    const spy = hub.connect();
    const o = new Outsider(spy);
    for (let i = 0; i < 1_002; i++)
      await o.send(MessageType.UPDATE, ROOM, paragraphUpdate('m', 7000 + i));
    await settle();
    expect(b.fanout.metrics.loadBufferOverflows).toBe(1);
    release();
    await opening;
    // Nobody else holds it (the outsider isn't subscribed), yet a catch-up was requested.
    expect(b.fanout.metrics.syncRequestsSent).toBe(1);
    expect(b.fanout.metrics.initialSyncTimeouts).toBe(1);
  });

  it('a big buffered message overflows by bytes too', async () => {
    const hub = new MemoryHub();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const b = node(hub, { limits: { maxUpdateBytes: 1_048_576, maxDocumentBytes: 5_242_880 } }, [
      { priority: 600, onLoadDocument: () => gate },
    ]);
    const opening = b.open();
    await until(() => internals(b.fanout).subscribedChannels.has(channelFor(ROOM)), 'subscribed');
    const o = new Outsider(hub.connect());
    const big = new Uint8Array(1_000_000).fill(1);
    const seal = (p: Uint8Array) =>
      sealEnvelope(
        {
          type: MessageType.SYNC_REPLY,
          senderId: o.sender.id,
          seq: o.sender.next(),
          sentAt: Date.now(),
          room: ROOM,
          payload: encodeSyncReply(b.fanout.sender.id, p, new Uint8Array(0)),
        },
        sharedKeys.active,
        channelFor(ROOM),
        { maxUpdateBytes: 1_048_576, maxDocumentBytes: 5_242_880 },
      );
    for (let i = 0; i < 17; i++) await o.bus.publish(channelFor(ROOM), seal(big));
    await settle();
    expect(b.fanout.metrics.loadBufferOverflows).toBe(1);
    release();
    await opening;
  });

  it('bus down at load: the document is still served (degraded), and counted', async () => {
    const hub = new MemoryHub();
    const a = node(hub);
    (a.bus as MemoryBus).down();
    await a.fanout.start(); // control channel: refused, counted
    const ca = await a.open();
    await para(ca, 'local only');
    await settle();
    expect(a.fanout.metrics.subscribeFailures).toBe(2);
    expect(a.fanout.metrics.publishFailures).toBe(1);
    expect(a.logs.filter((l) => l.includes('publish failed'))).toHaveLength(1);
  });

  it('a subscription that never answers times out', async () => {
    const hub = new MemoryHub();
    const bus = hub.connect();
    bus.subscribe = () => new Promise(() => {});
    const a = node(bus);
    const started = Date.now();
    await a.open();
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_900);
    expect(a.fanout.metrics.subscribeFailures).toBe(1);
  }, 10_000);

  it('peers can’t be counted: asks anyway only if the buffer overflowed', async () => {
    const hub = new MemoryHub();
    const bus = hub.connect();
    bus.subscribers = () => Promise.reject(new Error('NUMSUB failed'));
    const a = node(bus);
    await a.open();
    expect(a.fanout.metrics.syncRequestsSent).toBe(0);
  });

  it('a load that fails after subscribing closes the room again', async () => {
    const hub = new MemoryHub();
    const b = node(hub, {}, [
      {
        priority: 600,
        async onLoadDocument() {
          throw new Error('database down');
        },
      },
    ]);
    await expect(b.open()).rejects.toThrow();
    await settle();
    expect(internals(b.fanout).rooms.size).toBe(0);
    expect(internals(b.fanout).subscribedChannels.has(channelFor(ROOM))).toBe(false);
  });

  it('closing and reopening, and stale hook calls, keep one room per document', async () => {
    const hub = new MemoryHub();
    const a = node(hub);
    const c = await a.open();
    const room = internals(a.fanout).rooms.get(ROOM);
    await a.fanout.afterLoadDocument({ documentName: ROOM, document: new Y.Doc() } as never);
    await a.fanout.afterLoadDocument({ documentName: 'nope', document: doc(c) } as never);
    await c.disconnect();
    a.conns = [];
    await until(() => internals(a.fanout).rooms.size === 0, 'unloaded');
    internals(a.fanout).closeRoom(room); // already closed: nothing happens
    internals(a.fanout).flushOutgoing({ ...(room as object), outgoing: [Uint8Array.of(1)] });
    const again = await a.open();
    expect(internals(a.fanout).rooms.size).toBe(1);
    expect(doc(again)).not.toBe(doc(c));
  });

  it('a message for a room closed a moment ago is ignored', async () => {
    const hub = new MemoryHub();
    const a = node(hub);
    const c = await a.open();
    const o = new Outsider(hub.connect());
    const m = o.seal(MessageType.UPDATE, ROOM, paragraphUpdate('late'));
    doc(c).destroy(); // the room closes synchronously; the unsubscribe follows
    internals(a.fanout).handle(channelFor(ROOM), m);
    expect(a.fanout.metrics.applied).toBe(0);
    a.conns = [];
  });
});

describe('remote stores', () => {
  it('waits the remote delay, once per burst, and never after the room closed or stop', async () => {
    const hub = new MemoryHub();
    const a = node(hub);
    const b = node(hub, { remoteStoreDelayMs: 100 });
    const ca = await a.open();
    const cb = await b.open();
    await para(ca, '1');
    await para(ca, '2');
    await until(() => text(cb).includes('2'), 'arrived');
    expect(b.stores).toEqual([]);
    await until(() => b.stores.length === 1, 'stored once after the delay');
    expect(b.fanout.metrics.remoteStores).toBe(1);
    await para(ca, '3');
    await until(() => text(cb).includes('3'), 'arrived');
    await b.fanout.stop();
    await new Promise((r) => setTimeout(r, 150));
    expect(b.fanout.metrics.remoteStores).toBe(1);
  });
});

describe('presence across instances', () => {
  it('publishes only its own connections’ states, applies peers’ stamped states', async () => {
    const hub = new MemoryHub();
    const a = node(hub);
    const b = node(hub);
    const ca = await a.open();
    const cb = await b.open();
    a.owned.set(ROOM, new Set([101]));
    const awA = doc(ca).awareness;
    applyAwarenessUpdate(
      awA,
      encodeAwareness([
        { clientId: 101, clock: 1, state: { user: { id: UID } } },
        { clientId: 102, clock: 1, state: { user: { id: UID } } }, // not owned here: not sent
      ]),
      'connection',
    );
    await until(() => doc(cb).awareness.getStates().has(101), '101 on B');
    expect(doc(cb).awareness.getStates().has(102)).toBe(false);
    // The connection leaves: its removal is published too.
    a.owned.set(ROOM, new Set());
    applyAwarenessUpdate(
      awA,
      encodeAwareness([{ clientId: 101, clock: 2, state: null }]),
      'connection',
    );
    await until(() => !doc(cb).awareness.getStates().has(101), '101 gone on B');
    // A change to a state nobody here owns, with no state left: nothing to publish.
    applyAwarenessUpdate(awA, encodeAwareness([{ clientId: 102, clock: 2, state: null }]), 'x');
    // Remote states are never republished.
    const sent = (b.bus as MemoryBus).sent.length;
    applyAwarenessUpdate(
      doc(cb).awareness,
      encodeAwareness([{ clientId: 300, clock: 1, state: { user: { id: UID } } }]),
      FANOUT_REMOTE,
    );
    await settle();
    expect((b.bus as MemoryBus).sent.length).toBe(sent);
  });

  it('refuses spoofs: unstamped, owned here, owned by another sender; removals only by owner', async () => {
    const hub = new MemoryHub();
    const a = node(hub);
    const ca = await a.open();
    const aw = doc(ca).awareness;
    a.owned.set(ROOM, new Set([7]));
    const spy = hub.connect();
    const p = new Outsider(spy);
    const q = new Outsider(spy);
    await p.send(
      MessageType.AWARENESS,
      ROOM,
      encodeAwareness([
        { clientId: 7, clock: 9, state: { user: { id: UID } } }, // owned here
        { clientId: aw.clientID, clock: 9, state: { user: { id: UID } } }, // the server's own
        { clientId: 8, clock: 1, state: { user: { id: 'nope' } } }, // not stamped
        { clientId: 9, clock: 1, state: { user: { id: UID } } }, // fine
        { clientId: 10, clock: 1, state: null }, // removal of something p doesn't own
      ]),
    );
    await until(() => aw.getStates().has(9), '9 applied');
    expect(aw.getStates().has(7)).toBe(false);
    expect(aw.getStates().has(8)).toBe(false);
    expect(a.fanout.metrics.awarenessDropped).toBe(3);
    // q can neither overwrite nor remove p's client 9; p can remove it.
    await q.send(
      MessageType.AWARENESS,
      ROOM,
      encodeAwareness([{ clientId: 9, clock: 5, state: null }]),
    );
    await settle();
    expect(aw.getStates().has(9)).toBe(true);
    const OTHER = '0190d7a4-5f3b-7c2e-9a1d-000000000bad';
    await q.send(
      MessageType.AWARENESS,
      ROOM,
      encodeAwareness([{ clientId: 9, clock: 6, state: { user: { id: OTHER } } }]),
    );
    await settle();
    expect(aw.getStates().get(9)).toEqual({ user: { id: UID } }); // p's, not q's
    // A state held here that no remote sender set (not owned by a connection either): a remote
    // removal can't touch it.
    applyAwarenessUpdate(
      aw,
      encodeAwareness([{ clientId: 31, clock: 1, state: { user: { id: UID } } }]),
      'elsewhere',
    );
    await q.send(
      MessageType.AWARENESS,
      ROOM,
      encodeAwareness([{ clientId: 31, clock: 9, state: null }]),
    );
    await settle();
    expect(aw.getStates().has(31)).toBe(true);
    await p.send(
      MessageType.AWARENESS,
      ROOM,
      encodeAwareness([{ clientId: 9, clock: 2, state: null }]),
    );
    await until(() => !aw.getStates().has(9), 'removed by its owner');
    // Not an awareness update at all.
    await p.send(MessageType.AWARENESS, ROOM, Uint8Array.of(5));
    await settle();
    expect(a.fanout.metrics.rejected['invalid-awareness']).toBeGreaterThanOrEqual(2);
    // A local connection reclaims an id a remote message holds (with a higher clock).
    await p.send(
      MessageType.AWARENESS,
      ROOM,
      encodeAwareness([{ clientId: 12, clock: 50, state: { user: { id: UID } } }]),
    );
    await until(() => aw.getStates().has(12), '12 remote');
    const guard = a.fanout.presenceGuard.beforeHandleAwareness!;
    const payload = (states: number[], removed: number[] = []) =>
      ({
        documentName: ROOM,
        states: new Map(states.map((id) => [id, {}])),
        removedClients: new Set(removed),
      }) as never as Parameters<typeof guard>[0];
    // A connection Presence didn't give 12 to (another connection's, or over its cap): no takeover.
    await guard(payload([12]));
    expect(aw.getStates().has(12)).toBe(true);
    // A connection can't remove another instance's user either (D7).
    const removal = payload([], [12, 77]);
    await guard(removal);
    expect([...removal.removedClients]).toEqual([77]);
    // Presence gave 12 to this connection: the remote state goes, so the local one shows.
    a.owned.set(ROOM, new Set([12]));
    await guard(payload([12]));
    await guard(payload([13]));
    await guard({ documentName: 'no-room', states: new Map(), removedClients: new Set() } as never);
    a.owned.set(ROOM, new Set());
    expect(aw.getStates().has(12)).toBe(false);
    expect(aw.meta.has(12)).toBe(false);
    applyAwarenessUpdate(
      aw,
      encodeAwareness([{ clientId: 12, clock: 1, state: { user: { id: UID } } }]),
      'conn',
    );
    expect(aw.getStates().get(12)).toEqual({ user: { id: UID } });
  });

  it('answers awareness queries with its own states, and forgets a leaving peer’s', async () => {
    const hub = new MemoryHub();
    const a = node(hub);
    const b = node(hub);
    await a.fanout.start();
    await b.fanout.start();
    const ca = await a.open();
    const cb = await b.open();
    const spy = hub.connect();
    const asker = new Outsider(spy);
    await asker.send(MessageType.AWARENESS_QUERY, ROOM, new Uint8Array(0)); // nothing owned: silent
    await settle();
    expect(a.fanout.metrics.awarenessPublished).toBe(0);
    a.owned.set(ROOM, new Set([21, 22]));
    applyAwarenessUpdate(
      doc(ca).awareness,
      encodeAwareness([{ clientId: 21, clock: 1, state: { user: { id: UID } } }]),
      FANOUT_REMOTE, // (not published by the hook: the query answers it)
    );
    await asker.send(MessageType.AWARENESS_QUERY, ROOM, new Uint8Array(0));
    await until(() => doc(cb).awareness.getStates().has(21), 'answer reached B');
    // A leaves: B drops A's states (but only those).
    await new Outsider(spy).send(MessageType.INSTANCE_LEAVING, '', new Uint8Array(0)); // owns none
    await new Outsider(spy).send(
      MessageType.HEARTBEAT,
      '',
      Buffer.concat([Buffer.of(1), sharedKeys.active.id]),
    );
    await settle();
    expect(doc(cb).awareness.getStates().has(21)).toBe(true);
    // A state already gone locally is just forgotten.
    const rooms = internals(b.fanout).rooms as Map<string, { remoteClients: Map<number, string> }>;
    rooms.get(ROOM)!.remoteClients.set(999, a.fanout.sender.idHex);
    await a.fanout.stop();
    await until(() => !doc(cb).awareness.getStates().has(21), 'A’s states removed on B');
    await a.fanout.stop(); // twice: nothing more
  });

  it('awareness hook ignores documents that are not open', async () => {
    const hub = new MemoryHub();
    const a = node(hub);
    await a.fanout.onAwarenessUpdate({
      documentName: 'nope',
      transactionOrigin: 'x',
      added: [1],
      updated: [],
      removed: [],
      awareness: { getStates: () => new Map() },
    } as never);
    await a.fanout.onChange({
      documentName: 'nope',
      transactionOrigin: 'x',
      update: Uint8Array.of(0),
    } as never);
    expect(a.fanout.metrics.rejected).toEqual({});
  });
});

describe('edges', () => {
  it('snapshot before any validation; the expiry pass runs every second', async () => {
    const hub = new MemoryHub();
    const a = node(hub, { remoteLimits: { maxAgeMs: 100 } });
    expect(a.fanout.snapshot().validateMsAvg).toBe(0);
    await a.fanout.start();
    await a.open();
    await new Outsider(hub.connect()).send(MessageType.UPDATE, ROOM, orphanUpdate(1));
    await settle();
    expect(a.fanout.deferredCount(ROOM)).toBe(1);
    await until(() => a.fanout.deferredCount(ROOM) === 0, 'expired', 2_500);
    expect(a.fanout.metrics.deferralDrops['expired']).toBe(1);
  });

  it('peers can’t be counted after a load-buffer overflow: it asks anyway', async () => {
    const hub = new MemoryHub();
    const bus = hub.connect();
    bus.subscribers = () => Promise.reject(new Error('NUMSUB failed'));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const b = node(bus, {}, [{ priority: 600, onLoadDocument: () => gate }]);
    const opening = b.open();
    await until(() => internals(b.fanout).subscribedChannels.has(channelFor(ROOM)), 'subscribed');
    const o = new Outsider(hub.connect());
    for (let i = 0; i < 1_001; i++) {
      await o.send(MessageType.UPDATE, ROOM, paragraphUpdate('m', 9000 + i));
    }
    await settle();
    release();
    await opening;
    expect(b.fanout.metrics.syncRequestsSent).toBe(1);
  });

  it('a room closed before its scheduled re-check: nothing happens', async () => {
    const hub = new MemoryHub();
    const a = node(hub);
    const c = await a.open();
    const o = new Outsider(hub.connect());
    await o.send(MessageType.UPDATE, ROOM, orphanUpdate(2));
    await settle();
    expect(a.fanout.deferredCount(ROOM)).toBe(1);
    const other = new Outsider(o.bus);
    // Something else applied: the re-check runs and finds the orphan still waiting.
    await other.send(MessageType.UPDATE, ROOM, paragraphUpdate('first', 4320));
    await settle();
    expect(a.fanout.deferredCount(ROOM)).toBe(1);
    internals(a.fanout).handle(
      channelFor(ROOM),
      other.seal(MessageType.UPDATE, ROOM, paragraphUpdate('trigger', 4321)),
    );
    doc(c).destroy(); // closes the room before the re-check runs
    await settle();
    expect(a.fanout.metrics.rejected['internal-error']).toBeUndefined();
    a.conns = [];
  });

  it('a deferred update applied by a re-check is stored too', async () => {
    const hub = new MemoryHub();
    const a = node(hub, { remoteStoreDelayMs: 0 });
    await a.open();
    const o = new Outsider(hub.connect());
    const d = new Y.Doc();
    d.clientID = 5150;
    d.getXmlFragment('default').insert(0, [new Y.XmlElement('paragraph')]);
    const parent = Y.encodeStateAsUpdate(d);
    const w = new Y.Doc();
    w.clientID = 5151;
    Y.applyUpdate(w, parent);
    (w.getXmlFragment('default').get(0) as Y.XmlElement).insert(0, [new Y.XmlText('late')]);
    await o.send(MessageType.UPDATE, ROOM, Y.encodeStateAsUpdate(w, Y.encodeStateVector(d)));
    await settle();
    // From another instance (one sender's own messages arrive in order: its parent never
    // follows its child).
    await new Outsider(o.bus).send(MessageType.UPDATE, ROOM, parent);
    await until(() => a.fanout.metrics.applied === 2, 'both applied');
    await until(() => a.stores.length >= 1, 'stored');
  });

  it('different state vectors in one turn each get their own diff', async () => {
    const hub = new MemoryHub();
    const a = node(hub);
    const ca = await a.open();
    await para(ca, 'x');
    await settle();
    const spy = hub.connect();
    const half = new Y.Doc();
    Y.applyUpdate(half, paragraphUpdate('other', 6060));
    await new Outsider(spy).send(
      MessageType.SYNC_REQUEST,
      ROOM,
      encodeSyncRequest(Y.encodeStateVector(new Y.Doc())),
    );
    await new Outsider(spy).send(
      MessageType.SYNC_REQUEST,
      ROOM,
      encodeSyncRequest(Y.encodeStateVector(half)),
    );
    await settle();
    expect(a.fanout.metrics.syncRepliesSent).toBe(2);
  });

  it('a leaving peer whose states are already gone: nothing to remove', async () => {
    const hub = new MemoryHub();
    const a = node(hub);
    await a.fanout.start();
    await a.open();
    const leaver = new Outsider(hub.connect());
    const rooms = internals(a.fanout).rooms as Map<string, { remoteClients: Map<number, string> }>;
    rooms.get(ROOM)!.remoteClients.set(4040, leaver.sender.idHex);
    await leaver.send(MessageType.INSTANCE_LEAVING, '', new Uint8Array(0));
    await settle();
    expect(rooms.get(ROOM)!.remoteClients.size).toBe(0);
  });

  it('a failing remote store is left to Persistence; a failing unsubscribe is swallowed', async () => {
    const hub = new MemoryHub();
    const bus = hub.connect();
    bus.unsubscribe = () => Promise.reject(new Error('redis gone'));
    const a = node(bus, {}, [
      {
        async onStoreDocument() {
          throw new Error('database down');
        },
      },
    ]);
    const c = await a.open();
    const storeHooks = a.hp.storeDocumentHooks.bind(a.hp);
    a.hp.storeDocumentHooks = () => Promise.reject(new Error('store failed'));
    await new Outsider(hub.connect()).send(MessageType.UPDATE, ROOM, paragraphUpdate('x', 7171));
    await until(() => a.fanout.metrics.remoteStores === 1, 'store attempted');
    await settle();
    a.hp.storeDocumentHooks = storeHooks;
    await c.disconnect().catch(() => {});
    a.conns = [];
    await settle();
    expect(internals(a.fanout).rooms.size).toBe(0);
  });

  it('open, close and open again quickly: subscription operations run in order', async () => {
    const hub = new MemoryHub();
    const bus = hub.connect();
    const ops: string[] = [];
    const sub = bus.subscribe.bind(bus);
    const unsub = bus.unsubscribe.bind(bus);
    bus.subscribe = async (ch) => {
      ops.push('sub');
      await new Promise((r) => setTimeout(r, 20));
      return sub(ch);
    };
    bus.unsubscribe = async (ch) => {
      ops.push('unsub');
      return unsub(ch);
    };
    const a = node(bus);
    const c1 = await a.open();
    const closing = c1.disconnect();
    const c2 = a.open();
    await closing;
    await c2;
    a.conns = a.conns.filter((c) => c !== c1);
    await until(() => internals(a.fanout).subscribedChannels.has(channelFor(ROOM)), 'resubscribed');
    expect(ops[0]).toBe('sub');
    // Two operations queued at once: only the last one clears the channel's entry.
    const ch = channelFor(OTHER_ROOM);
    const first = internals(a.fanout).reconcile(ch);
    const second = internals(a.fanout).reconcile(ch);
    await Promise.all([first, second]);
    await settle();
    expect(internals(a.fanout).channelOps.has(ch)).toBe(false);
  });
});

describe('review fixes', () => {
  it('D5: a document sends at most 8 catch-up replies a second, whoever asks', async () => {
    const hub = new MemoryHub();
    const a = node(hub);
    const ca = await a.open();
    await para(ca, 'state');
    await settle();
    const spy = hub.connect();
    const sv = encodeSyncRequest(Y.encodeStateVector(new Y.Doc()));
    for (let i = 0; i < 30; i++) await new Outsider(spy).send(MessageType.SYNC_REQUEST, ROOM, sv);
    await settle();
    expect(a.fanout.metrics.syncRepliesSent).toBe(8);
    expect(a.fanout.metrics.syncRepliesThrottled).toBe(22);
    // M6: held over to the next windows rather than dropped, within the same budget.
    expect(a.fanout.metrics.syncRepliesPostponed).toBe(22);
    // Bytes count too: a diff of more than twice the document limit a second is held back.
    const big = node(hub, { limits: { maxUpdateBytes: 64_000, maxDocumentBytes: 16_384 } });
    const cb = await big.open(OTHER_ROOM);
    for (let i = 0; i < 3; i++) await para(cb, 'w'.repeat(4_000));
    await settle();
    await spy.subscribe(channelFor(OTHER_ROOM));
    for (let i = 0; i < 4; i++) {
      await new Outsider(spy).send(
        MessageType.SYNC_REQUEST,
        OTHER_ROOM,
        encodeSyncRequest(Y.encodeStateVector(new Y.Doc())),
      );
    }
    await settle();
    expect(big.fanout.metrics.syncRepliesSent).toBe(2); // ≈12 KB each, 32 KB a second
    expect(big.fanout.metrics.syncRepliesThrottled).toBe(2);
    // A second later, the budget is back: the two held over are sent first (M6), and fill it.
    await new Promise((r) => setTimeout(r, 1_050));
    expect(big.fanout.metrics.syncRepliesSent).toBe(4);
    await new Outsider(spy).send(
      MessageType.SYNC_REQUEST,
      OTHER_ROOM,
      encodeSyncRequest(Y.encodeStateVector(new Y.Doc())),
    );
    await settle();
    expect(big.fanout.metrics.syncRepliesSent).toBe(4); // over this second's bytes: held over
    expect(big.fanout.metrics.syncRepliesPostponed).toBe(3);
    await new Promise((r) => setTimeout(r, 1_000));
    expect(big.fanout.metrics.syncRepliesSent).toBe(5);
  });

  it('M6: replies over the budget are held over (at most 32, counted once), sent in the next windows, never to a refused or departed peer', async () => {
    const hub = new MemoryHub();
    const a = node(hub);
    const ca = await a.open();
    await para(ca, 'state');
    await settle();
    const spy = hub.connect();
    const empty = Y.encodeStateVector(new Y.Doc());
    const sv = encodeSyncRequest(empty);
    const askers = Array.from({ length: 50 }, () => new Outsider(spy));
    for (const o of askers) await o.send(MessageType.SYNC_REQUEST, ROOM, sv);
    await settle();
    const m = a.fanout.metrics;
    expect(m.syncRepliesSent).toBe(8);
    expect(m.syncRepliesThrottled).toBe(42);
    expect(m.syncRepliesPostponed).toBe(32); // the other 10 dropped
    type Held = Map<string, { peer: Buffer; stateVector: Uint8Array }>;
    const room = internals(a.fanout).rooms.get(ROOM) as { postponedReplies: Held };
    const held = room.postponedReplies;
    const key = (o: Outsider) => `answer:${o.sender.id.toString('hex')}`;
    // A held-over requester asks again (another state vector): replaced, not counted again.
    const again = askers[8]!;
    expect(held.has(key(again))).toBe(true);
    const later = Y.encodeStateVector(doc(ca));
    await again.send(MessageType.SYNC_REQUEST, ROOM, encodeSyncRequest(later));
    await settle();
    expect(m.syncRepliesPostponed).toBe(32);
    expect(held.get(key(again))!.stateVector).toEqual(later);
    // Copies, not views of the received message.
    expect(held.get(key(again))!.peer.buffer.byteLength).toBe(held.get(key(again))!.peer.length);
    // One held-over peer is quarantined, another leaves: neither gets its reply.
    const refused = askers[9]!.sender.id.toString('hex');
    const remote = (a.fanout as unknown as { remote: { isQuarantined(h: string): boolean } })
      .remote;
    const isQuarantined = remote.isQuarantined.bind(remote);
    remote.isQuarantined = (h) => h === refused || isQuarantined(h);
    (internals(a.fanout) as unknown as { onLeaving(s: Buffer): void }).onLeaving(
      askers[10]!.sender.id,
    );
    expect(held.size).toBe(31);
    // The next window: 8 more, the rest held again (not counted again); then the next.
    await until(() => m.syncRepliesSent === 16, 'the next window', 2_000);
    await settle();
    expect(m.syncRepliesSent).toBe(16);
    expect(m.syncRepliesPostponed).toBe(32);
    await until(() => held.size === 0, 'all sent', 5_000);
    expect(m.syncRepliesSent).toBe(8 + 30); // 31 held, one of them refused
    expect(m.syncRepliesPostponed).toBe(32);
    const to = (o: Outsider) =>
      sentReplies(a).filter((r) => decodeTarget(r).equals(o.sender.id)).length;
    expect(to(again)).toBe(1);
    expect(to(askers[9]!)).toBe(0);
    expect(to(askers[10]!)).toBe(0);
  });

  it('M6: held-over replies wait for the window’s real end, and are dropped when the document closes', async () => {
    let now = 1_000_000;
    const hub = new MemoryHub();
    const a = node(hub, { mono: () => now });
    const ca = await a.open();
    await para(ca, 'state');
    await settle();
    const spy = hub.connect();
    const sv = encodeSyncRequest(Y.encodeStateVector(new Y.Doc()));
    for (let i = 0; i < 9; i++) await new Outsider(spy).send(MessageType.SYNC_REQUEST, ROOM, sv);
    await settle();
    expect(a.fanout.metrics.syncRepliesSent).toBe(8);
    // Its timer fires (1 ms real time) while this clock says the window hasn't ended: it waits.
    await new Promise((r) => setTimeout(r, 30));
    expect(a.fanout.metrics.syncRepliesSent).toBe(8);
    now += 1_000;
    await until(() => a.fanout.metrics.syncRepliesSent === 9, 'sent once the window ended');
    expect(a.fanout.metrics.syncRepliesPostponed).toBe(1);
    // Held over again (that reply took one slot of this window), then the document closes
    // before the window ends: nothing more is sent.
    for (let i = 0; i < 8; i++) await new Outsider(spy).send(MessageType.SYNC_REQUEST, ROOM, sv);
    await settle();
    const sent = a.fanout.metrics.syncRepliesSent;
    expect(a.fanout.metrics.syncRepliesPostponed).toBe(2);
    await ca.disconnect();
    a.conns = [];
    await until(() => internals(a.fanout).rooms.size === 0, 'unloaded');
    now += 5_000;
    await new Promise((r) => setTimeout(r, 1_100));
    expect(a.fanout.metrics.syncRepliesSent).toBe(sent);
  });

  it('M6: a known sender refused for its clock is caught up with once accepted again; a replayed recording is not', async () => {
    const hub = new MemoryHub();
    const a = node(hub);
    await a.open();
    await a.open(OTHER_ROOM);
    await settle();
    const spy = hub.connect();
    const sv = encodeSyncRequest(Y.encodeStateVector(new Y.Doc()));
    const peer = new Outsider(spy);
    const recorded = peer.seal(MessageType.SYNC_REQUEST, ROOM, sv);
    await spy.publish(channelFor(ROOM), recorded); // known from now on
    await settle();
    const t = internals(a.fanout) as unknown as {
      staleSenders: Set<string>;
      rooms: Map<string, { dirty: boolean }>;
      pruneStaleSenders(): void;
      onLeaving(sender: Buffer): void;
      replay: { forget(id: Buffer): void };
    };
    const clean = () => {
      for (const r of t.rooms.values()) r.dirty = false;
    };
    clean();

    // Someone without the key replays the recording much later: refused (as stale or a replay),
    // and nothing else: the instance does not catch every document up because of it.
    const old = Date.now() - 10 * 60_000;
    const stranger = new Outsider(spy);
    await spy.publish(channelFor(ROOM), stranger.seal(MessageType.SYNC_REQUEST, ROOM, sv, old));
    await spy.publish(channelFor(ROOM), recorded);
    await settle();
    expect(t.staleSenders.size).toBe(0); // the stranger was unknown, the recording not newer
    await peer.send(MessageType.SYNC_REQUEST, ROOM, sv);
    await settle();
    expect(a.fanout.metrics.clockRecoveries).toBe(0);
    expect([...t.rooms.values()].some((r) => r.dirty)).toBe(false);

    // The peer itself, its clock 10 minutes off: refused, remembered; back in step: every open
    // document catches up (marked for the next tick), once.
    await spy.publish(channelFor(ROOM), peer.seal(MessageType.SYNC_REQUEST, ROOM, sv, old));
    await settle();
    expect(t.staleSenders.size).toBe(1);
    clean();
    await peer.send(MessageType.SYNC_REQUEST, ROOM, sv);
    await peer.send(MessageType.SYNC_REQUEST, ROOM, sv);
    await settle();
    expect(a.fanout.metrics.clockRecoveries).toBe(1);
    expect([...t.rooms.values()].map((r) => r.dirty)).toEqual([true, true]);
    expect(t.staleSenders.size).toBe(0);

    // Forgotten with the replay guard (here: quarantined), or gone: forgotten here too.
    await spy.publish(channelFor(ROOM), peer.seal(MessageType.SYNC_REQUEST, ROOM, sv, old));
    const leaver = new Outsider(spy);
    await leaver.send(MessageType.SYNC_REQUEST, ROOM, sv);
    await spy.publish(channelFor(ROOM), leaver.seal(MessageType.SYNC_REQUEST, ROOM, sv, old));
    await settle();
    expect(t.staleSenders.size).toBe(2);
    t.pruneStaleSenders(); // both still known: kept
    expect(t.staleSenders.size).toBe(2);
    t.replay.forget(peer.sender.id);
    t.pruneStaleSenders();
    expect(t.staleSenders).toEqual(new Set([leaver.sender.id.toString('hex')]));
    t.onLeaving(leaver.sender.id); // (this node isn't started: no control channel to say it)
    expect(t.staleSenders.size).toBe(0);
  });

  it('D2: a catch-up diff never carries pending structs, even from a document holding some', async () => {
    const hub = new MemoryHub();
    const a = node(hub);
    const ca = await a.open();
    // A held part straight into the document (this test node has no HeldContentGuard).
    const evil = new Y.Doc();
    evil.clientID = 4_242;
    const ups: Uint8Array[] = [];
    evil.on('update', (u: Uint8Array) => ups.push(u));
    evil.getXmlFragment('default').insert(0, [new Y.XmlElement('paragraph')]);
    const s = new Y.XmlElement('script');
    s.setAttribute('src', 'https://evil.example/x.js');
    evil.getXmlFragment('default').insert(1, [s]);
    Y.applyUpdate(doc(ca), ups[1]!);
    expect(doc(ca).store.pendingStructs).not.toBeNull();
    // And a held deletion: of a client this document has never seen.
    const forged = new Y.Doc();
    forged.clientID = 4_343;
    forged.getXmlFragment('default').insert(0, [new Y.XmlElement('paragraph')]);
    const sv = Y.encodeStateVector(forged);
    forged.getXmlFragment('default').delete(0, 1);
    Y.applyUpdate(doc(ca), Y.encodeStateAsUpdate(forged, sv));
    expect(doc(ca).store.pendingDs).not.toBeNull();
    const spy = hub.connect();
    await new Outsider(spy).send(
      MessageType.SYNC_REQUEST,
      ROOM,
      encodeSyncRequest(Y.encodeStateVector(new Y.Doc())),
    );
    await settle();
    const replies = (a.bus as MemoryBus).sent.filter(
      (m) => m.message.readUInt8(5) === MessageType.SYNC_REPLY,
    );
    expect(replies).toHaveLength(1);
    expect(replies[0]!.message.includes('evil.example')).toBe(false);
    expect(Y.decodeUpdate(replyDiff(replies[0]!.message)).ds.clients.has(4_343)).toBe(false);
    expect(doc(ca).store.pendingStructs).not.toBeNull(); // left as it was
    expect(doc(ca).store.pendingDs).not.toBeNull();
  });

  it('D5: the second half of a delta uses the same budget', async () => {
    const hub = new MemoryHub();
    const a = node(hub);
    const ca = await a.open();
    await para(ca, 'A');
    await settle();
    const spy = hub.connect();
    for (let i = 0; i < 12; i++) {
      await new Outsider(spy).send(
        MessageType.SYNC_REPLY,
        ROOM,
        encodeSyncReply(
          a.fanout.sender.id,
          paragraphUpdate('p', 8000 + i),
          Y.encodeStateVector(new Y.Doc()),
        ),
      );
    }
    await settle();
    expect(a.fanout.metrics.syncRepliesSent).toBe(8);
    expect(a.fanout.metrics.syncRepliesThrottled).toBe(4);
  });

  it('D5: second halves count against the byte budget too', async () => {
    const hub = new MemoryHub();
    const a = node(hub, { limits: { maxUpdateBytes: 64_000, maxDocumentBytes: 16_384 } });
    const ca = await a.open(OTHER_ROOM);
    for (let i = 0; i < 3; i++) await para(ca, 'w'.repeat(4_000));
    await settle();
    const spy = hub.connect();
    await spy.subscribe(channelFor(OTHER_ROOM));
    const empty = Y.encodeStateVector(new Y.Doc());
    const nothing = Y.encodeStateAsUpdate(new Y.Doc());
    for (let i = 0; i < 3; i++) {
      await new Outsider(spy).send(
        MessageType.SYNC_REPLY,
        OTHER_ROOM,
        encodeSyncReply(a.fanout.sender.id, nothing, empty),
      );
    }
    await settle();
    expect(a.fanout.metrics.syncRepliesSent).toBe(2); // ≈12 KB each, 32 KB a second
    expect(a.fanout.metrics.syncRepliesThrottled).toBe(1);
  });

  // A repeated request is genuine (the replay guard refuses copies): the first reply was lost with
  // the requester's bus. Fake timers and clock: every branch is reached on any machine.
  it.each(['answer', 'delta'] as const)(
    'an identical %s within a second is held over to the window’s end, not dropped, and sent once',
    async (kind) => {
      const hub = new MemoryHub();
      const a = node(hub);
      const ca = await a.open();
      await para(ca, 'A');
      await settle();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      const attempts = vi.spyOn(
        a.fanout as unknown as { answerSync(): void; sendDelta(): void },
        kind === 'answer' ? 'answerSync' : 'sendDelta',
      );
      const peer = new Outsider(hub.connect());
      const empty = Y.encodeStateVector(new Y.Doc());
      const nothing = Y.encodeStateAsUpdate(new Y.Doc());
      const ask = async () => {
        if (kind === 'answer') {
          await peer.send(MessageType.SYNC_REQUEST, ROOM, encodeSyncRequest(empty));
        } else {
          const reply = encodeSyncReply(a.fanout.sender.id, nothing, empty);
          await peer.send(MessageType.SYNC_REPLY, ROOM, reply);
        }
        await settle();
      };
      await ask();
      expect(sentReplies(a)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(400);
      await ask();
      expect(sentReplies(a)).toHaveLength(1);
      expect(a.fanout.metrics.syncRepliesPostponed).toBe(1);
      expect(a.fanout.metrics.syncRepliesThrottled).toBe(0); // the budget was not the reason
      await vi.advanceTimersByTimeAsync(590);
      expect(sentReplies(a)).toHaveLength(1);
      expect(attempts).toHaveBeenCalledTimes(2); // waiting, not trying again and again
      await vi.advanceTimersByTimeAsync(20);
      expect(sentReplies(a)).toHaveLength(2);
      expect(decodeTarget(sentReplies(a)[1]!).equals(peer.sender.id)).toBe(true);
      expect(shownBy(sentReplies(a)[1]!)).toContain('A');
      // And that is all: nothing is held or sent again.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sentReplies(a)).toHaveLength(2);
      expect(attempts).toHaveBeenCalledTimes(3);
    },
  );

  it.each(['answer', 'delta'] as const)(
    'repeated and invented requests (%s) stay within the reply budgets, and replies end when they do',
    async (kind) => {
      const hub = new MemoryHub();
      const a = node(hub);
      const ca = await a.open();
      await para(ca, 'A');
      await settle();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      const attempts = vi.spyOn(
        a.fanout as unknown as { answerSync(): void; sendDelta(): void },
        kind === 'answer' ? 'answerSync' : 'sendDelta',
      );
      const spy = hub.connect();
      const repeating = new Outsider(spy);
      const empty = Y.encodeStateVector(new Y.Doc());
      const nothing = Y.encodeStateAsUpdate(new Y.Doc());
      const ask = (o: Outsider) =>
        kind === 'answer'
          ? o.send(MessageType.SYNC_REQUEST, ROOM, encodeSyncRequest(empty))
          : o.send(
              MessageType.SYNC_REPLY,
              ROOM,
              encodeSyncReply(a.fanout.sender.id, nothing, empty),
            );
      const held = (
        internals(a.fanout).rooms.get(ROOM) as { postponedReplies: Map<string, unknown> }
      ).postponedReplies;
      // Windows start with the first reply; each step below stays inside one.
      const window = async (work: () => Promise<void>) => {
        const before = sentReplies(a).length;
        await work();
        await settle();
        const sent = sentReplies(a).slice(before);
        const toRepeating = sent.filter((m) => decodeTarget(m).equals(repeating.sender.id));
        expect(sent.length).toBeLessThanOrEqual(8); // the document's budget
        expect(toRepeating.length).toBeLessThanOrEqual(3); // one sender's share of it
        expect(held.size).toBeLessThanOrEqual(32);
        return sent.length;
      };
      // One sender alone, repeating the same request 20 times.
      await window(async () => {
        for (let i = 0; i < 20; i++) await ask(repeating);
      });
      expect(held.size).toBe(1); // however often it asked
      for (let w = 0; w < 3; w++) {
        const sent = await window(async () => {
          await vi.advanceTimersByTimeAsync(1_001);
          for (let i = 0; i < 20; i++) {
            await ask(repeating);
            await ask(new Outsider(spy)); // an invented id
          }
        });
        expect(sent).toBe(8);
      }
      // Nobody asks any more: what is held goes out within the budget, then silence.
      let windows = 0;
      while (held.size > 0) {
        expect(++windows).toBeLessThanOrEqual(5); // 32 held, 8 a second
        await window(() => vi.advanceTimersByTimeAsync(1_001).then(() => undefined));
      }
      const total = sentReplies(a).length;
      const tries = attempts.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sentReplies(a)).toHaveLength(total);
      expect(attempts).toHaveBeenCalledTimes(tries);
    },
  );

  it('D5: throttle tables forget old requesters', async () => {
    const hub = new MemoryHub();
    let now = 0;
    const a = node(hub, { mono: () => now });
    await a.open();
    const spy = hub.connect();
    const sv = encodeSyncRequest(Y.encodeStateVector(new Y.Doc()));
    for (let i = 0; i < 70; i++) {
      now += 200; // 5 a second: within the room budget
      await new Outsider(spy).send(MessageType.SYNC_REQUEST, ROOM, sv);
      await settle(2);
    }
    const rooms = internals(a.fanout).rooms as Map<string, { repliedAt: Map<string, number> }>;
    expect(rooms.get(ROOM)!.repliedAt.size).toBeLessThanOrEqual(70);
    expect(rooms.get(ROOM)!.repliedAt.size).toBeLessThan(70);
  });

  it('D6: remote presence is capped per sender and per document, and forgotten when removed', async () => {
    const hub = new MemoryHub();
    const a = node(hub);
    const ca = await a.open();
    const aw = doc(ca).awareness;
    const spy = hub.connect();
    const greedy = new Outsider(spy);
    const many = (from: number, n: number) =>
      encodeAwareness(
        Array.from({ length: n }, (_, i) => ({
          clientId: from + i,
          clock: 1,
          state: { user: { id: UID } },
        })),
      );
    await greedy.send(MessageType.AWARENESS, ROOM, many(1_000, 100));
    await settle();
    const rooms = internals(a.fanout).rooms as Map<string, { remoteClients: Map<number, string> }>;
    expect(rooms.get(ROOM)!.remoteClients.size).toBe(64);
    expect(a.fanout.metrics.awarenessDropped).toBe(36);
    // Updating its own ids is not a new claim: still allowed at the cap.
    await greedy.send(
      MessageType.AWARENESS,
      ROOM,
      encodeAwareness([
        { clientId: 1_003, clock: 2, state: { user: { id: UID, color: '#a1b2c3' } } },
      ]),
    );
    await settle();
    expect(aw.getStates().get(1_003)).toEqual({ user: { id: UID, color: '#a1b2c3' } });
    // States removed by anything (here: the awareness timeout) take their ownership with them.
    removeAwarenessStates(aw, [1_000, 1_001], 'timeout');
    await settle(); // (Hocuspocus calls onAwarenessUpdate asynchronously)
    expect(rooms.get(ROOM)!.remoteClients.size).toBe(62);
    // Per document: 1 024 at most, across senders.
    for (let s = 0; s < 17; s++) {
      await new Outsider(spy).send(MessageType.AWARENESS, ROOM, many(10_000 + s * 100, 64));
    }
    await settle();
    expect(rooms.get(ROOM)!.remoteClients.size).toBe(1_024);
  });

  it('R2: a deletion makes cached diffs stale; old entries go by age', async () => {
    const hub = new MemoryHub();
    let now = 10_000;
    const a = node(hub, { mono: () => now });
    const ca = await a.open();
    await para(ca, 'keep');
    await para(ca, 'gone', 1);
    await settle();
    const spy = hub.connect();
    const empty = encodeSyncRequest(Y.encodeStateVector(new Y.Doc()));
    await new Outsider(spy).send(MessageType.SYNC_REQUEST, ROOM, empty);
    await settle();
    // Deleted: the state vector doesn't change, the answer must.
    await ca.transact((d) => d.getXmlFragment('default').delete(1, 1));
    await new Outsider(spy).send(MessageType.SYNC_REQUEST, ROOM, empty);
    await settle();
    const replies = sentReplies(a);
    expect(replies.map(shownBy)).toEqual([
      '<paragraph>keep</paragraph><paragraph>gone</paragraph>',
      '<paragraph>keep</paragraph>',
    ]);
    // Entries older than a second are evicted when another is added.
    const rooms = internals(a.fanout).rooms as Map<string, { diffCache: Map<string, unknown> }>;
    expect(rooms.get(ROOM)!.diffCache.size).toBe(1);
    await new Outsider(spy).send(
      MessageType.SYNC_REQUEST,
      ROOM,
      encodeSyncRequest(Y.encodeStateVector(doc(ca))),
    );
    await settle();
    expect(rooms.get(ROOM)!.diffCache.size).toBe(2);
    now += 1_500;
    await new Outsider(spy).send(MessageType.SYNC_REQUEST, ROOM, empty);
    await settle();
    expect(rooms.get(ROOM)!.diffCache.size).toBe(1);
  });

  it('R2: the reply budget is taken before a diff is encoded (CPU, not only traffic)', async () => {
    const hub = new MemoryHub();
    const a = node(hub);
    const ca = await a.open();
    await para(ca, 'x');
    await settle();
    const f = a.fanout as unknown as { diffFor: (...args: unknown[]) => Uint8Array };
    const original = f.diffFor.bind(a.fanout);
    let encodes = 0;
    f.diffFor = (...args) => {
      encodes++;
      return original(...args);
    };
    const spy = hub.connect();
    for (let i = 0; i < 30; i++) {
      const sv = new Y.Doc();
      sv.clientID = 9_000 + i;
      sv.getMap('m').set('k', i); // a distinct state vector each time
      await new Outsider(spy).send(
        MessageType.SYNC_REQUEST,
        ROOM,
        encodeSyncRequest(Y.encodeStateVector(sv)),
      );
    }
    await settle();
    expect(encodes).toBe(8);
  });

  it('a re-check that ran out of the turn’s budget runs again by itself', async () => {
    const hub = new MemoryHub();
    const a = node(hub, { remoteLimits: { passBudgetMs: 0, overBudgetMs: 30 } });
    await a.open();
    const spy = hub.connect();
    await new Outsider(spy).send(MessageType.UPDATE, ROOM, orphanUpdate(1));
    await new Outsider(spy).send(MessageType.UPDATE, ROOM, paragraphUpdate('applied', 77));
    // Nothing else arrives: only rescheduled re-checks can reach the over-budget drop.
    await until(() => (a.fanout.metrics.deferralDrops['over-budget'] ?? 0) === 1, 'dropped');
  });

  it('a local connection can claim another instance’s id only as that same user', async () => {
    const hub = new MemoryHub();
    const users = new Map<unknown, string>();
    const a = node(hub, { userOf: (c) => users.get(c) });
    const ca = await a.open();
    const aw = doc(ca).awareness;
    const spy = hub.connect();
    await new Outsider(spy).send(
      MessageType.AWARENESS,
      ROOM,
      encodeAwareness([{ clientId: 31, clock: 3, state: { user: { id: UID } } }]),
    );
    await until(() => aw.getStates().has(31), 'remote 31');
    const claim = a.fanout.presenceClaimGuard.beforeHandleAwareness!;
    const mallory = {};
    users.set(mallory, '0190d7a4-5f3b-7c2e-9a1d-000000000bad');
    const same = {};
    users.set(same, UID);
    const payload = (context: unknown) =>
      ({
        documentName: ROOM,
        context,
        states: new Map<number, Record<string, unknown>>([
          [31, { user: { id: 'x' } }],
          [32, {}],
        ]),
        removedClients: new Set<number>(),
      }) as never as Parameters<typeof claim>[0];
    const byMallory = payload(mallory);
    await claim(byMallory);
    expect([...byMallory.states.keys()]).toEqual([32]); // 31 is someone else's, elsewhere
    const unknownUser = payload({});
    await claim(unknownUser);
    expect([...unknownUser.states.keys()]).toEqual([32]);
    const bySame = payload(same);
    await claim(bySame);
    expect([...bySame.states.keys()]).toEqual([31, 32]); // a browser that moved here
    const internal = payload(undefined);
    await claim(internal);
    expect(internal.states.size).toBe(2);
    await claim({ ...payload(same), documentName: 'no-room' } as never);
    // Without a way to know users (no userOf), nobody may claim.
    const b = node(hub);
    const cb = await b.open();
    void cb;
    // (b's room exists; give it a remote holder for 31 directly.)
    const rooms = internals(b.fanout).rooms as Map<string, { remoteClients: Map<number, string> }>;
    rooms.get(ROOM)!.remoteClients.set(31, 'x');
    const anyone = payload({});
    await b.fanout.presenceClaimGuard.beforeHandleAwareness!(anyone);
    expect([...anyone.states.keys()]).toEqual([32]);
  });
});
