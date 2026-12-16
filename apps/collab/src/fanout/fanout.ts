import { createHash } from 'node:crypto';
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
import {
  decodePayload,
  encodeHeartbeat,
  encodeSyncReply,
  encodeSyncRequest,
  type Payload,
} from './payloads.js';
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
  /** Remote states Yjs ignored (older than one seen here): no ownership taken (M3). */
  awarenessStale: number;
  /** Remote presence removed because its owner left, went silent, or the bus was lost (M3). */
  presenceRemoved: number;
  validations: number;
  validateMsTotal: number;
  validateMsMax: number;
  /** Recovery (M2d). */
  busLost: number;
  resubscribes: number;
  resubscribeFailures: number;
  /** Milliseconds from the last loss of the bus to every channel subscribed again. */
  lastRecoveryMs: number;
  heartbeatsSent: number;
  heartbeatsReceived: number;
  antiEntropyRounds: number;
  /** Catch-up replies that changed the document (something had been missed). */
  syncRepairs: number;
  /** 1 while a key mismatch is seen (gauge), and how often one began. */
  keyMismatch: number;
  keyMismatchEvents: number;
  /** The bus delivered nothing back for a while (silent loss): the subscriptions were renewed. */
  watchdogResets: number;
  /** Catch-up requests sent again because nothing answered the last one. */
  syncRetries: number;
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
    awarenessStale: 0,
    presenceRemoved: 0,
    validations: 0,
    validateMsTotal: 0,
    validateMsMax: 0,
    busLost: 0,
    resubscribes: 0,
    resubscribeFailures: 0,
    lastRecoveryMs: 0,
    heartbeatsSent: 0,
    heartbeatsReceived: 0,
    antiEntropyRounds: 0,
    syncRepairs: 0,
    keyMismatch: 0,
    keyMismatchEvents: 0,
    watchdogResets: 0,
    syncRetries: 0,
  };
}

/** What `/health` reports for the fan-out (ids and counts only, never a secret). */
export interface FanoutHealth {
  /** `ok`; `bus-down` (Redis lost or a subscription missing); `key-mismatch` (§3.5, degraded). */
  state: 'ok' | 'bus-down' | 'key-mismatch' | 'stopped';
  peers: number;
}

