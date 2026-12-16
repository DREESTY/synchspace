import type {
  Connection,
  Extension,
  beforeHandleMessagePayload,
  connectedPayload,
  onAuthenticatePayload,
  onDisconnectPayload,
  onTokenSyncPayload,
} from '@hocuspocus/server';
import type { Logger } from 'pino';
import * as Y from 'yjs';
import {
  type Access,
  type AuthorizeResult,
  type Authorizer,
  BackendUnavailableError,
  type Purpose,
} from '../auth/authorizer.js';
import type { JwksCache } from '../auth/jwks.js';
import { TokenError, verifyAccessToken, type AccessClaims } from '../auth/jwt.js';
import { documentContentModel, type ContentModel } from '@syncspace/shared/editor';
import { type Rejection, validateUpdate } from '../content/validate-update.js';
import type { Metrics } from '../metrics.js';
import { parseRoomName } from '../rooms.js';
import { CLOSE_CODES, type CloseReason, refusal } from './close-reasons.js';
import { type GapReason, HEARTBEAT_MAX_FUTURE_MS } from './revocation-auth.js';

/** How far send times may move ahead of receive times between two messages of one instance. */
const CLOCK_TOLERANCE_MS = HEARTBEAT_MAX_FUTURE_MS;
const CLOCK_DISTRUST_MS = 60_000;
import { affects, type RevocationEvent } from './revocation-events.js';
import { documentUpdateOf, isDocumentWrite } from './wire.js';

export interface AccessControlOptions {
  authorizer: Authorizer;
  keys: JwksCache;
  issuer: string;
  audience: string;
  logger: Logger;
  metrics: Metrics;
  maxUpdateBytes: number;
  /** Re-check every open connection this often (the backstop for lost events); 0 disables. */
  recheckIntervalMs: number;
  /** Ask the client for a fresh token this long before the current one expires. */
  tokenRefreshLeadMs?: number;
  /**
   * A document write is applied only if the user's access is known good as of at most this long
   * ago; otherwise it waits for a backend check (fail-closed). Must exceed the heartbeat interval.
   */
  writeLeaseMs?: number;
  /** While the revocation channel is not trusted, re-check every connection this often (0: off). */
  degradedRecheckIntervalMs?: number;
  /** The content rules updates are checked against (default: the shared document schema's). */
  contentModel?: ContentModel;
  /**
   * Last word on a write that passed every check, just before it is applied (persistence's
   * document size limit); throws a refusal to stop it.
   */
  beforeApply?: (documentName: string, message: Uint8Array) => void;
  /** Clocks (tests use fakes): see {@link Clock}. */
  clock?: Clock;
}

/**
 * Elapsed time (the write lease, heartbeat coverage, re-check timing) is measured on the monotonic
 * clock, which no wall-clock adjustment can move: a clock set back can't stretch a lease, a clock
 * set forward can't age it artificially (Phase 5 M2r). The wall clock is read only to compare a
 * heartbeat's `sentAt` (the backend's wall clock) with ours, and for token expiry (`exp`).
 */
export interface Clock {
  monotonic(): number;
  wall(): number;
}

export const systemClock: Clock = {
  monotonic: () => performance.now(),
  wall: () => Date.now(),
};

/** A verified, in-order message from the backend (revocation-auth.ts checked it). */
export interface RevocationMessage {
  /** null: authentic but not an event this server knows; every room is re-checked. */
  event: RevocationEvent | null;
  /** The backend's wall-clock send time (ms). */
  sentAt: number;
  /** Messages may have been missed before this one. */
  gap: GapReason | null;
  /** For a heartbeat: fresh enough (by both clocks) to count as evidence. */
  fresh: boolean;
  /** The backend instance that signed it. */
  instance: string;
}

type Heartbeat = Extract<RevocationEvent, { scope: 'HEARTBEAT' }>;

