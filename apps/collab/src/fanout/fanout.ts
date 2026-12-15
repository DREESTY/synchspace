import type {
  Document,
  Extension,
  Hocuspocus,
  afterLoadDocumentPayload,
  beforeHandleAwarenessPayload,
  onAwarenessUpdatePayload,
  onChangePayload,
  onLoadDocumentPayload,
} from '@hocuspocus/server';
import type { Logger } from 'pino';
import {
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
  removeAwarenessStates,
} from 'y-protocols/awareness';
import * as Y from 'yjs';
import type { Rejection as ContentRejection, Verdict } from '../content/validate-update.js';
import {
  type AwarenessEntry,
  decodeAwareness,
  encodeAwareness,
  isStampedState,
} from './awareness.js';
import type { FanoutBus } from './bus.js';
import {
  CHANNEL_PREFIX,
  CONTROL_CHANNEL,
  channelFor,
  type Limits,
  MessageType,
  openEnvelope,
  sealEnvelope,
} from './envelope.js';
import type { Keyring } from './keys.js';
import { decodePayload, encodeSyncReply, encodeSyncRequest, type Payload } from './payloads.js';
import { type DropReason, RemoteContent, type RemoteLimits } from './remote-content.js';
import { ReplayGuard, Sender } from './replay.js';

/**
 * Multi-instance document editing (Phase 5 M2c; docs/PHASE_5_FANOUT_SPEC_DRAFT.md §2, §4, §6).
 *
 * Every collab instance holding a document subscribes to its channel. A change applied here from
 * a connection (already authorized and validated by access control) is published, signed, to the
 * other instances; a change received from one is authenticated, checked for freshness and replay,
 * re-validated against the content rules and only then applied, with the {@link FANOUT_REMOTE}
 * origin, which Hocuspocus relays to this instance's clients but never republishes.
 *
 * What a message can never do (§4.5): load, create or unload a document, authorize anything, touch
 * a connection, send a save confirmation, or write to the database. Remote changes reach Postgres
 * only through Persistence, like local ones, after a short delay (§6.1); each instance's "Saved"
 * still means its own commit.
 *
 * Failure model: Redis can drop, delay, duplicate and reorder messages, and be down. Nothing here
 * waits on it in a client's path except a document's first load (bounded), and every loss is
 * repaired by catch-up (`SYNC_REQUEST` / `SYNC_REPLY`, two-way state-vector deltas).
 */

/** The origin of every change applied from another instance (§6.1). Compared by identity. */
export const FANOUT_REMOTE = Object.freeze({
  source: 'local' as const,
  skipStoreHooks: true,
  context: Object.freeze({ fanout: true }),
});

export interface FanoutMetrics {
  published: number;
  publishFailures: number;
  /** Changes too large for one message even alone: left to catch-up. */
  unpublishable: number;
  received: number;
  rejected: Record<string, number>;
  applied: number;
  deferred: number;
  deferralDrops: Record<string, number>;
  invalidContent: number;
  /** Refusals by content rule (`fanout_invalid_content_total{rule}`). */
  invalidContentBy: Record<string, number>;
  quarantined: number;
  applyFailures: number;
  syncRequestsSent: number;
  syncRepliesSent: number;
  syncRepliesReceived: number;
  syncDiffTooLarge: number;
  /** Replies not sent: the document's per-second reply budget was spent. */
  syncRepliesThrottled: number;
  loadBufferOverflows: number;
  subscribeFailures: number;
  initialSyncTimeouts: number;
  remoteStores: number;
  awarenessPublished: number;
  awarenessApplied: number;
  awarenessDropped: number;
  validations: number;
  validateMsTotal: number;
  validateMsMax: number;
}

function newMetrics(): FanoutMetrics {
  return {
    published: 0,
    publishFailures: 0,
    unpublishable: 0,
    received: 0,
    rejected: {},
    applied: 0,
    deferred: 0,
    deferralDrops: {},
    invalidContent: 0,
    invalidContentBy: {},
    quarantined: 0,
    applyFailures: 0,
    syncRequestsSent: 0,
    syncRepliesSent: 0,
    syncRepliesReceived: 0,
    syncDiffTooLarge: 0,
    syncRepliesThrottled: 0,
    loadBufferOverflows: 0,
    subscribeFailures: 0,
    initialSyncTimeouts: 0,
    remoteStores: 0,
    awarenessPublished: 0,
    awarenessApplied: 0,
    awarenessDropped: 0,
    validations: 0,
    validateMsTotal: 0,
    validateMsMax: 0,
  };
}

export interface FanoutOptions {
  bus: FanoutBus;
  keyring: Keyring;
  limits: Limits;
  logger: Logger;
  /** The content rules (validateUpdate with the document model). */
  validate: (doc: Y.Doc, update: Uint8Array) => Verdict;
  /** Whether a live local connection owns this awareness client id (Presence). */
  ownsClient: (documentName: string, clientId: number) => boolean;
  ownedClients: (documentName: string) => number[];
  /** The verified user id of a connection's context (undefined: server-internal). */
  userOf?: (context: unknown) => string | undefined;
  maxSkewMs: number;
  initialSyncMs: number;
  remoteStoreDelayMs: number;
  instanceName?: string | undefined;
  remoteLimits?: Partial<RemoteLimits>;
  /** Wall clock (Unix ms) for `sentAt` and freshness; monotonic ms for local timing. */
  wall?: () => number;
  mono?: () => number;
  /** Test hook: the sender identity (fixed id). */
  sender?: Sender;
  /** Test hook: how a validated update is applied (default `Y.applyUpdate`). */
  applyUpdate?: (doc: Y.Doc, update: Uint8Array, origin: unknown) => void;
}

