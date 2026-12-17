import { Redis } from 'ioredis';

/**
 * The message bus between collab instances (Phase 5 M2c; docs/PHASE_5_FANOUT_SPEC_DRAFT.md §2.8,
 * §6.5). Production uses Redis pub/sub ({@link RedisBus}); tests can put a bus in front of it that
 * delays, reorders, duplicates or drops messages, which Redis is allowed to do too (as a carrier
 * it is untrusted, §4.1).
 */
export interface FanoutBus {
  /** Publishes one message. Rejects when the bus is down: nothing is queued. */
  publish(channel: string, message: Buffer): Promise<void>;
  /** Resolves once the subscription is acknowledged. Rejects when the bus is down. */
  subscribe(channel: string): Promise<void>;
  unsubscribe(channel: string): Promise<void>;
  /** How many connections are subscribed to the channel (this instance included). */
  subscribers(channel: string): Promise<number>;
  /** Called synchronously for every message received on a subscribed channel. */
  onMessage(handler: (channel: string, message: Buffer) => void): void;
  /**
   * The subscriber connection was lost (its subscriptions are gone) / the bus is usable again:
   * the subscriber back and empty, and the publisher up (M6: they reconnect on their own
   * schedules, and the catch-up that follows `ready` publishes).
   */
  onLost(handler: () => void): void;
  onReady(handler: () => void): void;
  /**
   * Drops both connections and opens new ones (lost, then ready): for a connection that looks
   * up but delivers nothing (M2d watchdog).
   */
  reconnect(): void;
  /** Whether both connections are up. */
  readonly up: boolean;
  close(): Promise<void>;
}

/**
 * A retry delay in the upper half of a window that doubles with each attempt, up to `capMs`
 * ("equal jitter"; Phase 5 M6). Instances that lost Redis at the same moment would otherwise retry
 * on the same schedule and come back within milliseconds of each other (measured: four instances
 * within 75 ms), each then re-subscribing and catching up every document at once. Half the window
 * is kept as a floor, so a retry never comes almost at once by chance, and repeated failures always
 * wait longer.
 */
export function jitteredBackoffMs(
  attempt: number,
  baseMs: number,
  capMs: number,
  random: () => number = Math.random,
): number {
  const n = Number.isFinite(attempt) ? Math.max(0, Math.min(Math.floor(attempt), 30)) : 0;
  const window = Math.min(capMs, baseMs * 2 ** n);
  const r = Math.min(Math.max(random(), 0), 1);
  return Math.round(window / 2 + (r * window) / 2);
}

/** The longest wait between two attempts to reach Redis again. */
export const BUS_RETRY_MAX_MS = 2_000;

/**
 * ioredis's reconnect delay (`times` counts from 1): the upper half of 100 ms × 2^times, at most
 * {@link BUS_RETRY_MAX_MS}. Measured (M6, spec §20.5): with a 5 s cap the last of four instances
 * could wait almost 5 s after Redis returned, and the §5.2 "converged within 5 s" target was
 * missed in 3 of 4 runs; at 2 s, two connection attempts per instance every 1–2 s while Redis is
 * down cost it nothing measurable, and instances still return spread over a second.
 */
export function busRetryDelayMs(times: number, random: () => number = Math.random): number {
  return jitteredBackoffMs(times, 100, BUS_RETRY_MAX_MS, random);
}

export interface RedisBusOptions {
  url: string;
  onError?: (err: Error) => void;
  /** Tests: the reconnect delay of each connection (default {@link busRetryDelayMs}). */
  retryDelayMs?: (times: number, connection: 'pub' | 'sub') => number;
}

/**
 * Redis pub/sub with two connections: one publisher (all messages go through it, so delivery
 * order equals `seq` order) and one subscriber. Neither queues commands while disconnected
 * (`enableOfflineQueue: false`): a publish during an outage fails at once and is counted, and
 * recovery is the catch-up protocol's job, never a replayed queue (§2.8). The subscriber doesn't
 * re-subscribe by itself either: after a reconnect the fan-out extension re-subscribes every open
 * room and catches up (M2d), so it knows exactly when its subscriptions are back.
 */