/** One user's authorized connection to one document room, from authentication to disconnect. */
export class RoomSession {
  /** Monotonic time the session was created (set by AccessControl). */
  createdAt = 0;
  connection: Connection | undefined;
  access: Access = 'VIEW';
  readOnly = true;
  /** Set once onAuthenticate let the connection in. */
  accepted = false;
  /** Set once, never cleared: the connection is refused or closed, and no message passes. */
  closed: CloseReason | undefined;
  /** The backend check in flight; every message of this connection waits for it. */
  pending: Promise<void> | undefined;
  /** An event arrived during the check in flight: its answer may predate the change. */
  stale = false;
  /** A fail-closed check joined the one in flight. */
  strict = false;
  /** When (monotonic) the last successful backend check *started*: its answer is good as of then. */
  verifiedAt = Number.NEGATIVE_INFINITY;
  timers: NodeJS.Timeout[] = [];

  constructor(
    readonly userId: string,
    public sessionId: string,
    readonly workspaceId: string,
    readonly documentId: string,
    readonly documentName: string,
    public token: string,
    public expiresAt: number,
  ) {}
}

type Mode = 'fail-closed' | 'fail-open';

export function sessionOf(context: unknown): RoomSession | undefined {
  const s = (context as { session?: unknown } | null | undefined)?.session;
  return s instanceof RoomSession ? s : undefined;
}

/**
 * Who may be in a room, and for how long. The backend decides (decision D); this extension asks it
 * and enforces the answer, and makes sure a revoked user stops writing:
 *
 * - **Connect:** the token is verified locally (signature, issuer, audience, expiry), then the
 *   backend authorizes it for exactly this room. VIEW and COMMENT open read-only: Hocuspocus drops
 *   their document updates.
 * - **Every message waits for any re-check in flight** (`beforeHandleMessage`). From the moment a
 *   revocation event reaches this server, no further message of an affected connection is applied
 *   until the backend has answered, and none at all if access is gone, including messages already
 *   queued on the socket. The remaining window is the event's delivery time after the backend's
 *   commit (milliseconds over Redis).
 * - **Events during a check** mark it stale and it is repeated, so an answer that may predate the
 *   change is never the last word; that also covers an event that arrives while a connection is
 *   still being authorized.
 * - **Downgrades** (EDIT → VIEW) switch the open connection to read-only at once and tell the client;
 *   lost access closes it (`access-revoked`).
 * - **Token expiry:** the client is asked for a fresh token before `exp`; without one the connection
 *   closes at `exp` (`token-expired`). A fresh token is authorized like a new connection.
 * - **Backstop:** every connection is re-checked periodically and after Redis reconnects, in case an
 *   event was lost. Those checks fail open if the backend is unreachable (a backend blip must not
 *   close every room); event-driven checks and connects fail closed.
 * - **Write lease (when events can't be trusted).** A connection's access is *known good as of*
 *   its last successful check, or as of the last heartbeat while the channel is trusted (any
 *   revocation published before that heartbeat was delivered: one connection, in order). A
 *   document write is applied only if that time is at most `writeLeaseMs` ago; otherwise the write
 *   waits for a backend check, which fails closed. So with Redis down, half-open, or a publish
 *   lost by the backend (the heartbeat's failure count changes), a revoked user's write is never
 *   applied later than `writeLeaseMs` after the revocation, and never acknowledged. Readers are not
 *   disconnected for it; they are re-checked every `degradedRecheckIntervalMs` (fail-open).
 */
export class AccessControl implements Extension {
  readonly extensionName = 'syncspace-access-control';
  readonly priority = 1000;

  private readonly sessions = new Set<RoomSession>();
  private sweep: NodeJS.Timeout | undefined;
  private ticker: NodeJS.Timeout | undefined;
  /**
   * Coverage (monotonic) of the last heartbeat that followed an unbroken run of them: the moment,
   * by our clock, it was sent, so everything the backend published before then was delivered.
   */
  private heartbeatAt = Number.NEGATIVE_INFINITY;
  /** Heartbeat coverage counts only for checks that started at or after this (the last gap). */
  private gapAt = Number.NEGATIVE_INFINITY;
  /** The failure count each backend instance last reported (a few instances at most). */
  private readonly failuresBy = new Map<string, number>();
  private degradedSweepAt = Number.NEGATIVE_INFINITY;
  /**
   * Backend instances heard from within the last lease (monotonic time of their last authentic
   * message). Heartbeats are evidence only while exactly one instance is live: with two, one of
   * them can lose an event and never speak again, which its hole would never reveal (§14.4, F1).
   */
  private readonly liveInstances = new Map<string, number>();
  /**
   * Per instance, the estimate of its send time on our monotonic clock from its previous message
   * (`mono − (wall − sentAt)`), to notice its clock (or ours) jumping or drifting between messages.
   */
  private readonly sendEstimateBy = new Map<string, { estimate: number; receivedAt: number }>();
  /** Instances whose clock was seen ahead of ours: their heartbeats don't count until then. */
  private readonly clockDistrustedUntil = new Map<string, number>();
  private forcedRecheckAt = Number.NEGATIVE_INFINITY;
  private loggedSeveralAt = Number.NEGATIVE_INFINITY;
  private readonly clock: Clock;
  private warnedDegraded = false;