/** Payloads that travel on a document's channel. */
type DocPayload = Exclude<Payload, { type: 16 | 17 }>;

/** Changes larger than this are published one by one rather than merged (§2.8). */
const MERGE_LIMIT = 1024 * 1024;
const LOAD_BUFFER_MESSAGES = 1_000;
const LOAD_BUFFER_BYTES = 16 * 1024 * 1024;
const SYNC_REQUEST_INTERVAL_MS = 2_000;
const SYNC_REPLY_INTERVAL_MS = 1_000;
/**
 * Catch-up replies one document sends per second, whoever asks (review D5: the per-requester
 * limit alone let a key holder with many sender ids multiply traffic).
 */
const SYNC_REPLIES_PER_ROOM_PER_SECOND = 8;
/**
 * A diff for one pair of state vectors is reused for this long (the requester also gets live
 * updates). The per-document reply budget bounds the cache: at most 8 entries a second.
 */
const DIFF_CACHE_MS = 1_000;
/** Presence states one sender may hold in a document, and all senders together (review D6). */
const MAX_REMOTE_CLIENTS_PER_SENDER = 64;
const MAX_REMOTE_CLIENTS_PER_ROOM = 1_024;
const SUBSCRIBE_TIMEOUT_MS = 2_000;
const LOG_INTERVAL_MS = 60_000;

interface Buffered {
  sender: Buffer;
  payload: DocPayload;
  bytes: number;
}

interface Room {
  name: string;
  channel: string;
  state: 'loading' | 'open';
  document: Document;
  instance: Hocuspocus;
  subscribed: boolean;
  buffer: Buffered[];
  bufferBytes: number;
  bufferOverflowed: boolean;
  outgoing: Uint8Array[];
  flushScheduled: boolean;
  recheckScheduled: boolean;
  storeTimer: NodeJS.Timeout | undefined;
  lastSyncRequest: number;
  /** Requester (sender hex) → when we last replied to it, for the 1/s limit. */
  repliedAt: Map<string, number>;
  /**
   * Responder (sender hex) → when we last sent it a second-half delta. Kept apart from
   * `repliedAt`: having answered a peer's request must not stop us sending it what it lacks.
   */
  deltaSentAt: Map<string, number>;
  /** Replies sent in the current one-second window (any requester). */
  replyWindow: { start: number; count: number; bytes: number };
  /** (their state vector, ours) → diff, for {@link DIFF_CACHE_MS}. */
  diffCache: Map<string, { diff: Uint8Array; at: number }>;
  /** Waiters for the first SYNC_REPLY addressed to us (initial load). */
  syncWaiters: (() => void)[];
  /** Remote awareness client id → the sender that owns it (first owner kept, §4.4). */
  remoteClients: Map<number, string>;
  /** Client ids whose states this instance published (so their removal is published too). */
  publishedClients: Set<number>;
}

export class Fanout implements Extension {
  readonly extensionName = 'syncspace-fanout';
  /** Before Persistence (500): subscribe before the database read (§6.5). */
  readonly priority = 1000;

  readonly metrics: FanoutMetrics = newMetrics();
  readonly sender: Sender;

  private readonly replay: ReplayGuard;
  private readonly remote: RemoteContent;
  private readonly rooms = new Map<string, Room>();
  /** Subscribe/unsubscribe operations, one after another per channel. */
  private readonly channelOps = new Map<string, Promise<void>>();
  private readonly subscribedChannels = new Set<string>();
  private readonly logged = new Map<string, number>();
  private readonly wall: () => number;
  private readonly mono: () => number;
  private expiryTimer: NodeJS.Timeout | undefined;
  private stopped = false;

  constructor(private readonly opts: FanoutOptions) {
    this.wall = opts.wall ?? Date.now;
    this.mono = opts.mono ?? (() => performance.now());
    this.sender = opts.sender ?? new Sender();
    this.replay = new ReplayGuard({ ownId: this.sender.id, maxSkewMs: opts.maxSkewMs });
    this.remote = new RemoteContent({
      validate: opts.validate,
      apply: (_room, doc, update) => {
        (opts.applyUpdate ?? Y.applyUpdate)(doc, update, FANOUT_REMOTE);
        this.metrics.applied++; // at once or after a deferral
      },
      requestSync: (room, reason) => this.onDeferralDropped(room, reason),
      onQuarantine: (sender, reason, room) => this.onQuarantine(sender, reason, room),
      now: this.mono,
      onValidate: (ms) => {
        this.metrics.validations++;
        this.metrics.validateMsTotal += ms;
        if (ms > this.metrics.validateMsMax) this.metrics.validateMsMax = ms;
      },
      ...(opts.remoteLimits ? { limits: opts.remoteLimits } : {}),
    });
    opts.bus.onMessage((channel, message) => this.handle(channel, message));
  }

