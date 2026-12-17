import type { FanoutBus } from '../../src/fanout/bus.js';

/**
 * An in-process pub/sub hub for fan-out tests. It behaves like Redis as the spec allows Redis to
 * behave (§4.1: untrusted carrier): `plan` decides, per delivery, how many copies arrive and after
 * how long, so a test can delay, reorder, duplicate or drop messages, deterministically from a
 * seed. Each endpoint can be taken down (publishes and subscribes fail, subscriptions are lost)
 * and brought back, like a Redis connection.
 */
export class MemoryHub {
  readonly endpoints = new Set<MemoryBus>();
  /** Delays (ms) of each copy delivered from `from` to `to`; [] drops it. Default: one, at once. */
  plan: (channel: string, message: Buffer, from: MemoryBus, to: MemoryBus) => number[] = () => [0];
  delivered = 0;
  /**
   * Keep each publisher's messages in order at each receiver, as Redis does for one connection
   * (copies and delays then only reorder messages of different publishers). Off: anything goes.
   */
  ordered = true;
  /** Per (publisher, receiver): deliveries run one after another (timers alone don't keep order). */
  private readonly chains = new Map<MemoryBus, Map<MemoryBus, Promise<void>>>();

  connect(): MemoryBus {
    const bus = new MemoryBus(this);
    this.endpoints.add(bus);
    return bus;
  }

  route(from: MemoryBus, channel: string, message: Buffer): void {
    for (const to of this.endpoints) {
      if (!to.channels.has(channel)) continue;
      for (const delay of this.plan(channel, message, from, to)) {
        const deliver = () => {
          if (!to.isUp || !to.channels.has(channel)) return;
          this.delivered++;
          to.deliver(channel, message);
        };
        if (this.ordered) {
          const byTo = this.chains.get(from) ?? new Map<MemoryBus, Promise<void>>();
          this.chains.set(from, byTo);
          const at = Date.now() + delay;
          const next = (byTo.get(to) ?? Promise.resolve())
            .then(() => wait(at - Date.now()))
            .then(deliver);
          byTo.set(to, next);
        } else if (delay <= 0) {
          queueMicrotask(deliver);
        } else {
          setTimeout(deliver, delay);
        }
      }
    }
  }
}

export class MemoryBus implements FanoutBus {
  readonly channels = new Set<string>();
  private handlers: ((channel: string, message: Buffer) => void)[] = [];
  private lost: (() => void)[] = [];
  private ready: (() => void)[] = [];
  isUp = true;
  /**
   * The publisher connection alone is down (Redis's two connections reconnect on their own
   * schedules): publishes fail, the bus is not `up`, subscriptions stay (M6).
   */
  publisherDown = false;
  published = 0;
  reconnects = 0;
  /** Messages this endpoint published, by channel (tests inspect them). */
  readonly sent: { channel: string; message: Buffer }[] = [];

  constructor(private readonly hub: MemoryHub) {}

  get up(): boolean {
    return this.isUp && !this.publisherDown;
  }

  async publish(channel: string, message: Buffer): Promise<void> {
    if (!this.isUp || this.publisherDown) throw new Error('bus down');
    this.published++;
    this.sent.push({ channel, message });
    this.hub.route(this, channel, message);
  }

  async subscribe(channel: string): Promise<void> {
    if (!this.isUp) throw new Error('bus down');
    this.channels.add(channel);
  }

  async unsubscribe(channel: string): Promise<void> {
    this.channels.delete(channel);
  }

  async subscribers(channel: string): Promise<number> {
    if (!this.isUp) throw new Error('bus down');
    let n = 0;
    for (const e of this.hub.endpoints) if (e.isUp && e.channels.has(channel)) n++;
    return n;
  }

  onMessage(handler: (channel: string, message: Buffer) => void): void {
    this.handlers.push(handler);
  }

  onLost(handler: () => void): void {
    this.lost.push(handler);
  }

  onReady(handler: () => void): void {
    this.ready.push(handler);
  }

  deliver(channel: string, message: Buffer): void {
    for (const h of this.handlers) h(channel, message);
  }

  /** The connection drops: subscriptions are gone (as with Redis). */
  down(): void {
    if (!this.isUp) return;
    this.isUp = false;
    this.channels.clear();
    for (const h of this.lost) h();
  }

  reconnect(): void {
    this.reconnects++;
    this.down();
    setTimeout(() => this.restore(), 0);
  }

  /** Subscriptions vanish while the connection looks fine (no lost event): a silent loss. */
  dropSilently(channel?: string): void {
    if (channel === undefined) this.channels.clear();
    else this.channels.delete(channel);
  }

  /** The connection is back, with no subscriptions. */
  restore(): void {
    if (this.isUp) return;
    this.isUp = true;
    for (const h of this.ready) h();
  }

  async close(): Promise<void> {
    this.isUp = false;
    this.channels.clear();
    this.hub.endpoints.delete(this);
  }
}

function wait(ms: number): Promise<void> | undefined {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : undefined;
}