  private readonly model: ContentModel;

  constructor(private readonly opts: AccessControlOptions) {
    // Built at start: throws if the schema has a node, mark or attribute without a rule.
    this.model = opts.contentModel ?? documentContentModel();
    this.clock = opts.clock ?? systemClock;
  }

  private mono(): number {
    return this.clock.monotonic();
  }

  start(): void {
    if (this.opts.recheckIntervalMs > 0 && !this.sweep) {
      this.sweep = setInterval(() => this.periodic(), this.opts.recheckIntervalMs);
      this.sweep.unref();
    }
    if ((this.opts.degradedRecheckIntervalMs ?? 0) > 0 && !this.ticker) {
      this.ticker = setInterval(() => this.degradedTick(), 1_000);
      this.ticker.unref();
    }
  }

  stop(): void {
    clearInterval(this.sweep);
    clearInterval(this.ticker);
    this.sweep = undefined;
    this.ticker = undefined;
    for (const s of this.sessions) this.forget(s);
  }

  /** Open sessions (ids and levels only), for tests and diagnostics. */
  openSessions(): ReadonlyArray<RoomSession> {
    return [...this.sessions];
  }

  // ---- hooks ---------------------------------------------------------------------------------

  async onAuthenticate(data: onAuthenticatePayload): Promise<{ session: RoomSession }> {
    const room = parseRoomName(data.documentName);
    if (!room) throw this.refuse('not-found');
    let claims: AccessClaims;
    try {
      claims = await verifyAccessToken(data.token, this.verifyOptions());
    } catch (e) {
      if (e instanceof TokenError)
        throw this.refuse(e.problem === 'unavailable' ? 'unavailable' : 'unauthenticated');
      throw e;
    }
    const s = new RoomSession(
      claims.sub,
      claims.sid,
      room.workspaceId,
      room.documentId,
      data.documentName,
      data.token,
      claims.exp * 1000,
    );
    s.createdAt = this.mono();
    // Registered before the backend is asked, so an event arriving meanwhile marks the check stale.
    this.sessions.add(s);
    await this.check(s, 'CONNECT', 'fail-closed');
    if (s.closed) {
      this.forget(s);
      throw this.refuse(s.closed);
    }
    s.accepted = true;
    data.connectionConfig.readOnly = s.readOnly;
    this.opts.metrics.connectionsOpened++;
    this.opts.logger.info(
      { userId: s.userId, documentId: s.documentId, access: s.access, readOnly: s.readOnly },
      'room opened',
    );
    return { session: s };
  }

  async connected(data: connectedPayload): Promise<void> {
    const s = sessionOf(data.context);
    if (!s) return;
    s.connection = data.connection;
    // A re-check may have changed the level between authentication and now.
    data.connection.readOnly = s.readOnly;
    if (s.closed) {
      this.closeConnection(s, s.closed);
      return;
    }
    this.scheduleExpiry(s);
  }