  /** Subscribes to the control channel; never throws (a down bus is caught up with later). */
  async start(): Promise<void> {
    this.expiryTimer = setInterval(() => this.guard(() => this.remote.expire()), 1_000);
    this.expiryTimer.unref();
    try {
      await this.withTimeout(this.opts.bus.subscribe(CONTROL_CHANNEL), SUBSCRIBE_TIMEOUT_MS);
      this.subscribedChannels.add(CONTROL_CHANNEL);
    } catch (e) {
      this.metrics.subscribeFailures++;
      this.opts.logger.warn(
        { err: (e as Error).message },
        'fan-out: control channel not subscribed',
      );
    }
  }

  /** Tells peers this instance is leaving, then closes the bus. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.expiryTimer);
    for (const room of [...this.rooms.values()]) this.closeRoom(room);
    await this.publish(CONTROL_CHANNEL, MessageType.INSTANCE_LEAVING, '', Buffer.alloc(0));
    await this.opts.bus.close();
  }

  /** Remote-content figures (deferral queue, quarantine) for /metrics. */
  snapshot(): Record<string, unknown> {
    const { validateMsTotal, ...rest } = this.metrics;
    return {
      ...rest,
      rejected: { ...this.metrics.rejected },
      deferralDrops: { ...this.metrics.deferralDrops },
      invalidContentBy: { ...this.metrics.invalidContentBy },
      validateMsAvg: this.metrics.validations
        ? Math.round((validateMsTotal / this.metrics.validations) * 100) / 100
        : 0,
      deferral: this.remote.stats(),
      rooms: this.rooms.size,
      senders: this.replay.size,
      busUp: this.opts.bus.up,
      senderId: this.sender.idHex,
      ...(this.opts.instanceName ? { instanceName: this.opts.instanceName } : {}),
    };
  }

  /** Updates of `documentName` waiting for content they refer to (tests and diagnostics). */
  deferredCount(documentName: string): number {
    return this.remote.pending(documentName);
  }

  isQuarantined(senderIdHex: string): boolean {
    return this.remote.isQuarantined(senderIdHex);
  }

  // ---- Hocuspocus hooks ----------------------------------------------------------------------

  async onLoadDocument({ documentName, document, instance }: onLoadDocumentPayload): Promise<void> {
    const room: Room = {
      name: documentName,
      channel: channelFor(documentName),
      state: 'loading',
      document,
      instance,
      subscribed: false,
      buffer: [],
      bufferBytes: 0,
      bufferOverflowed: false,
      outgoing: [],
      flushScheduled: false,
      recheckScheduled: false,
      storeTimer: undefined,
      lastSyncRequest: Number.NEGATIVE_INFINITY,
      repliedAt: new Map(),
      deltaSentAt: new Map(),
      replyWindow: { start: Number.NEGATIVE_INFINITY, count: 0, bytes: 0 },
      diffCache: new Map(),
      syncWaiters: [],
      remoteClients: new Map(),
      publishedClients: new Set(),
    };
    this.rooms.set(documentName, room);
    // Hocuspocus destroys every document it lets go of: on unload (before afterUnloadDocument)
    // and when a load fails (with no unload hook at all). That is the one place a room closes.
    document.once('destroy', () => this.closeRoom(room));
    // Any change (deletions too, which leave the state vector as it is) makes cached diffs stale.
    document.on('update', () => room.diffCache.clear());
    try {
      await this.withTimeout(this.reconcile(room.channel), SUBSCRIBE_TIMEOUT_MS);
      room.subscribed = this.subscribedChannels.has(room.channel);
    } catch (e) {
      // Degraded, not refused: the document is served from the database and catches up once
      // the bus is back (M2d). Live edits from other instances are delayed meanwhile.
      this.metrics.subscribeFailures++;
      this.opts.logger.warn(
        { room: documentName, err: (e as Error).message },
        'fan-out: document opened without its channel (bus down)',
      );
    }
  }

  async afterLoadDocument({ documentName, document }: afterLoadDocumentPayload): Promise<void> {
    const room = this.rooms.get(documentName);
    if (!room || room.document !== document) return;
    room.state = 'open';
    const buffered = room.buffer;
    room.buffer = [];
    room.bufferBytes = 0;
    for (const b of buffered) {
      // A sender quarantined while the document loaded: its buffered messages go too.
      if (this.remote.isQuarantined(b.sender.toString('hex'))) continue;
      this.guard(() => this.dispatch(room, b.sender, b.payload));
    }
    if (!room.subscribed) return;
    let peers = 0;
    try {
      peers = (await this.withTimeout(this.opts.bus.subscribers(room.channel), 1_000)) - 1;
    } catch {
      peers = room.bufferOverflowed ? 1 : 0;
    }
    if (peers <= 0 && !room.bufferOverflowed) return;
    // Peers may hold changes not stored yet: ask, and wait (bounded) for the first answer, so a
    // client's first sync already includes them (§6.5; connections attach after this hook).
    const answered = new Promise<boolean>((resolve) => {
      room.syncWaiters.push(() => resolve(true));
      setTimeout(() => resolve(false), this.opts.initialSyncMs).unref();
    });
    this.requestSync(room, true);
    if (!(await answered)) this.metrics.initialSyncTimeouts++;
  }

