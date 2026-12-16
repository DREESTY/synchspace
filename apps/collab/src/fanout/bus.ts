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
  /** The subscriber connection was lost (its subscriptions are gone) / is back and empty. */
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

export interface RedisBusOptions {
  url: string;
  onError?: (err: Error) => void;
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
      retryStrategy: (times: number) => Math.min(100 * 2 ** Math.min(times, 6), 5_000),
    };
    this.pub = new Redis(opts.url, { ...common, connectionName: 'collab-fanout-pub' });
    this.sub = new Redis(opts.url, { ...common, connectionName: 'collab-fanout-sub' });
    const onError = (err: Error) => opts.onError?.(err);
    this.pub.on('error', onError);
    this.pub.on('ready', () => this.everReady.add(this.pub));
    this.sub.on('error', onError);
    // 'ready' only ever follows a state with subReady false (start, or the 'close' below).
    this.sub.on('ready', () => {
      this.everReady.add(this.sub);
      this.subReady = true;
      for (const h of this.readyHandlers) h();
    });
    this.sub.on('close', () => {
      if (!this.subReady || this.closed) return;
      this.subReady = false;
      for (const h of this.lostHandlers) h();
    });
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