  async beforeHandleMessage(data: beforeHandleMessagePayload): Promise<void> {
    const s = sessionOf(data.context);
    if (!s) throw refusal('unauthenticated');
    if (s.pending) await s.pending;
    if (s.closed) throw refusal(s.closed);
    if (data.update.byteLength > this.opts.maxUpdateBytes) {
      this.end(s, 'too-large');
      throw refusal('too-large');
    }
    // Read-only connections' writes are dropped by Hocuspocus anyway: no backend call for them.
    if (s.readOnly || !isDocumentWrite(data.update)) return;
    for (let attempt = 0; !this.leaseValid(s); attempt++) {
      if (attempt === 2) {
        this.end(s, 'unavailable');
        break;
      }
      this.opts.metrics.leaseChecks++;
      await this.check(s, 'RECHECK', 'fail-closed');
      if (s.closed) break;
    }
    if (s.closed) throw refusal(s.closed);
    // The content rules (M8), last: only for a write that is otherwise allowed.
    let update: Uint8Array | null;
    try {
      update = documentUpdateOf(data.update);
    } catch {
      update = null;
      this.refuseContent(s, 'malformed');
    }
    if (!update) return;
    // Checked and applied in one go, with nothing awaited in between: Hocuspocus would apply it
    // only after the remaining hooks, by which time another connection's write may have changed
    // what the update's references resolve to, and so where its content lands. Its own apply is
    // then a no-op (Yjs skips what it has), and it acknowledges as usual. Same origin as its own,
    // so onChange, persistence and broadcast see a connection's write.
    const verdict = validateUpdate(data.document, update, this.model);
    if (!verdict.ok) this.refuseContent(s, verdict.reason);
    if (data.connection.readOnly) return; // Hocuspocus drops it
    this.opts.beforeApply?.(data.documentName, data.update);
    try {
      Y.applyUpdate(data.document, update, { source: 'connection', connection: data.connection });
    } catch {
      this.refuseContent(s, 'malformed');
    }
  }

  /** Closes the connection: the update is not applied, stored, relayed or acknowledged. */
  private refuseContent(s: RoomSession, reason: Rejection): never {
    this.opts.metrics.invalidUpdate(reason);
    // Category only, never content.
    this.opts.logger.warn(
      { userId: s.userId, documentId: s.documentId, rule: reason },
      'update refused: content rules',
    );
    this.end(s, 'invalid-content');
    throw refusal('invalid-content');
  }

  async onDisconnect(data: onDisconnectPayload): Promise<void> {
    const s = sessionOf(data.context);
    if (s) this.forget(s);
  }

  async onTokenSync(data: onTokenSyncPayload): Promise<void> {
    const s = sessionOf(data.context);
    if (!s || s.closed) return;
    let claims: AccessClaims;
    try {
      claims = await verifyAccessToken(data.token, this.verifyOptions());
    } catch (e) {
      this.end(
        s,
        e instanceof TokenError && e.problem === 'unavailable' ? 'unavailable' : 'unauthenticated',
      );
      return;
    }
    if (claims.sub !== s.userId) {
      this.end(s, 'unauthenticated');
      return;
    }
    s.token = data.token;
    await this.check(s, 'RECHECK', 'fail-closed');
  }

  // ---- revocation ----------------------------------------------------------------------------

  /**
   * A message the revocation subscriber verified (signature, order, freshness). A gap is acted on
   * first; then a heartbeat may extend coverage, and an event re-checks what it affects.
   */
  onRevocationMessage(m: RevocationMessage): void {
    const now = this.mono();
    this.pruneInstances(now);
    this.liveInstances.set(m.instance, now);
    this.singleInstance(now); // logs (rate-limited) when several instances publish
    if (m.gap) this.markGap(m.gap);
    const clockOk = this.checkClock(m.instance, m.sentAt, now);
    if (m.event?.scope === 'HEARTBEAT') {
      if (m.fresh && clockOk) this.onHeartbeat(m.event, m.sentAt, m.gap !== null);
      else this.opts.metrics.staleHeartbeats++;
      return;
    }
    this.onRevocation(m.event);
  }

  /**
   * An authentic message was refused before reaching here (stale: an instance whose clock is far
   * off, or old traffic replayed), or messages were dropped unverified (over the verification
   * budget). It may have been a revocation: heartbeat coverage ends now, and every room is
   * re-checked, at most once every 5 s (fail-open, like any gap).
   */
  onUntrustedMessage(): void {
    const now = this.mono();
    this.gapAt = now;
    this.opts.metrics.channelGaps++;
    if (now - this.forcedRecheckAt < 5_000) return;
    this.forcedRecheckAt = now;
    void this.recheckAll('fail-open');
  }