  async onChange({ documentName, transactionOrigin, update }: onChangePayload): Promise<void> {
    // Hocuspocus neither awaits nor catches this hook: it must never throw.
    this.guard(() => {
      if (transactionOrigin === FANOUT_REMOTE) return; // never republish remote content
      const room = this.rooms.get(documentName);
      if (!room || room.state !== 'open') return;
      room.outgoing.push(update);
      if (room.flushScheduled) return;
      room.flushScheduled = true;
      setImmediate(() => this.guard(() => this.flushOutgoing(room)));
    });
  }

  async onAwarenessUpdate(data: onAwarenessUpdatePayload): Promise<void> {
    // Not awaited or caught by Hocuspocus either.
    this.guard(() => {
      const room = this.rooms.get(data.documentName);
      if (!room) return;
      // Whatever removed a state (its owner, a timeout, a reclaim): its remote owner is forgotten.
      for (const id of data.removed) room.remoteClients.delete(id);
      if (data.transactionOrigin === FANOUT_REMOTE) return; // remote states are never republished
      // (Connections attach only once the room is open: a local change can't come earlier.)
      const changed = [...data.added, ...data.updated, ...data.removed];
      const ids = changed.filter((id) => {
        if (this.opts.ownsClient(room.name, id)) {
          room.publishedClients.add(id);
          return true;
        }
        // A local client's presence going away (its connection closed): publish the removal.
        if (room.publishedClients.has(id) && !data.awareness.getStates().has(id)) {
          room.publishedClients.delete(id);
          return true;
        }
        return false;
      });
      if (ids.length === 0) return;
      this.publishAwareness(room, encodeAwarenessUpdate(data.awareness, ids));
    });
  }

  /**
   * A local connection's presence for a client id another instance's message claimed first: the
   * local connection wins (its identity is verified here). The remote state and its clock go, so
   * the local client's lower clock is accepted (runs before Presence, which then takes ownership).
   */
  /**
   * Runs before Presence (priority 950 > 900), on what a local connection sends (second review):
   * an id another instance's user holds can be claimed here only by that same user (a browser
   * that reconnected here keeps its Yjs client id). Anyone else's claim is dropped before Presence
   * could give them the id, so a local connection can't replace another instance's user, nor
   * hide them with a high clock.
   */
  readonly presenceClaimGuard: Extension = {
    extensionName: 'syncspace-fanout-presence-claims',
    priority: 950,
    beforeHandleAwareness: async (data: beforeHandleAwarenessPayload) => {
      this.guard(() => {
        const room = this.rooms.get(data.documentName);
        if (!room || data.context === undefined) return;
        const user = this.opts.userOf?.(data.context);
        const states = room.document.awareness.getStates();
        for (const id of [...data.states.keys()]) {
          if (!room.remoteClients.has(id)) continue;
          const holder = (states.get(id) as { user?: { id?: unknown } } | undefined)?.user?.id;
          if (user === undefined || holder !== user) {
            data.states.delete(id);
            this.metrics.awarenessDropped++;
          }
        }
      });
    },
  };

  /**
   * Runs after Presence (priority 800 < 900), on what a local connection sends (review D7):
   * - it can't remove another instance's user (Presence has no owner for those ids);
   * - an id a remote message holds is taken over only once Presence gave it to this connection
   *   (a browser that reconnected here keeps its Yjs client id): the remote state is removed
   *   first, or its higher clock would hide the local one.
   */
  readonly presenceGuard: Extension = {
    extensionName: 'syncspace-fanout-presence',
    priority: 800,
    beforeHandleAwareness: async (data: beforeHandleAwarenessPayload) => {
      this.guard(() => {
        const room = this.rooms.get(data.documentName);
        if (!room) return;
        for (const id of [...data.removedClients]) {
          if (room.remoteClients.has(id)) data.removedClients.delete(id);
        }
        const reclaimed = [...data.states.keys()].filter(
          (id) => room.remoteClients.has(id) && this.opts.ownsClient(room.name, id),
        );
        if (reclaimed.length === 0) return;
        const awareness = room.document.awareness;
        for (const id of reclaimed) room.remoteClients.delete(id);
        removeAwarenessStates(awareness, reclaimed, FANOUT_REMOTE);
        for (const id of reclaimed) awareness.meta.delete(id);
      });
    },
  };

  // ---- receiving ------------------------------------------------------------------------------