export class RedisBus implements FanoutBus {
  private readonly pub: Redis;
  private readonly sub: Redis;
  private readonly lostHandlers: (() => void)[] = [];
  private readonly readyHandlers: (() => void)[] = [];
  private subReady = false;
  private closed = false;
  private readonly everReady = new Set<Redis>();
  /** The subscriber came back; `ready` not yet announced (the publisher may still be down). */
  private readyPending = false;

  constructor(opts: RedisBusOptions) {
    const common = {
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      autoResubscribe: false,
      // A command Redis never answers (a blackholed connection) fails instead of hanging: the
      // publish is counted as failed and its document caught up later (M2d).
      commandTimeout: 2_000,
      // TCP keepalive probes after 10 s idle (the OS default is about 2 hours), so a dead
      // subscriber socket is noticed even when nothing is sent on it.
      keepAlive: 10_000,
    };
    const delay = opts.retryDelayMs ?? ((times: number) => busRetryDelayMs(times));
    this.pub = new Redis(opts.url, {
      ...common,
      connectionName: 'collab-fanout-pub',
      retryStrategy: (times: number) => delay(times, 'pub'),
    });
    this.sub = new Redis(opts.url, {
      ...common,
      connectionName: 'collab-fanout-sub',
      retryStrategy: (times: number) => delay(times, 'sub'),
    });
    const onError = (err: Error) => opts.onError?.(err);
    this.pub.on('error', onError);
    this.pub.on('ready', () => {
      this.everReady.add(this.pub);
      this.announceReady();
    });
    this.sub.on('error', onError);
    // 'ready' only ever follows a state with subReady false (start, or the 'close' below).
    this.sub.on('ready', () => {
      this.everReady.add(this.sub);
      this.subReady = true;
      this.readyPending = true;
      this.announceReady();
    });
    this.sub.on('close', () => {
      this.readyPending = false;
      if (!this.subReady || this.closed) return;
      this.subReady = false;
      for (const h of this.lostHandlers) h();
    });
  }

  /**
   * `ready` once the subscriber is back and the publisher is up, whichever comes last (M6). With
   * jittered, independent retries the subscriber may return first; announcing then made the
   * fan-out send its catch-up requests through a publisher still down, and they were lost until
   * the next heartbeat (up to 5 s).
   */
  private announceReady(): void {
    if (!this.readyPending || !this.up) return;
    this.readyPending = false;
    for (const h of this.readyHandlers) h();
  }

  get up(): boolean {
    return this.subReady && this.pub.status === 'ready';
  }

  reconnect(): void {
    if (this.closed) return;
    // Both: either may be the dead one. 'close' (lost), then ioredis reconnects ('ready').
    this.pub.disconnect(true);
    this.sub.disconnect(true);
  }

  async publish(channel: string, message: Buffer): Promise<void> {
    await this.firstConnect(this.pub);
    await this.pub.publish(channel, message);
  }

  async subscribe(channel: string): Promise<void> {
    await this.firstConnect(this.sub);
    await this.sub.subscribe(channel);
  }

  /**
   * Waits (up to 2 s) for a connection that is still making its *first* connection, so commands
   * issued right after start-up don't fail. After that, a down connection fails at once.
   */
  private async firstConnect(conn: Redis): Promise<void> {
    if (this.everReady.has(conn)) return; // includes 'ready' (the event and status go together)
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, 2_000);
      timer.unref();
      function done() {
        clearTimeout(timer);
        conn.off('ready', done);
        resolve();
      }
      conn.once('ready', done);
    });
  }

  async unsubscribe(channel: string): Promise<void> {
    if (this.sub.status !== 'ready') return; // the subscription went with the connection
    await this.sub.unsubscribe(channel);
  }

  async subscribers(channel: string): Promise<number> {
    // Like publish: right after start-up the count decides whether a load asks its peers.
    await this.firstConnect(this.pub);
    const reply = (await this.pub.call('PUBSUB', 'NUMSUB', channel)) as [string, number];
    return Number(reply[1]);
  }

  onMessage(handler: (channel: string, message: Buffer) => void): void {
    this.sub.on('messageBuffer', (channel: Buffer, message: Buffer) =>
      handler(channel.toString('utf8'), message),
    );
  }

  onLost(handler: () => void): void {
    this.lostHandlers.push(handler);
  }

  onReady(handler: () => void): void {
    this.readyHandlers.push(handler);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.pub.disconnect();
    this.sub.disconnect();
  }
}