  /**
   * Whether this instance's clock can be trusted for heartbeat coverage. Coverage is `now − age`,
   * which overstates the send time if the backend's clock is ahead of ours by S and delivery
   * takes D (by min(S, D)). Two checks fall back to backend checks (and re-check every room) as
   * soon as either clock is seen to be off by more than {@link HEARTBEAT_MAX_FUTURE_MS}:
   * - any message (stale heartbeats and events included) from the future by more than that;
   * - its send time, mapped to our monotonic clock, moving ahead of the previous message's by
   *   more than the time between them allows (a forward jump of the backend clock or a backward
   *   jump of ours; delay can't hide a jump without growing by as much for every later message).
   *   A delivery stall of more than a second followed by a burst looks the same: safe, if slower.
   * Distrust lasts a minute after the last such sign.
   */
  private checkClock(instance: string, sentAt: number, now: number): boolean {
    const age = this.clock.wall() - sentAt;
    const estimate = now - age;
    const previous = this.sendEstimateBy.get(instance);
    this.sendEstimateBy.delete(instance);
    this.sendEstimateBy.set(instance, { estimate, receivedAt: now });
    if (this.sendEstimateBy.size > 16) {
      this.sendEstimateBy.delete(this.sendEstimateBy.keys().next().value!);
    }
    const ahead = age < -HEARTBEAT_MAX_FUTURE_MS;
    // Send times can't advance more than receive times did, beyond the drop in delivery delay.
    const jumped =
      previous !== undefined &&
      estimate - previous.estimate > now - previous.receivedAt + CLOCK_TOLERANCE_MS;
    if (ahead || jumped) {
      const first = !this.clockDistrusted(instance, now);
      this.clockDistrustedUntil.set(instance, now + CLOCK_DISTRUST_MS);
      if (this.clockDistrustedUntil.size > 16) {
        this.clockDistrustedUntil.delete(this.clockDistrustedUntil.keys().next().value!);
      }
      if (first) {
        this.opts.metrics.clockDistrust++;
        this.opts.logger.error(
          { instance, ageMs: age, alert: 'revocation_clock_skew' },
          'revocation channel: backend clock ahead of ours or jumped; heartbeats not trusted, re-checking every room',
        );
        this.markGap(null);
      }
      return false;
    }
    return !this.clockDistrusted(instance, now);
  }

  private clockDistrusted(instance: string, now: number): boolean {
    const until = this.clockDistrustedUntil.get(instance);
    return until !== undefined && now < until;
  }

  /**
   * Forgets instances silent for longer than a lease. One that leaves while another stays may have
   * lost an event it can no longer reveal, so its leaving is a gap: every room is re-checked.
   */
  private pruneInstances(now: number): void {
    for (const [instance, seenAt] of [...this.liveInstances]) {
      if (now - seenAt <= this.lease()) continue;
      this.liveInstances.delete(instance);
      // The last one going quiet needs nothing more: the lease runs out on its own (no heartbeat).
      if (this.liveInstances.size > 0) this.markGap(null);
    }
  }

  /** Heartbeats count only while exactly one backend instance is live (multi-backend: Phase 11). */
  private singleInstance(now: number): boolean {
    this.pruneInstances(now);
    if (this.liveInstances.size <= 1) return true;
    if (now - this.loggedSeveralAt >= 60_000) {
      this.loggedSeveralAt = now;
      this.opts.logger.error(
        { instances: this.liveInstances.size, alert: 'revocation_several_backends' },
        'revocation channel: several backend instances publishing; heartbeats not trusted (writes need backend checks)',
      );
    }
    return false;
  }

  /** A revocation event: re-check every connection it may affect (null: all of them). */
  onRevocation(event: RevocationEvent | null): void {
    if (event?.scope === 'HEARTBEAT') return; // only via onRevocationMessage, verified
    this.opts.metrics.revocationEvents++;
    for (const s of [...this.sessions]) {
      if (event === null || affects(event, s)) void this.check(s, 'RECHECK', 'fail-closed');
    }
  }