  /**
   * One message from the bus. Synchronous, and nothing escapes it (§2.7): the steps run in the
   * normative order and every refusal is counted.
   */
  handle(channel: string, message: Buffer): void {
    this.guard(() => {
      if (this.stopped || !this.subscribedChannels.has(channel)) return;
      this.metrics.received++;
      const opened = openEnvelope(message, channel, this.opts.keyring, this.opts.limits);
      if (!opened.ok) return this.reject(opened.reason, undefined, channel);
      const e = opened.envelope;
      const verdict = this.replay.accept(e.senderId, e.seq, e.sentAt, this.wall());
      if (verdict === 'own') return;
      if (verdict !== 'ok') return this.reject(verdict, e.senderId, channel);
      if (this.remote.isQuarantined(e.senderId.toString('hex'))) {
        return this.reject('quarantined', e.senderId, channel);
      }
      const decoded = decodePayload(e, this.opts.limits);
      if (!decoded.ok) return this.reject('malformed', e.senderId, channel);
      const payload = decoded.payload;

      // The envelope admits control types only on the control channel, and only them there.
      if (payload.type === MessageType.HEARTBEAT || payload.type === MessageType.INSTANCE_LEAVING) {
        return this.onControl(e.senderId, payload.type);
      }
      const room = this.rooms.get(e.room);
      if (!room) return; // not open here: never load a document for a message
      if (room.state === 'loading') return this.bufferWhileLoading(room, e.senderId, payload);
      this.dispatch(room, e.senderId, payload);
    });
  }

  private onControl(sender: Buffer, type: MessageType): void {
    if (type === MessageType.INSTANCE_LEAVING) {
      const hex = sender.toString('hex');
      for (const room of this.rooms.values()) this.removeRemoteClients(room, hex);
    }
    // HEARTBEAT: key-mismatch detection and peer health are M2d.
  }

  private bufferWhileLoading(room: Room, sender: Buffer, payload: DocPayload): void {
    // Only what changes state once the document is here; requests are answered by the next sync.
    if (
      payload.type !== MessageType.UPDATE &&
      payload.type !== MessageType.SYNC_REPLY &&
      payload.type !== MessageType.AWARENESS
    ) {
      return;
    }
    if (room.bufferOverflowed) return;
    const bytes = sizeOf(payload);
    if (
      room.buffer.length + 1 > LOAD_BUFFER_MESSAGES ||
      room.bufferBytes + bytes > LOAD_BUFFER_BYTES
    ) {
      // The load's catch-up brings the same content (afterLoadDocument always asks then).
      room.buffer = [];
      room.bufferBytes = 0;
      room.bufferOverflowed = true;
      this.metrics.loadBufferOverflows++;
      return;
    }
    room.buffer.push({ sender, payload, bytes });
    room.bufferBytes += bytes;
  }

  private dispatch(room: Room, sender: Buffer, payload: DocPayload): void {
    switch (payload.type) {
      case MessageType.UPDATE:
        return this.receiveContent(room, sender, payload.update, false);
      case MessageType.SYNC_REQUEST:
        return this.answerSync(room, sender, payload.stateVector);
      case MessageType.SYNC_REPLY:
        return this.receiveSyncReply(room, sender, payload);
      case MessageType.AWARENESS:
        return this.receiveAwareness(room, sender, payload.update);
      case MessageType.AWARENESS_QUERY:
        return this.answerAwarenessQuery(room);
    }
  }

  /** `complete`: a catch-up diff (everything the sender has beyond our state vector). */
  private receiveContent(room: Room, sender: Buffer, update: Uint8Array, complete: boolean): void {
    const hex = sender.toString('hex');
    const result = this.remote.receive(room.name, room.document, hex, update, { complete });
    switch (result) {
      case 'applied':
        this.afterRemoteApply(room);
        return;
      case 'deferred':
        this.metrics.deferred++;
        return;
      case 'refused':
        return this.reject('invalid-content', sender, room.channel);
      case 'dropped': // counted, and a catch-up asked for, by onDeferralDropped
        return;
      case 'apply-failed':
        this.metrics.applyFailures++;
        return this.reject('apply-failed', sender, room.channel);
      case 'duplicate':
        return;
    }
  }

  private afterRemoteApply(room: Room): void {
    this.scheduleRemoteStore(room);
    this.scheduleRecheck(room);
  }

  /**
   * Re-checks the room's deferred updates next turn. When the instance's budget for the turn ran
   * out first, it tries again the turn after (second review: a room could otherwise wait for its
   * next remote update, or its expiry).
   */
  private scheduleRecheck(room: Room): void {
    if (room.recheckScheduled || this.remote.pending(room.name) === 0) return;
    room.recheckScheduled = true;
    setImmediate(() =>
      this.guard(() => {
        room.recheckScheduled = false;
        if (this.rooms.get(room.name) !== room) return;
        const before = this.metrics.applied;
        const more = this.remote.recheck(room.name, room.document);
        if (this.metrics.applied > before) this.scheduleRemoteStore(room);
        if (more) this.scheduleRecheck(room);
      }),
    );
  }