/** Key details for operators (`/metrics` `fanout.keys`): public key ids and instance ids only. */
export interface FanoutKeyStatus {
  activeKeyId: string;
  acceptedKeyIds: string[];
  /** Peers whose messages carry a key this instance doesn't accept (unauthenticated ids). */
  unknownKeyPeers: { sender: string; keyId: string }[];
  /** Authenticated peers that don't accept this instance's active key. */
  peersRejectingOurKey: string[];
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
  /** Anti-entropy period per open document (COLLAB_FANOUT_ANTI_ENTROPY_MS, default 60 s). */
  antiEntropyMs?: number;
  /** Heartbeat period (default 5 s); a peer is live for three periods. Tests shorten it. */
  heartbeatMs?: number;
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
const RESUBSCRIBE_MAX_BACKOFF_MS = 5_000;
/**
 * Resyncing every document when keys match again happens at most this often (postponed, never
 * dropped): unauthenticated messages can make the mismatch come and go (§16.2 E5).
 */
const RESYNC_ALL_INTERVAL_MS = 30_000;
const MAX_UNKNOWN_KEY_PEERS = 256;
/** New unknown-key senders noted per minute (they come from unauthenticated headers). */
const MAX_NEW_UNKNOWN_KEY_PEERS_PER_MINUTE = 16;
/**
 * Catch-up replies one sender can get from one document per second (of its 8): an instance that
 * loads and reconnects twice within a second still gets all three answers.
 */
const SYNC_REPLIES_PER_SENDER_PER_SECOND = 3;
/** An unanswered recovery catch-up request is sent again this many times, every 2 s. */
const SYNC_RETRIES = 3;
/** Own messages not echoed back for this many heartbeat periods: the subscription is gone. */
const WATCHDOG_PERIODS = 3;
/** A document answers awareness queries at most this often (one answer serves every peer). */
const AWARENESS_ANSWER_INTERVAL_MS = 1_000;
/**
 * Removals of local presence are published again (after a failed publish, a reconnect, a peer's
 * return) for this long: the awareness timeout, after which peers drop the state anyway (M3).
 */
const REMOVAL_RETRY_MS = 30_000;
/**
 * A remote presence clock may move this far past the clock seen here, at most (review M3-F2). An
 * honest browser adds one per change; a key holder jumping to 2^50 and then removing the id would
 * hide that user here until their browser reloads.
 */
const MAX_CLOCK_JUMP = 1_000_000;
const LOG_INTERVAL_MS = 60_000;

/**
 * An id whose state was removed here without its owner saying so (review M3-F3): who held it
 * (`undefined`: a local connection) and the lowest clock its owner can still send. Only states
 * at or above it are accepted, so a delayed older state can't bring a departed user back.
 */
interface Presumption {
  owner: string | undefined;
  floor: number;
}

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
  /**
   * (requester, its state vector, our version) → when we last replied, for the 1/s limit: only a
   * reply that would be the same is suppressed (M2d: a requester that reconnects within a second,
   * or a document that changed, gets its answer).
   */
  repliedAt: Map<string, number>;
  /**
   * The same for second-half deltas we send. Kept apart from `repliedAt`: having answered a peer's
   * request must not stop us sending it what it lacks.
   */
  deltaSentAt: Map<string, number>;
  /** Bumped by every change to the document (any origin): part of the throttle keys. */
  version: number;
  /** Replies sent in the current one-second window (any requester). */
  replyWindow: { start: number; count: number; bytes: number; bySender: Map<string, number> };
  /** (their state vector, ours) → diff, for {@link DIFF_CACHE_MS}. */
  diffCache: Map<string, { diff: Uint8Array; at: number }>;
  /** Waiters for the first SYNC_REPLY addressed to us (initial load). */
  syncWaiters: (() => void)[];
  /** Remote awareness client id → the sender that owns it (first owner kept, §4.4). */
  remoteClients: Map<number, string>;
  /** Client ids whose states this instance published (so their removal is published too). */
  publishedClients: Set<number>;
  /**
   * Remote ids removed here without their owner saying so (bus lost, peer silent: M3). Their
   * last clock is forgotten when the owner sends a state again, so it shows at once.
   */
  presumedGone: Map<number, Presumption>;
  /** Local presence removed recently → when: published again when it may have been missed. */
  recentRemovals: Map<number, number>;
  /** Something failed to publish: catch up (both ways) once the bus works. */
  dirty: boolean;
  /** A recovery catch-up waiting for its first answer: sent again if none comes (§16.2 E3). */
  catchUp: { since: number; tries: number } | undefined;
  awarenessAnsweredAt: number;
  /** A throttled presence answer, sent when the interval ends (postponed, not dropped: M3). */
  awarenessAnswerTimer: NodeJS.Timeout | undefined;
  /** Changes applied from peers (any route): tells a repairing catch-up from an empty one. */
  remoteChanges: number;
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
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private antiEntropyTimer: NodeJS.Timeout | undefined;
  private stopped = false;
  /**
   * Live peers (authenticated heartbeats), least recently heard first. Bounded by the replay
   * guard, which refuses messages from more than 1 024 senders before they get here.
   */
  private readonly peers = new Map<string, { seen: number; acceptsOurKey: boolean }>();
  /** Senders seen signing with a key not accepted here (from unauthenticated headers). */
  private readonly unknownKeyPeers = new Map<string, { keyId: string; seen: number }>();
  private keyMismatch = false;
  private lastResyncAll = Number.NEGATIVE_INFINITY;
  private resyncTimer: NodeJS.Timeout | undefined;
  private presenceLossTimer: NodeJS.Timeout | undefined;
  /**
   * Channel → since when a message we published there has not come back to us (the watchdog,
   * §16.2 E1). The control channel and open documents' channels only.
   */
  private readonly echoWaits = new Map<string, number>();
  /** Since when every publish fails although the bus says it is up (a blackholed connection). */
  private failingSince: number | undefined;
  private unknownKeyWindow = { start: Number.NEGATIVE_INFINITY, added: 0 };
  /** A subscription is missing (bus lost, or a subscribe failed): re-subscribe when possible. */
  private degraded = false;
  private lostAt: number | undefined;
  private losses = 0;
  private resubscribing: Promise<void> | undefined;
  private resubscribeAgain = false;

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
    opts.bus.onLost(() => this.guard(() => this.onBusLost()));
    opts.bus.onReady(() => this.guard(() => this.onBusReady()));
  }

  private get heartbeatMs(): number {
    return this.opts.heartbeatMs ?? 5_000;
  }

  /** Subscribes to the control channel; never throws (a down bus is caught up with later). */
  async start(): Promise<void> {
    this.expiryTimer = setInterval(() => this.guard(() => this.remote.expire()), 1_000);
    this.expiryTimer.unref();
    this.heartbeatTimer = setInterval(() => this.guard(() => this.tick()), this.heartbeatMs);
    this.heartbeatTimer.unref();
    this.antiEntropyTimer = setInterval(
      () => this.guard(() => this.antiEntropy()),
      this.opts.antiEntropyMs ?? 60_000,
    );
    this.antiEntropyTimer.unref();
    try {
      await this.withTimeout(this.subscribeControl(), SUBSCRIBE_TIMEOUT_MS);
      this.heartbeat();
    } catch (e) {
      this.metrics.subscribeFailures++;
      this.degraded = true; // the heartbeat tick re-subscribes once the bus is up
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
    clearInterval(this.heartbeatTimer);
    clearInterval(this.antiEntropyTimer);
    clearTimeout(this.resyncTimer);
    clearTimeout(this.presenceLossTimer);
    for (const room of [...this.rooms.values()]) this.closeRoom(room);
    await this.publish(CONTROL_CHANNEL, MessageType.INSTANCE_LEAVING, '', Buffer.alloc(0));
    await this.opts.bus.close();
  }

  /** Remote-content figures (deferral queue, quarantine) and key status for /metrics. */
  snapshot(): Record<string, unknown> {
    const { validateMsTotal, ...rest } = this.metrics;
    return {
      ...rest,
      keys: this.keyStatus(),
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
      peers: this.livePeers(),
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
      version: 0,
      replyWindow: { start: Number.NEGATIVE_INFINITY, count: 0, bytes: 0, bySender: new Map() },
      diffCache: new Map(),
      syncWaiters: [],
      remoteClients: new Map(),
      publishedClients: new Set(),
      presumedGone: new Map(),
      recentRemovals: new Map(),
      dirty: false,
      catchUp: undefined,
      awarenessAnsweredAt: Number.NEGATIVE_INFINITY,
      awarenessAnswerTimer: undefined,
      remoteChanges: 0,
    };
    this.rooms.set(documentName, room);
    // Hocuspocus destroys every document it lets go of: on unload (before afterUnloadDocument)
    // and when a load fails (with no unload hook at all). That is the one place a room closes.
    document.once('destroy', () => this.closeRoom(room));
    // Any change (deletions too, which leave the state vector as it is) makes cached diffs stale.
    document.on('update', (_u: Uint8Array, origin: unknown) => {
      room.diffCache.clear();
      room.version++;
      if (origin === FANOUT_REMOTE) room.remoteChanges++;
    });
    try {
      await this.withTimeout(this.reconcile(room.channel), SUBSCRIBE_TIMEOUT_MS);
      room.subscribed = this.subscribedChannels.has(room.channel);
    } catch (e) {
      // Degraded, not refused: the document is served from the database and catches up once
      // the bus is back. Live edits from other instances are delayed meanwhile.
      this.metrics.subscribeFailures++;
      this.degraded = true;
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
    // Who is already here (M3): without asking, their presence shows only at their browsers'
    // next renewal (up to 15 s). Answered by each peer at most once a second.
    void this.publish(room.channel, MessageType.AWARENESS_QUERY, room.name, Buffer.alloc(0));
    // Peers may hold changes not stored yet: ask, and wait (bounded) for the first answer, so a
    // client's first sync already includes them (§6.5; connections attach after this hook).
    const answered = new Promise<boolean>((resolve) => {
      room.syncWaiters.push(() => resolve(true));
      setTimeout(() => resolve(false), this.opts.initialSyncMs).unref();
    });
    this.requestSync(room, true);
    if (!(await answered)) {
      this.metrics.initialSyncTimeouts++;
      room.catchUp ??= { since: this.mono(), tries: 0 }; // keep asking a few times (E3)
    }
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
        const owned = this.opts.ownsClient(room.name, id);
        if (data.awareness.getStates().has(id)) {
          if (owned) room.publishedClients.add(id);
          return owned;
        }
        // A local client's presence going away (its connection closed): publish the removal.
        // Decided by the state being gone, not by ownership: Hocuspocus removes a closing
        // connection's states before Presence forgets that it owned them (M3; before, the id
        // stayed "published here" and every later state for it from a peer was dropped).
        if (room.publishedClients.has(id) || owned) {
          room.publishedClients.delete(id);
          room.recentRemovals.set(id, this.mono());
          // Its connection closed here; the browser may go on through another instance with the
          // same client id, and its next clock is the one this removal just took. Its state
          // from there must show at once, not at its next renewal.
          // (The removal took the browser's last clock + 1: its own next state may reuse it.)
          // (y-protocols keeps a removed id's meta.)
          const clock = data.awareness.meta.get(id)!.clock;
          this.presume(room, [[id, undefined, Math.max(0, clock - 1)]]);
          for (const old of room.recentRemovals.keys()) {
            if (room.recentRemovals.size <= MAX_REMOTE_CLIENTS_PER_ROOM) break;
            room.recentRemovals.delete(old); // bounded (oldest first)
          }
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
      if (!opened.ok) {
        if (opened.reason === 'unknown-key' && channel === CONTROL_CHANNEL) {
          this.noteUnknownKey(message);
        }
        return this.reject(opened.reason, undefined, channel);
      }
      const e = opened.envelope;
      const verdict = this.replay.accept(e.senderId, e.seq, e.sentAt, this.wall());
      if (verdict === 'own') return this.noteEcho(channel);
      if (verdict !== 'ok') return this.reject(verdict, e.senderId, channel);
      if (this.remote.isQuarantined(e.senderId.toString('hex'))) {
        return this.reject('quarantined', e.senderId, channel);
      }
      const decoded = decodePayload(e, this.opts.limits);
      if (!decoded.ok) return this.reject('malformed', e.senderId, channel);
      const payload = decoded.payload;

      // The envelope admits control types only on the control channel, and only them there.
      if (payload.type === MessageType.HEARTBEAT) return this.onHeartbeat(e.senderId, payload);
      if (payload.type === MessageType.INSTANCE_LEAVING) return this.onLeaving(e.senderId);
      const room = this.rooms.get(e.room);
      if (!room) return; // not open here: never load a document for a message
      if (room.state === 'loading') return this.bufferWhileLoading(room, e.senderId, payload);
      this.dispatch(room, e.senderId, payload);
    });
  }

  private onLeaving(sender: Buffer): void {
    const hex = sender.toString('hex');
    this.peers.delete(hex);
    for (const room of this.rooms.values()) this.removeRemoteClients(room, hex);
    this.updateKeyState();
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
    const key = replyKey(requester, stateVector, room.version);
    const now = this.mono();
    if (now - (room.repliedAt.get(key) ?? Number.NEGATIVE_INFINITY) < SYNC_REPLY_INTERVAL_MS) {
      return;
    }
    if (!this.takeReplySlot(room, requester.toString('hex'))) return;
    remember(room.repliedAt, key, now); // after the budget: the table grows ≤ 8 a second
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
    const changes = room.remoteChanges;
    this.receiveContent(room, sender, reply.diff, true);
    if (room.remoteChanges > changes) this.metrics.syncRepairs++;
    for (const resolve of room.syncWaiters.splice(0)) resolve();
    room.catchUp = undefined;
    // Second half of the delta: what the responder lacks, addressed to it alone, no further reply.
    if (reply.stateVector.length === 0) return;
    const key = replyKey(sender, reply.stateVector, room.version);
    const now = this.mono();
    if (now - (room.deltaSentAt.get(key) ?? Number.NEGATIVE_INFINITY) < SYNC_REPLY_INTERVAL_MS) {
      return;
    }
    if (!this.takeReplySlot(room, sender.toString('hex'))) return;
    const diff = this.diffFor(room, reply.stateVector);
    if (lacksNothing(diff, reply.diff) || diff.byteLength > this.opts.limits.maxDocumentBytes) {
      return;
    }
    if (!this.takeReplyBytes(room, diff.byteLength)) return;
    remember(room.deltaSentAt, key, now);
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
  private takeReplySlot(room: Room, peer: string): boolean {
    const now = this.mono();
    const w = room.replyWindow;
    if (now - w.start >= 1_000) {
      w.start = now;
      w.count = 0;
      w.bytes = 0;
      w.bySender.clear();
    }
    const fromPeer = w.bySender.get(peer) ?? 0;
    // A fair share each (§16.2 E3): one sender can't take the whole document's budget.
    if (
      w.count >= SYNC_REPLIES_PER_ROOM_PER_SECOND ||
      fromPeer >= SYNC_REPLIES_PER_SENDER_PER_SECOND
    ) {
      this.metrics.syncRepliesThrottled++;
      return false;
    }
    w.count++;
    w.bySender.set(peer, fromPeer + 1); // ≤ 8 entries: cleared every second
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
    let reshare = false;
    for (const s of room.remoteClients.values()) if (s === hex) fromSender++;
    for (const entry of entries) {
      const owner = room.remoteClients.get(entry.clientId);
      const ownedHere =
        entry.clientId === own ||
        room.publishedClients.has(entry.clientId) ||
        this.opts.ownsClient(room.name, entry.clientId);
      if (ownedHere || (owner !== undefined && owner !== hex)) {
        // A peer removing a state for an id a connection here owns: the browser moved here and
        // its old connection there just closed. That peer dropped our state for it meanwhile
        // (it owned the id), so it gets ours again (throttled) instead of after the next renewal.
        if (entry.state === null && entry.clientId !== own && ownedHere) reshare = true;
        this.metrics.awarenessDropped++;
        continue;
      }
      const seen = room.document.awareness.meta.get(entry.clientId)?.clock;
      const presumed = room.presumedGone.get(entry.clientId);
      if (entry.state === null) {
        room.presumedGone.delete(entry.clientId); // gone, by someone's word: no more leeway
        if (owner === hex && !this.jumps(seen, entry.clock)) {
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
        presumed
          ? entry.clock < presumed.floor || this.jumps(presumed.floor, entry.clock)
          : this.jumps(seen, entry.clock)
      ) {
        this.metrics.awarenessDropped++; // older than its owner's last word, or a jump (M3)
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
    if (reshare) this.answerAwarenessQuery(room);
    if (kept.length === 0) return;
    const awareness = room.document.awareness;
    for (const entry of kept) {
      // Removed here on a presumption (bus lost, peer silent, connection closed): the clock of
      // that removal doesn't count, or the owner's state (at or above the floor, checked above)
      // would wait for its next renewal (up to 15 s). The meta is rebased just below the entry,
      // never deleted: Hocuspocus may still have to encode that id (review M3-F1).
      // (A removal already ended its id's presumption, above.)
      if (room.presumedGone.delete(entry.clientId)) {
        if (!awareness.getStates().has(entry.clientId)) {
          awareness.meta.set(entry.clientId, { clock: entry.clock - 1, lastUpdated: Date.now() });
        }
      }
    }
    applyAwarenessUpdate(awareness, encodeAwareness(kept), FANOUT_REMOTE);
    this.metrics.awarenessApplied += kept.length;
    // A state Yjs ignored (an older clock than one seen here: delayed or replayed) gives no
    // ownership. Otherwise the id would stay claimed with nothing shown, hiding that user if
    // their browser later appears through another instance.
    for (const entry of kept) {
      if (entry.state !== null && !awareness.getStates().has(entry.clientId)) {
        room.remoteClients.delete(entry.clientId);
        this.metrics.awarenessStale++;
      }
    }
  }

  /**
   * Publishes the presence this instance owns in the document, and the removals of the last
   * {@link REMOVAL_RETRY_MS} (a peer that missed one would otherwise show a departed or revoked
   * user until the awareness timeout). At most once a second.
   */
  /** Whether a remote clock moves implausibly far past the one seen here (M3-F2). */
  private jumps(seen: number | undefined, clock: number): boolean {
    return seen !== undefined && clock > seen + MAX_CLOCK_JUMP;
  }

  private answerAwarenessQuery(room: Room): void {
    const states = room.document.awareness.getStates();
    const now = this.mono();
    for (const [id, at] of room.recentRemovals) {
      if (now - at > REMOVAL_RETRY_MS || states.has(id)) room.recentRemovals.delete(id);
    }
    const ids = this.opts.ownedClients(room.name).filter((id) => states.has(id));
    // (A removed id keeps its meta, with the clock of its removal: y-protocols never deletes it.)
    const removed = [...room.recentRemovals.keys()].filter((id) =>
      room.document.awareness.meta.has(id),
    );
    if (ids.length + removed.length === 0) return;
    if (now - room.awarenessAnsweredAt < AWARENESS_ANSWER_INTERVAL_MS) {
      // Another instance asked within the second (it just opened the document, say): it gets
      // the answer when the interval ends, or it would wait for the next renewal (15 s).
      room.awarenessAnswerTimer ??= setTimeout(
        () =>
          this.guard(() => {
            room.awarenessAnswerTimer = undefined; // (closeRoom clears a pending timer)
            this.answerAwarenessQuery(room);
          }),
        room.awarenessAnsweredAt + AWARENESS_ANSWER_INTERVAL_MS - now,
      ).unref();
      return;
    }
    room.awarenessAnsweredAt = now;
    clearTimeout(room.awarenessAnswerTimer); // this answer covers a postponed one (M3-F6)
    room.awarenessAnswerTimer = undefined;
    for (const id of ids) room.publishedClients.add(id);
    this.publishAwareness(
      room,
      encodeAwarenessUpdate(room.document.awareness, [...ids, ...removed]),
    );
  }

  /**
   * Removes the presence a sender (or, with no sender, every peer) holds in the document.
   * `presumed`: the owner didn't say so (bus lost, peer silent), so its state shows again as soon
   * as it sends one; otherwise (it left) a delayed older state can't bring it back.
   */
  private removeRemoteClients(room: Room, senderHex: string | undefined, presumed = false): void {
    const ids = [...room.remoteClients]
      .filter(([, s]) => senderHex === undefined || s === senderHex)
      .map(([id]) => id);
    if (ids.length === 0) return;
    const meta = room.document.awareness.meta;
    if (presumed) {
      // The floor is the last clock seen from the owner: it may send that state again.
      this.presume(
        room,
        // (An id has a remote owner only while its state is here: a state always has its meta.)
        ids.map((id) => [id, room.remoteClients.get(id), meta.get(id)!.clock]),
      );
    }
    for (const id of ids) room.remoteClients.delete(id);
    this.metrics.presenceRemoved += ids.length;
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

  /** Remembers ids removed without their owner's word; bounded, the oldest go first. */
  private presume(room: Room, ids: [number, string | undefined, number][]): void {
    for (const [id, owner, floor] of ids) {
      room.presumedGone.delete(id); // re-inserted last: the newest stay
      room.presumedGone.set(id, { owner, floor });
    }
    for (const id of room.presumedGone.keys()) {
      if (room.presumedGone.size <= MAX_REMOTE_CLIENTS_PER_ROOM) break;
      room.presumedGone.delete(id);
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
  private requestSync(room: Room, force: boolean): boolean {
    const now = this.mono();
    if (!force && now - room.lastSyncRequest < SYNC_REQUEST_INTERVAL_MS) return false;
    room.lastSyncRequest = now;
    this.metrics.syncRequestsSent++;
    const payload = encodeSyncRequest(Y.encodeStateVector(room.document));
    void this.publish(room.channel, MessageType.SYNC_REQUEST, room.name, payload);
    return true;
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

  /**
   * Seals and publishes one message. Never rejects: a failure is counted, and the document is
   * marked for catch-up once the bus works (the heartbeat tick).
   */
  private async publish(
    channel: string,
    type: MessageType,
    room: string,
    payload: Uint8Array,
  ): Promise<boolean> {
    // Redis sends our own messages back to us: the watchdog waits for that (§16.2 E1). Armed
    // before publishing (the echo may arrive before the publish resolves). Waits armed while
    // degraded are cleared when the resubscribe completes (the watchdog doesn't run before). A
    // failed publish leaves it armed: another publish on the channel follows within a tick (the
    // heartbeat; the document's catch-up), and its echo clears it.
    this.armEcho(channel, room);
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
      this.failingSince = undefined;
      return true;
    } catch (e) {
      this.metrics.publishFailures++;
      if (this.opts.bus.up) this.failingSince ??= this.mono();
      const open = this.rooms.get(room);
      if (open) open.dirty = true;
      this.logOnce('publish-failed', () =>
        this.opts.logger.warn({ err: (e as Error).message }, 'fan-out: publish failed'),
      );
      return false;
    }
  }

  // ---- recovery, heartbeats, keys (M2d; §3.5, §6.5) -------------------------------------------

  private async subscribeControl(): Promise<void> {
    if (this.subscribedChannels.has(CONTROL_CHANNEL)) return;
    const losses = this.losses;
    await this.opts.bus.subscribe(CONTROL_CHANNEL);
    // Acknowledged by a connection that has dropped since: that subscription is gone.
    if (this.losses === losses) this.subscribedChannels.add(CONTROL_CHANNEL);
  }

  /** The subscriber connection dropped: every subscription went with it. */
  private onBusLost(): void {
    if (this.stopped) return;
    this.losses++;
    this.metrics.busLost++;
    this.lostAt ??= this.mono();
    this.degraded = true;
    this.subscribedChannels.clear();
    for (const room of this.rooms.values()) room.subscribed = false;
    // Peers' presence can no longer change here (removals included): a frozen cursor would claim
    // someone is still there. Unless the bus is back within a heartbeat period (a blip: no
    // flicker, review M3-F4), it goes; it comes back with the presence query after the
    // resubscribe (M3).
    this.presenceLossTimer ??= setTimeout(
      () =>
        this.guard(() => {
          this.presenceLossTimer = undefined;
          for (const room of this.rooms.values()) this.removeRemoteClients(room, undefined, true);
        }),
      this.heartbeatMs,
    ).unref();
    this.opts.logger.warn('fan-out: bus lost; live edits from other instances wait for it');
  }

  private onBusReady(): void {
    if (this.stopped || !this.degraded) return; // the first connect: nothing to restore
    void this.resubscribe();
  }

  /**
   * Subscribes the control channel and every open document again (a barrier: all acknowledged),
   * retrying with backoff (100 ms × 2ⁿ, at most 5 s) until the bus is lost again; then every
   * document catches up both ways and re-shares presence (§6.5).
   */
  private resubscribe(): Promise<void> {
    if (this.resubscribing) {
      this.resubscribeAgain = true;
      return this.resubscribing;
    }
    const run = (async () => {
      const losses = this.losses;
      for (let attempt = 0; !this.stopped && this.losses === losses; attempt++) {
        try {
          await this.withTimeout(
            Promise.all([
              this.subscribeControl(),
              ...[...this.rooms.values()].map((r) => this.reconcile(r.channel)),
            ]),
            SUBSCRIBE_TIMEOUT_MS,
          );
        } catch {
          this.metrics.resubscribeFailures++;
          await sleep(Math.min(100 * 2 ** attempt, RESUBSCRIBE_MAX_BACKOFF_MS));
          continue;
        }
        if (this.stopped || this.losses !== losses) return;
        for (const room of this.rooms.values()) {
          room.subscribed = this.subscribedChannels.has(room.channel);
        }
        this.echoWaits.clear();
        clearTimeout(this.presenceLossTimer); // back within the grace: presence stays
        this.presenceLossTimer = undefined;
        // From what is subscribed, not assumed: a document that began loading meanwhile and
        // failed its own subscribe keeps the instance degraded, so the tick retries (§16.2 E2).
        this.degraded = !this.fullySubscribed();
        this.metrics.resubscribes++;
        if (this.lostAt !== undefined) this.metrics.lastRecoveryMs = this.mono() - this.lostAt;
        this.lostAt = undefined;
        this.opts.logger.info({ rooms: this.rooms.size }, 'fan-out: bus back; catching up');
        this.heartbeat();
        this.resyncAll(true);
        return;
      }
    })();
    this.resubscribing = run.finally(() => {
      this.resubscribing = undefined;
      if (this.resubscribeAgain) {
        this.resubscribeAgain = false;
        if (this.degraded && !this.stopped) void this.resubscribe();
      }
    });
    return this.resubscribing;
  }

  /**
   * Every open document asks its peers for what it lacks (they answer what we lack too), and
   * presence is shared again. Unforced, at most every {@link RESYNC_ALL_INTERVAL_MS}.
   */
  private resyncAll(force: boolean): void {
    const now = this.mono();
    if (!force && now - this.lastResyncAll < RESYNC_ALL_INTERVAL_MS) {
      // Postponed, not dropped (§16.2 E4): documents that diverged still catch up.
      this.resyncTimer ??= setTimeout(
        () => {
          this.resyncTimer = undefined; // (stop() clears the timer)
          this.resyncAll(false);
        },
        this.lastResyncAll + RESYNC_ALL_INTERVAL_MS - now,
      ).unref();
      return;
    }
    clearTimeout(this.resyncTimer);
    this.resyncTimer = undefined;
    this.lastResyncAll = now;
    for (const room of this.rooms.values()) {
      if (room.state !== 'open') continue;
      room.dirty = false;
      room.catchUp = { since: now, tries: 0 };
      this.requestSync(room, true);
      void this.publish(room.channel, MessageType.AWARENESS_QUERY, room.name, Buffer.alloc(0));
      room.awarenessAnsweredAt = Number.NEGATIVE_INFINITY;
      this.answerAwarenessQuery(room);
    }
  }

  /** Every heartbeat period: heartbeat, forget silent peers, retry what failed. */
  private tick(): void {
    // (Never after stop(): it clears the timer.)
    this.heartbeat();
    this.updateKeyState();
    if (!this.opts.bus.up) return;
    if (this.degraded) {
      void this.resubscribe();
      return;
    }
    if (this.watchdog()) return;
    const now = this.mono();
    for (const room of this.rooms.values()) {
      if (room.state !== 'open') continue;
      if (room.dirty) {
        room.dirty = false;
        room.catchUp = { since: now, tries: 0 };
        this.requestSync(room, true);
        room.awarenessAnsweredAt = Number.NEGATIVE_INFINITY;
        this.answerAwarenessQuery(room);
      } else if (room.catchUp && now - room.catchUp.since >= SYNC_REQUEST_INTERVAL_MS) {
        // Unanswered (throttled, or the answer was lost): ask again, a few times (§16.2 E3).
        if (room.catchUp.tries >= SYNC_RETRIES) {
          room.catchUp = undefined;
          continue;
        }
        room.catchUp = { since: now, tries: room.catchUp.tries + 1 };
        this.metrics.syncRetries++;
        this.requestSync(room, true);
      }
    }
  }

  /**
   * Redis sends every message back to its publisher's own subscription. When ours stop coming
   * back (a subscription dropped without the connection closing, a half-open socket after a long
   * blackhole), or every publish fails for as long while the connections look up (a blackhole:
   * commands time out, nothing closes), the bus is treated as lost: the subscriber reconnects and everything is
   * re-subscribed and caught up (§16.2 E1). Control: within 3 heartbeat periods; a document:
   * within 3 periods of a publish there (at worst one anti-entropy round later).
   */
  private watchdog(): boolean {
    const now = this.mono();
    const limit = WATCHDOG_PERIODS * this.heartbeatMs;
    const late = (since: number | undefined) => since !== undefined && now - since > limit;
    if (late(this.echoWaits.get(CONTROL_CHANNEL)) || late(this.failingSince)) {
      this.metrics.watchdogResets++;
      this.opts.logger.warn(
        late(this.failingSince)
          ? 'fan-out: every publish fails although the bus looks up; reconnecting it'
          : 'fan-out: own messages no longer come back; reconnecting the bus',
      );
      this.echoWaits.clear();
      this.failingSince = undefined;
      this.onBusLost();
      this.opts.bus.reconnect();
      return true;
    }
    for (const room of this.rooms.values()) {
      if (room.state !== 'open' || !late(this.echoWaits.get(room.channel))) continue;
      this.metrics.watchdogResets++;
      this.logOnce(`watchdog:${room.name}`, () =>
        this.opts.logger.warn(
          { room: room.name },
          'fan-out: document channel silent; re-subscribing',
        ),
      );
      this.echoWaits.delete(room.channel);
      room.subscribed = false;
      this.subscribedChannels.delete(room.channel);
      this.removeRemoteClients(room, undefined, true); // as on a bus loss, for this document
      this.degraded = true;
    }
    if (this.degraded) void this.resubscribe();
    return this.degraded;
  }

  /** Starts waiting for an echo on the channel, unless already waiting. */
  private armEcho(channel: string, room: string): void {
    if (channel !== CONTROL_CHANNEL && !this.rooms.get(room)?.subscribed) return;
    if (!this.echoWaits.has(channel)) this.echoWaits.set(channel, this.mono());
  }

  /** One of our own messages came back: that subscription works. */
  private noteEcho(channel: string): void {
    this.echoWaits.delete(channel);
  }

  /** Every document's channel is subscribed (the control channel: in the barrier just passed). */
  private fullySubscribed(): boolean {
    for (const room of this.rooms.values()) {
      if (!this.subscribedChannels.has(room.channel)) return false;
    }
    return true;
  }

  private heartbeat(): void {
    this.metrics.heartbeatsSent++;
    const ids = this.opts.keyring.ids.map((id) => Buffer.from(id, 'hex'));
    void this.publish(CONTROL_CHANNEL, MessageType.HEARTBEAT, '', encodeHeartbeat(ids));
  }

  /** Anti-entropy (§6.5): every open document asks for what it may have missed. */
  private antiEntropy(): void {
    if (this.stopped || this.degraded || !this.opts.bus.up) return;
    for (const room of this.rooms.values()) {
      if (room.state !== 'open') continue; // (subscribed: not degraded, so every room is)
      if (this.requestSync(room, false)) this.metrics.antiEntropyRounds++;
    }
  }

  private onHeartbeat(sender: Buffer, payload: { acceptedKeyIds: Buffer[] }): void {
    const hex = sender.toString('hex');
    this.metrics.heartbeatsReceived++;
    const acceptsOurKey = payload.acceptedKeyIds.some((id) =>
      id.equals(this.opts.keyring.active.id),
    );
    const known = this.peers.delete(hex); // re-inserted last: ordered by when we heard it
    this.peers.set(hex, { seen: this.mono(), acceptsOurKey });
    if (!known) {
      // A peer we had given up on (stalled, not restarted: a restart has a new id) is back: ask
      // where its users were removed here, rather than wait for their renewals (review M3-F5).
      // (A document still loading has no presumptions yet.)
      for (const room of this.rooms.values()) {
        if (![...room.presumedGone.values()].some((p) => p.owner === hex)) continue;
        void this.publish(room.channel, MessageType.AWARENESS_QUERY, room.name, Buffer.alloc(0));
      }
    }
    if (!acceptsOurKey) {
      this.logOnce(`peer-rejects-key:${hex}`, () =>
        this.opts.logger.error(
          {
            sender: hex,
            ourKey: this.opts.keyring.active.idHex,
            theyAccept: payload.acceptedKeyIds.map((id) => id.toString('hex')),
            alert: 'fanout_key_mismatch',
          },
          'fan-out key mismatch: a peer does not accept the key this instance signs with',
        ),
      );
    }
    this.updateKeyState();
  }

  /**
   * A control message signed with a key not accepted here: a peer with other keys (§3.5). Its
   * sender and key ids come from the unauthenticated header: they are only logged and shown.
   */
  private noteUnknownKey(message: Buffer): void {
    // (`unknown-key` comes after the size checks: the header is all there.)
    const sender = message.subarray(16, 32).toString('hex');
    const keyId = message.subarray(8, 16).toString('hex');
    // A live peer proves its id with every authenticated heartbeat: a header claiming it is
    // someone else's (§16.2 E5). (A restarted instance has a new id.)
    if (this.isLivePeer(sender)) return;
    if (!this.unknownKeyPeers.has(sender)) {
      const now = this.mono();
      const w = this.unknownKeyWindow;
      if (now - w.start >= LOG_INTERVAL_MS) {
        w.start = now;
        w.added = 0;
      }
      // Bounded in number and in rate: the existing entries already make the state `key-mismatch`.
      if (this.unknownKeyPeers.size >= MAX_UNKNOWN_KEY_PEERS) return;
      if (w.added >= MAX_NEW_UNKNOWN_KEY_PEERS_PER_MINUTE) return;
      w.added++;
    }
    this.unknownKeyPeers.set(sender, { keyId, seen: this.mono() });
    this.logOnce(`key-mismatch:${sender}`, () =>
      this.opts.logger.error(
        {
          sender,
          keyId,
          accepting: this.opts.keyring.ids,
          alert: 'fanout_key_mismatch',
        },
        `fan-out key mismatch: instance ${sender} signs with key ${keyId}, not accepted here`,
      ),
    );
    this.updateKeyState();
  }

  /** Forgets silent peers and works out whether keys mismatch; resyncs when they match again. */
  private updateKeyState(): void {
    this.forgetSilentPeers();
    const mismatch =
      this.unknownKeyPeers.size > 0 || [...this.peers.values()].some((p) => !p.acceptsOurKey);
    if (mismatch && !this.keyMismatch) this.metrics.keyMismatchEvents++;
    if (!mismatch && this.keyMismatch) {
      this.opts.logger.info('fan-out: keys match again; catching up every document');
      this.resyncAll(false);
    }
    this.keyMismatch = mismatch;
    this.metrics.keyMismatch = mismatch ? 1 : 0;
  }

  /** Peers not heard from for three heartbeat periods are gone. */
  private forgetSilentPeers(): void {
    const now = this.mono();
    const ttl = 3 * this.heartbeatMs;
    for (const [hex, p] of this.peers) {
      if (now - p.seen <= ttl) continue;
      this.peers.delete(hex);
      // Crashed, or cut off from Redis: its users' presence goes now rather than at the 30 s
      // awareness timeout, and shows again with its next state if it was only cut off (M3).
      for (const room of this.rooms.values()) this.removeRemoteClients(room, hex, true);
    }
    for (const [hex, p] of this.unknownKeyPeers) {
      if (now - p.seen > ttl) this.unknownKeyPeers.delete(hex);
    }
  }

  private isLivePeer(hex: string): boolean {
    const p = this.peers.get(hex);
    return p !== undefined && this.mono() - p.seen <= 3 * this.heartbeatMs;
  }

  /** Live peers, counted without changing anything (`/health` must not have effects, E5). */
  private livePeers(): number {
    let n = 0;
    for (const hex of this.peers.keys()) if (this.isLivePeer(hex)) n++;
    return n;
  }

  /** For `/health`: degraded states are reported, never a failure (D6). */
  health(): FanoutHealth {
    // (The key state is the tick's, at most one heartbeat period old: reading changes nothing.)
    const state = this.stopped
      ? 'stopped'
      : this.degraded || !this.opts.bus.up
        ? 'bus-down'
        : this.keyMismatch
          ? 'key-mismatch'
          : 'ok';
    return { state, peers: this.livePeers() };
  }

  /**
   * Which keys are in play, for `/metrics` (not `/health`, which load balancers and anyone who
   * reaches the port can read: the state alone is reported there, §16.2).
   */
  keyStatus(): FanoutKeyStatus {
    return {
      activeKeyId: this.opts.keyring.active.idHex,
      acceptedKeyIds: this.opts.keyring.ids,
      unknownKeyPeers: [...this.unknownKeyPeers]
        .slice(0, 10)
        .map(([sender, p]) => ({ sender, keyId: p.keyId })),
      peersRejectingOurKey: [...this.peers]
        .filter(([, p]) => !p.acceptsOurKey)
        .slice(0, 10)
        .map(([hex]) => hex),
    };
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
    clearTimeout(room.awarenessAnswerTimer);
    room.awarenessAnswerTimer = undefined;
    for (const resolve of room.syncWaiters.splice(0)) resolve();
    this.remote.forget(room.name);
    this.echoWaits.delete(room.channel);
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
        const losses = this.losses;
        await this.opts.bus.subscribe(channel);
        // Acknowledged by a connection that has dropped since: that subscription is gone.
        if (this.losses === losses) this.subscribedChannels.add(channel);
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
    if (this.logged.size >= 10_000) {
      // Forget what may be logged again anyway; if still full, don't track (or log) a new key.
      for (const [k, at] of this.logged) if (now - at >= LOG_INTERVAL_MS) this.logged.delete(k);
      if (this.logged.size >= 10_000) return;
    }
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

/**
 * Whether the second half of a delta would tell the responder nothing (§16.2 E6): `ours` (our
 * diff from its state vector) has no struct, and every deletion in it is already in `theirs`
 * (the responder's reply, which carries its whole delete set).
 */
function lacksNothing(ours: Uint8Array, theirs: Uint8Array): boolean {
  const mine = Y.decodeUpdate(ours);
  if (mine.structs.length > 0) return false;
  if (mine.ds.clients.size === 0) return true;
  const known = Y.decodeUpdate(theirs).ds;
  return Y.equalDeleteSets(Y.mergeDeleteSets([known, mine.ds]), known);
}

/** Sets a throttle timestamp, dropping entries older than a second once the map grows. */
function remember(map: Map<string, number>, key: string, now: number): void {
  if (map.size >= 64) {
    for (const [k, at] of map) if (now - at >= SYNC_REPLY_INTERVAL_MS) map.delete(k);
  }
  map.set(key, now);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref());
}

/** The throttle key of a catch-up answer: who asks, from which state, of which version of ours. */
function replyKey(peer: Buffer, stateVector: Uint8Array, version: number): string {
  const sv = createHash('sha256').update(stateVector).digest('base64url').slice(0, 22);
  return `${peer.toString('hex')}:${version}:${sv}`;
}