  /**
   * A heartbeat proves every event published before it was *sent* was delivered, unless something
   * says otherwise: the first one seen, a different backend instance, a changed failure count (the
   * backend could not publish an event), or a gap longer than the lease since the previous one.
   * Then no earlier check is covered by heartbeats any more, and everything is re-checked.
   *
   * Its coverage is when it was sent, on our monotonic clock: now minus its age (our wall clock
   * minus its `sentAt`, never negative). Held back or delayed, it covers less, never more; and a
   * wall-clock jump on either side can only shorten coverage (or make the heartbeat stale), never
   * stretch it (Phase 5 M2r).
   */
  private onHeartbeat(e: Heartbeat, sentAt: number, gapMarked: boolean): void {
    this.opts.metrics.heartbeats++;
    const now = this.mono();
    const coverage = now - Math.max(0, this.clock.wall() - sentAt);
    const prevFailures = this.failuresBy.get(e.instance);
    const failed = prevFailures !== undefined && prevFailures !== e.failures;
    const gap = prevFailures === undefined || failed || now - this.heartbeatAt > this.lease();
    this.failuresBy.delete(e.instance);
    this.failuresBy.set(e.instance, e.failures);
    if (this.failuresBy.size > 16) this.failuresBy.delete(this.failuresBy.keys().next().value!);
    if (gap && !gapMarked) {
      if (failed) {
        this.opts.logger.warn(
          { failures: e.failures },
          'revocation channel: the backend failed to publish, re-checking every room',
        );
      }
      this.markGap(null);
    }
    // In order (the sequence check), a later heartbeat never covers less than an earlier one did.
    this.heartbeatAt = Math.max(this.heartbeatAt, coverage);
  }

  /**
   * Events may have been missed: coverage by earlier heartbeats ends now, and every room is
   * re-checked (fail-open, like the periodic backstop; writes wait for their own checks).
   */
  private markGap(reason: GapReason | null): void {
    this.gapAt = this.mono();
    this.opts.metrics.channelGaps++;
    if (reason === 'missing-message' || reason === 'new-instance') {
      this.opts.logger.warn(
        { reason },
        'revocation channel: a message may have been missed, re-checking every room',
      );
    }
    void this.recheckAll('fail-open');
  }

  /** The subscription dropped: heartbeat coverage ends now, before any event can be lost. */
  onChannelLost(): void {
    this.gapAt = this.mono();
    this.opts.metrics.channelGaps++;
  }

  /** Whether revocation events can currently be relied on (a recent heartbeat, no gap since). */
  channelTrusted(now = this.mono()): boolean {
    return (
      this.singleInstance(now) &&
      this.heartbeatAt >= this.gapAt &&
      now - this.heartbeatAt <= this.lease()
    );
  }

  /** Events may have been missed (Redis reconnected): re-check everything. */
  recheckAll(mode: Mode = 'fail-open'): Promise<void> {
    return Promise.all([...this.sessions].map((s) => this.check(s, 'RECHECK', mode))).then(
      () => undefined,
    );
  }

  // ---- internals -----------------------------------------------------------------------------

  private lease(): number {
    return this.opts.writeLeaseMs ?? 3_000;
  }

  /** The time as of which this connection's access is known good. */
  private knownGoodAt(s: RoomSession): number {
    if (
      s.verifiedAt >= this.gapAt &&
      this.heartbeatAt >= this.gapAt &&
      this.singleInstance(this.mono())
    ) {
      return Math.max(s.verifiedAt, this.heartbeatAt);
    }
    return s.verifiedAt;
  }

  /** Whether a write of this session may be applied without a backend check first. */
  leaseValid(s: RoomSession): boolean {
    return this.mono() - this.knownGoodAt(s) <= this.lease();
  }

  private degradedTick(): void {
    const now = this.mono();
    if (this.channelTrusted(now)) {
      this.warnedDegraded = false;
      return;
    }
    if (!this.warnedDegraded) {
      this.warnedDegraded = true;
      this.opts.logger.warn(
        'revocation channel not trusted (no recent heartbeat): writes need a fresh backend check',
      );
    }
    if (now - this.degradedSweepAt >= (this.opts.degradedRecheckIntervalMs ?? 0)) {
      this.degradedSweepAt = now;
      void this.recheckAll('fail-open');
    }
  }

  private verifyOptions() {
    return { keys: this.opts.keys, issuer: this.opts.issuer, audience: this.opts.audience };
  }

  private refuse(reason: CloseReason) {
    this.opts.metrics.refused(reason);
    return refusal(reason);
  }