  /** A peer asks for what it lacks: the diff from its state vector, plus ours (two-way delta). */
  private answerSync(room: Room, requester: Buffer, stateVector: Uint8Array): void {
    const hex = requester.toString('hex');
    const now = this.mono();
    if (now - (room.repliedAt.get(hex) ?? Number.NEGATIVE_INFINITY) < SYNC_REPLY_INTERVAL_MS) {
      return;
    }
    remember(room.repliedAt, hex, now);
    if (!this.takeReplySlot(room)) return;
    const diff = this.diffFor(room, stateVector);
    if (diff.byteLength > this.opts.limits.maxDocumentBytes) {
      this.metrics.syncDiffTooLarge++;
      this.logOnce(`diff-too-large:${room.name}`, () =>
        this.opts.logger.error(
          { room: room.name, bytes: diff.byteLength },
          'fan-out: catch-up diff over the document limit; not sent',
        ),
      );
      return;
    }
    if (!this.takeReplyBytes(room, diff.byteLength)) return;
    const payload = encodeSyncReply(requester, diff, Y.encodeStateVector(room.document));
    this.metrics.syncRepliesSent++;
    void this.publish(room.channel, MessageType.SYNC_REPLY, room.name, payload);
  }

  private receiveSyncReply(
    room: Room,
    sender: Buffer,
    reply: { target: Buffer; diff: Buffer; stateVector: Buffer },
  ): void {
    if (!reply.target.equals(this.sender.id)) return; // addressed to another instance
    this.metrics.syncRepliesReceived++;
    this.receiveContent(room, sender, reply.diff, true);
    for (const resolve of room.syncWaiters.splice(0)) resolve();
    // Second half of the delta: what the responder lacks, addressed to it alone, no further reply.
    if (reply.stateVector.length === 0) return;
    const hex = sender.toString('hex');
    const now = this.mono();
    if (now - (room.deltaSentAt.get(hex) ?? Number.NEGATIVE_INFINITY) < SYNC_REPLY_INTERVAL_MS) {
      return;
    }
    if (!this.takeReplySlot(room)) return;
    const diff = this.diffFor(room, reply.stateVector);
    if (!hasContent(diff) || diff.byteLength > this.opts.limits.maxDocumentBytes) return;
    if (!this.takeReplyBytes(room, diff.byteLength)) return;
    remember(room.deltaSentAt, hex, now);
    this.metrics.syncRepliesSent++;
    void this.publish(
      room.channel,
      MessageType.SYNC_REPLY,
      room.name,
      encodeSyncReply(sender, diff, new Uint8Array(0)),
    );
  }

  /** `Y.encodeStateAsUpdate(doc, sv)`, reused for identical requests within one turn (§4.3.2). */
  /**
   * The document's budget of catch-up replies for this second, whoever asks: a slot is taken
   * before the diff is encoded (so the budget bounds CPU too), bytes once its size is known (at
   * most twice the document limit a second). Past it, requests wait for the requester's next round.
   */
  private takeReplySlot(room: Room): boolean {
    const now = this.mono();
    const w = room.replyWindow;
    if (now - w.start >= 1_000) {
      w.start = now;
      w.count = 0;
      w.bytes = 0;
    }
    if (w.count >= SYNC_REPLIES_PER_ROOM_PER_SECOND) {
      this.metrics.syncRepliesThrottled++;
      return false;
    }
    w.count++;
    return true;
  }

  private takeReplyBytes(room: Room, bytes: number): boolean {
    const w = room.replyWindow;
    if (w.bytes + bytes > 2 * this.opts.limits.maxDocumentBytes) {
      this.metrics.syncRepliesThrottled++;
      return false;
    }
    w.bytes += bytes;
    return true;
  }

  private diffFor(room: Room, stateVector: Uint8Array): Uint8Array {
    const now = this.mono();
    const key = `${Buffer.from(stateVector).toString('base64')}\0${Buffer.from(Y.encodeStateVector(room.document)).toString('base64')}`;
    const cached = room.diffCache.get(key);
    if (cached && now - cached.at < DIFF_CACHE_MS) return cached.diff;
    // Never anything pending (structs or deletions): it is unchecked. HeldContentGuard discards it
    // on every server document; this keeps a diff clean even without it.
    const store = room.document.store;
    const pending = { structs: store.pendingStructs, ds: store.pendingDs };
    store.pendingStructs = null;
    store.pendingDs = null;
    let diff: Uint8Array;
    try {
      diff = Y.encodeStateAsUpdate(room.document, stateVector);
    } finally {
      store.pendingStructs = pending.structs;
      store.pendingDs = pending.ds;
    }
    for (const [k, e] of room.diffCache) if (now - e.at >= DIFF_CACHE_MS) room.diffCache.delete(k);
    room.diffCache.set(key, { diff, at: now });
    return diff;
  }

