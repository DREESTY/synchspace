import { Redis } from 'ioredis';
import type { Logger } from 'pino';
import type { Metrics } from '../metrics.js';
import { type Clock, type RevocationMessage, systemClock } from './access-control.js';
import { RevocationVerifier, SequenceTracker, type VerifyKey } from './revocation-auth.js';
import { REVOCATION_CHANNEL } from './revocation-events.js';

export interface RevocationSubscriberOptions {
  redisUrl: string;
  logger: Logger;
  metrics: Metrics;
  /** The backend's Ed25519 public keys (COLLAB_REVOCATION_VERIFY_KEYS). */
  keys: VerifyKey[];
  clock?: Clock;
  /** An authentic, in-order message (its event null when not one this server knows). */
  onMessage: (message: RevocationMessage) => void;
  /** The subscription was (re)established after a gap: events may have been missed. */
  onResync: () => void;
  /** The connection closed: events published from now on are lost until it is back. */
  onLost?: () => void;
  /** An authentic message may have been dropped (refused as stale, or over the budget). */
  onUntrusted?: () => void;
}

/**
 * Listens on `collab:revocations` with its own Redis connection (a subscribed connection can do
 * nothing else). ioredis reconnects and re-subscribes on its own; every reconnection after the first
 * triggers `onResync`, because events published while disconnected are gone (pub/sub keeps nothing).
 * Redis being down never stops editing: connections are still re-checked periodically.
 */
export class RevocationSubscriber {
  private redis: Redis | undefined;
  private everReady = false;
  private readonly verifier: RevocationVerifier;
  private readonly tracker = new SequenceTracker();
  private readonly clock: Clock;
  private readonly loggedAt = new Map<string, number>();
  private readonly budget = new TokenBucket(VERIFY_PER_SECOND, VERIFY_BURST);

  constructor(private readonly opts: RevocationSubscriberOptions) {
    this.verifier = new RevocationVerifier(opts.keys);
    this.clock = opts.clock ?? systemClock;
  }

  /**
   * One message from the channel. Only an authentic (signed by a configured key), well-formed,
   * new (sequence) message reaches access control; anything else is counted and dropped, so a
   * flood of forged or replayed messages costs a signature check each and nothing more: no
   * re-check, no backend call, no trust.
   */
  handle(raw: string): void {
    // Each verification costs ~0.6 ms: past the budget, drop unverified and stop trusting the
    // channel (a forged flood can't stall the event loop; an authentic message may be among them).
    if (!this.budget.take(this.clock.monotonic())) {
      this.opts.onUntrusted?.();
      return this.reject('over-budget');
    }
    const verified = this.verifier.verify(raw);
    if (!verified.ok) return this.reject(verified.reason);
    const m = verified.message;
    const ordered = this.tracker.accept(m, this.clock.wall(), this.clock.monotonic());
    if (!ordered.ok) {
      // Authentic but refused as stale (an instance with a far-off clock, or old traffic): it may
      // have been a revocation, so the channel stops vouching for anything until re-checked.
      if (ordered.reason === 'stale') this.opts.onUntrusted?.();
      return this.reject(ordered.reason);
    }
    if (m.event?.scope === 'HEARTBEAT') {
      this.opts.metrics.revocationClockSkewMs = this.clock.wall() - m.sentAt;
    }
    if (m.event === null) {
      this.opts.logger.warn('revocation subscriber: unknown event, re-checking every room');
    }
    this.opts.onMessage({
      event: m.event,
      sentAt: m.sentAt,
      gap: ordered.gap,
      fresh: ordered.fresh,
      instance: m.instance,
    });
  }

  /** Counted always; logged at most once a minute per reason. Never logs the message itself. */
  private reject(reason: string): void {
    this.opts.metrics.revocationRejectedFor(reason);
    const now = this.clock.monotonic();
    const last = this.loggedAt.get(reason);
    if (last !== undefined && now - last < 60_000) return;
    this.loggedAt.set(reason, now);
    if (reason === 'unknown-key') {
      // A signing key this server does not accept: a rotation done in the wrong order, or forgery.
      this.opts.logger.error(
        { reason, alert: 'revocation_key_mismatch', accepted: this.verifier.keyIds },
        'revocation subscriber: message signed by an unknown key (dropped; channel not trusted)',
      );
      return;
    }
    this.opts.logger.warn({ reason }, 'revocation subscriber: message refused');
  }

  start(): void {
    const redis = new Redis(this.opts.redisUrl, {
      maxRetriesPerRequest: null,
      autoResubscribe: true,
      retryStrategy: (times) => Math.min(times * 200, 2_000),
    });
    this.redis = redis;
    redis.on('error', (err) =>
      this.opts.logger.warn({ err: err.message }, 'revocation subscriber: redis error'),
    );
    redis.on('ready', () => {
      if (this.everReady) {
        this.opts.logger.info('revocation subscriber reconnected: re-checking open rooms');
        this.opts.onResync();
      }
      this.everReady = true;
    });
    redis.on('close', () => this.opts.onLost?.());
    redis.on('message', (channel: string, message: string) => {
      if (channel !== REVOCATION_CHANNEL) return;
      this.handle(message);
    });
    redis.subscribe(REVOCATION_CHANNEL).catch((err: Error) => {
      this.opts.logger.warn({ err: err.message }, 'revocation subscriber: subscribe failed');
    });
  }

  /** True while subscribed. */
  get connected(): boolean {
    return this.redis?.status === 'ready';
  }

  async stop(): Promise<void> {
    const redis = this.redis;
    this.redis = undefined;
    if (!redis) return;
    // QUIT would wait forever for a connection that never came up (Redis down).
    if (redis.status !== 'ready') {
      redis.disconnect();
      return;
    }
    // Nor may it wait on a half-open connection that looks ready: QUIT, then give up after 1 s.
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        redis.quit(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('quit timed out')), 1_000);
        }),
      ]);
    } catch {
      redis.disconnect();
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Signature checks per second, and burst: above the backend's ≈270 messages per second, and at
 * most ≈30 % of the event loop (≈0.6 ms each).
 */
export const VERIFY_PER_SECOND = 500;
export const VERIFY_BURST = 1_000;

class TokenBucket {
  private tokens: number;
  private at = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly perSecond: number,
    private readonly burst: number,
  ) {
    this.tokens = burst;
  }

  take(now: number): boolean {
    if (this.at !== Number.NEGATIVE_INFINITY) {
      this.tokens = Math.min(this.burst, this.tokens + ((now - this.at) * this.perSecond) / 1000);
    }
    this.at = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}