  private check(s: RoomSession, purpose: Purpose, mode: Mode): Promise<void> {
    if (s.closed) return Promise.resolve();
    if (mode === 'fail-closed') s.strict = true;
    if (s.pending) {
      s.stale = true;
      return s.pending;
    }
    if (purpose === 'RECHECK') this.opts.metrics.rechecks++;
    const run = async () => {
      let p = purpose;
      do {
        s.stale = false;
        const started = this.mono();
        let result: AuthorizeResult;
        try {
          result = await this.opts.authorizer.authorize({
            workspaceId: s.workspaceId,
            documentId: s.documentId,
            accessToken: s.token,
            purpose: p,
          });
        } catch (e) {
          if (!(e instanceof BackendUnavailableError)) throw e;
          if (!s.strict && s.accepted) {
            this.opts.logger.warn(
              { documentId: s.documentId, err: e.message },
              'periodic re-check skipped',
            );
            return;
          }
          this.opts.logger.warn(
            { documentId: s.documentId, err: e.message },
            'authorization unavailable',
          );
          this.end(s, 'unavailable');
          return;
        }
        p = 'RECHECK';
        this.apply(s, result);
        if (!s.closed) s.verifiedAt = started;
      } while (s.stale && !s.closed);
    };
    s.pending = run()
      .catch((e: unknown) => {
        this.opts.logger.error({ err: e }, 'authorization check failed');
        this.end(s, 'unavailable');
      })
      .finally(() => {
        s.pending = undefined;
        s.strict = false;
      });
    return s.pending;
  }

  private apply(s: RoomSession, r: AuthorizeResult): void {
    if (r.kind === 'unauthenticated') return this.end(s, 'unauthenticated');
    const lost: CloseReason = s.accepted ? 'access-revoked' : 'not-found';
    if (r.kind === 'not_found') return this.end(s, lost);
    const g = r.grant;
    if (g.userId !== s.userId || g.workspaceId !== s.workspaceId || g.documentId !== s.documentId) {
      return this.end(s, lost);
    }
    const changed = s.accepted && (g.readOnly !== s.readOnly || g.access !== s.access);
    s.sessionId = g.sessionId;
    s.expiresAt = g.tokenExpiresAt;
    s.access = g.access;
    s.readOnly = g.readOnly;
    if (s.connection) {
      // Takes effect for the very next message (Hocuspocus checks it per message).
      s.connection.readOnly = g.readOnly;
      if (changed) {
        s.connection.sendStateless(
          JSON.stringify({ type: 'access', access: g.access, readOnly: g.readOnly }),
        );
        this.opts.logger.info(
          { userId: s.userId, documentId: s.documentId, access: g.access, readOnly: g.readOnly },
          'room access changed',
        );
      }
      this.scheduleExpiry(s);
    }
  }

  /** Closes the session for good; the connection (if it exists yet) is closed with the reason. */
  private end(s: RoomSession, reason: CloseReason): void {
    if (s.closed) return;
    s.closed = reason;
    this.forget(s);
    if (s.connection) this.closeConnection(s, reason);
  }

  private closeConnection(s: RoomSession, reason: CloseReason): void {
    this.opts.metrics.closed(reason);
    this.opts.logger.info({ userId: s.userId, documentId: s.documentId, reason }, 'room closed');
    s.connection?.close({ code: CLOSE_CODES[reason], reason });
  }

  private forget(s: RoomSession): void {
    for (const t of s.timers) clearTimeout(t);
    s.timers = [];
    this.sessions.delete(s);
  }

  private scheduleExpiry(s: RoomSession): void {
    for (const t of s.timers) clearTimeout(t);
    const now = Date.now();
    const lead = this.opts.tokenRefreshLeadMs ?? 60_000;
    const ask = setTimeout(
      () => {
        if (!s.closed) s.connection?.requestToken();
      },
      Math.max(0, s.expiresAt - lead - now),
    );
    const expire = setTimeout(
      () => {
        if (s.closed) return;
        if (Date.now() >= s.expiresAt) this.end(s, 'token-expired');
        else this.scheduleExpiry(s);
      },
      Math.max(0, s.expiresAt - now),
    );
    ask.unref();
    expire.unref();
    s.timers = [ask, expire];
  }

  private periodic(): void {
    const orphanAge = this.mono() - 60_000;
    for (const s of [...this.sessions]) {
      // Authenticated but never connected (the client went away mid-handshake).
      if (s.accepted && !s.connection && s.createdAt < orphanAge) this.forget(s);
    }
    void this.recheckAll('fail-open');
  }
}