  private receiveAwareness(room: Room, sender: Buffer, update: Uint8Array): void {
    const entries = decodeAwareness(update);
    if (!entries) return this.reject('invalid-awareness', sender, room.channel);
    const hex = sender.toString('hex');
    const own = room.document.awareness.clientID;
    const kept: AwarenessEntry[] = [];
    let fromSender = 0;
    for (const s of room.remoteClients.values()) if (s === hex) fromSender++;
    for (const entry of entries) {
      const owner = room.remoteClients.get(entry.clientId);
      const ownedHere =
        entry.clientId === own ||
        room.publishedClients.has(entry.clientId) ||
        this.opts.ownsClient(room.name, entry.clientId);
      if (ownedHere || (owner !== undefined && owner !== hex)) {
        this.metrics.awarenessDropped++;
        continue;
      }
      if (entry.state === null) {
        if (owner === hex) {
          room.remoteClients.delete(entry.clientId);
          kept.push(entry);
        }
        continue;
      }
      if (!isStampedState(entry.state)) {
        this.metrics.awarenessDropped++;
        this.reject('invalid-awareness', sender, room.channel);
        continue;
      }
      if (
        owner === undefined &&
        (fromSender >= MAX_REMOTE_CLIENTS_PER_SENDER ||
          room.remoteClients.size >= MAX_REMOTE_CLIENTS_PER_ROOM)
      ) {
        this.metrics.awarenessDropped++; // bounded memory, whatever a sender claims (D6)
        continue;
      }
      if (owner === undefined) fromSender++;
      room.remoteClients.set(entry.clientId, hex);
      kept.push(entry);
    }
    if (kept.length === 0) return;
    applyAwarenessUpdate(room.document.awareness, encodeAwareness(kept), FANOUT_REMOTE);
    this.metrics.awarenessApplied += kept.length;
  }

  private answerAwarenessQuery(room: Room): void {
    const ids = this.opts
      .ownedClients(room.name)
      .filter((id) => room.document.awareness.getStates().has(id));
    if (ids.length === 0) return;
    for (const id of ids) room.publishedClients.add(id);
    this.publishAwareness(room, encodeAwarenessUpdate(room.document.awareness, ids));
  }

  private removeRemoteClients(room: Room, senderHex: string): void {
    const ids = [...room.remoteClients].filter(([, s]) => s === senderHex).map(([id]) => id);
    if (ids.length === 0) return;
    for (const id of ids) room.remoteClients.delete(id);
    const states = room.document.awareness.getStates();
    const entries = ids
      .filter((id) => states.has(id))
      .map((id) => ({
        clientId: id,
        clock: room.document.awareness.meta.get(id)!.clock + 1, // a state always has its meta
        state: null,
      }));
    if (entries.length > 0) {
      applyAwarenessUpdate(room.document.awareness, encodeAwareness(entries), FANOUT_REMOTE);
    }
  }

  // ---- deferral, quarantine, catch-up ---------------------------------------------------------

  private onDeferralDropped(roomName: string, reason: DropReason): void {
    this.metrics.deferralDrops[reason] = (this.metrics.deferralDrops[reason] ?? 0) + 1;
    const room = this.rooms.get(roomName);
    if (room && room.state === 'open') this.requestSync(room, false);
  }

  private onQuarantine(sender: string, reason: ContentRejection, room: string): void {
    this.metrics.invalidContent++;
    this.metrics.invalidContentBy[reason] = (this.metrics.invalidContentBy[reason] ?? 0) + 1;
    this.metrics.quarantined++;
    this.replay.forget(Buffer.from(sender, 'hex'));
    // Security event: an honest peer validated this content already (§4.3).
    this.opts.logger.error(
      { sender, room, reason, alert: 'fanout_invalid_content' },
      'fan-out: content refused by the rules; sender quarantined',
    );
  }

  /** Asks every peer for what this instance lacks; at most once per document per 2 s. */
  private requestSync(room: Room, force: boolean): void {
    const now = this.mono();
    if (!force && now - room.lastSyncRequest < SYNC_REQUEST_INTERVAL_MS) return;
    room.lastSyncRequest = now;
    this.metrics.syncRequestsSent++;
    const payload = encodeSyncRequest(Y.encodeStateVector(room.document));
    void this.publish(room.channel, MessageType.SYNC_REQUEST, room.name, payload);
  }

  // ---- publishing -----------------------------------------------------------------------------

  private flushOutgoing(room: Room): void {
    room.flushScheduled = false;
    const updates = room.outgoing;
    room.outgoing = [];
    if (updates.length === 0 || this.rooms.get(room.name) !== room) return;
    const total = updates.reduce((n, u) => n + u.byteLength, 0);
    const limit = this.opts.limits.maxUpdateBytes;
    const pieces =
      updates.length > 1 && total <= Math.min(MERGE_LIMIT, limit)
        ? [Y.mergeUpdates(updates)]
        : updates;
    let unpublished = false;
    for (const piece of pieces) {
      if (piece.byteLength > limit) {
        this.metrics.unpublishable++;
        unpublished = true;
        continue;
      }
      void this.publish(room.channel, MessageType.UPDATE, room.name, piece);
    }
    // Too big for one message: peers get it through catch-up, started now. Our request makes
    // each peer reply with its state vector, and we answer with the delta (up to the document
    // limit), as at load (§6.5).
    if (unpublished) this.requestSync(room, true);
  }

  private publishAwareness(room: Room, update: Uint8Array): void {
    this.metrics.awarenessPublished++;
    void this.publish(room.channel, MessageType.AWARENESS, room.name, update);
  }

  /** Seals and publishes one message. Never rejects: a failure is counted (catch-up repairs). */
  private async publish(
    channel: string,
    type: MessageType,
    room: string,
    payload: Uint8Array,
  ): Promise<void> {
    try {
      const message = sealEnvelope(
        {
          type,
          senderId: this.sender.id,
          seq: this.sender.next(),
          sentAt: this.wall(),
          room,
          payload,
        },
        this.opts.keyring.active,
        channel,
        this.opts.limits,
      );
      await this.opts.bus.publish(channel, message);
      this.metrics.published++;
    } catch (e) {
      this.metrics.publishFailures++;
      this.logOnce('publish-failed', () =>
        this.opts.logger.warn({ err: (e as Error).message }, 'fan-out: publish failed'),
      );
    }
  }

  // ---- storing remote changes -----------------------------------------------------------------

  /**
   * Remote changes are applied with `skipStoreHooks`, so Hocuspocus doesn't schedule a store for
   * them; this does, after the remote delay (§6.1). Persistence then stores its whole queue, and
   * its `persisted` message still covers only what this instance committed.
   */
  private scheduleRemoteStore(room: Room): void {
    if (room.storeTimer) return;
    const instance = room.instance;
    room.storeTimer = setTimeout(() => {
      room.storeTimer = undefined; // closeRoom clears a pending timer: the room is open here
      this.metrics.remoteStores++;
      instance
        .storeDocumentHooks(room.document, {
          instance,
          clientsCount: room.document.getConnectionsCount(),
          document: room.document,
          lastContext: FANOUT_REMOTE.context,
          lastTransactionOrigin: FANOUT_REMOTE,
          documentName: room.name,
        })
        .catch(() => undefined); // failures are Persistence's (kept in memory, retried)
    }, this.opts.remoteStoreDelayMs);
    room.storeTimer.unref();
  }

  // ---- rooms and subscriptions ----------------------------------------------------------------

  private closeRoom(room: Room): void {
    if (this.rooms.get(room.name) !== room) return;
    this.rooms.delete(room.name);
    clearTimeout(room.storeTimer);
    room.storeTimer = undefined;
    for (const resolve of room.syncWaiters.splice(0)) resolve();
    this.remote.forget(room.name);
    void this.reconcile(room.channel).catch(() => undefined);
  }

  /**
   * Brings the channel's subscription in line with whether its room is open, one operation at a
   * time per channel (a document can be unloaded and opened again while Redis answers).
   */
  private reconcile(channel: string): Promise<void> {
    const previous = this.channelOps.get(channel) ?? Promise.resolve();
    const run = previous.then(async () => {
      const wanted = !this.stopped && this.rooms.has(channel.slice(CHANNEL_PREFIX.length));
      const have = this.subscribedChannels.has(channel);
      if (wanted && !have) {
        await this.opts.bus.subscribe(channel);
        this.subscribedChannels.add(channel);
      } else if (!wanted && have) {
        this.subscribedChannels.delete(channel);
        await this.opts.bus.unsubscribe(channel);
      }
    });
    const settled = run.catch(() => undefined);
    this.channelOps.set(channel, settled);
    void settled.then(() => {
      if (this.channelOps.get(channel) === settled) this.channelOps.delete(channel);
    });
    return run;
  }

  // ---- helpers --------------------------------------------------------------------------------

  private reject(reason: string, sender: Buffer | undefined, channel: string): void {
    this.metrics.rejected[reason] = (this.metrics.rejected[reason] ?? 0) + 1;
    const senderHex = sender?.toString('hex');
    this.logOnce(`${reason}:${senderHex ?? '-'}`, () =>
      this.opts.logger.warn(
        { reason, sender: senderHex, room: channel.slice(CHANNEL_PREFIX.length) },
        'fan-out: message refused',
      ),
    );
  }

  private logOnce(key: string, log: () => void): void {
    const now = this.mono();
    const last = this.logged.get(key);
    if (last !== undefined && now - last < LOG_INTERVAL_MS) return;
    if (this.logged.size > 10_000) this.logged.clear();
    this.logged.set(key, now);
    log();
  }

  private guard(work: () => void): void {
    try {
      work();
    } catch (e) {
      this.metrics.rejected['internal-error'] = (this.metrics.rejected['internal-error'] ?? 0) + 1;
      this.logOnce('internal-error', () =>
        this.opts.logger.error({ err: (e as Error).message }, 'fan-out: internal error'),
      );
    }
  }

  private withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    return Promise.race([
      p,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
        timer.unref();
      }),
    ]).finally(() => clearTimeout(timer));
  }
}

function sizeOf(payload: Extract<DocPayload, { type: 1 | 3 | 4 }>): number {
  return payload.type === MessageType.SYNC_REPLY
    ? payload.diff.byteLength + payload.stateVector.byteLength
    : payload.update.byteLength;
}

/** Whether an update carries any struct or deletion (not the 2-byte empty update). */
function hasContent(update: Uint8Array): boolean {
  const decoded = Y.decodeUpdate(update);
  return decoded.structs.length > 0 || decoded.ds.clients.size > 0;
}

/** Sets a throttle timestamp, dropping entries older than a second once the map grows. */
function remember(map: Map<string, number>, key: string, now: number): void {
  if (map.size >= 64) {
    for (const [k, at] of map) if (now - at >= SYNC_REPLY_INTERVAL_MS) map.delete(k);
  }
  map.set(key, now);
}
