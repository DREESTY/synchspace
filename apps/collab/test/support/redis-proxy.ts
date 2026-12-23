import net from 'node:net';

type Mode = 'open' | 'blackhole' | 'cut' | 'mute-subscribers';

/**
 * A TCP proxy between the collab server and Redis, so a test decides exactly when the revocation
 * channel breaks and how:
 * - `blackhole()`: connections stay open but nothing passes either way (a half-open connection:
 *   the client still believes it is subscribed, nothing tells it otherwise);
 * - `cut()`: every connection is closed and new ones are refused (Redis down);
 * - `muteSubscribers()`: connections named `*-sub` (ioredis sends `CLIENT SETNAME`) receive
 *   nothing; everything else flows. Their subscriptions are silently useless: a silent loss;
 * - `strand()`: the connections open now go dead as in a blackhole, for good, while new ones work
 *   (a peer or NAT that forgot them): only the client replacing them helps;
 * - `restore()`: traffic flows again (connections that were blackholed are closed first, since
 *   bytes were dropped mid-stream; the client reconnects and re-subscribes).
 */
export class RedisProxy {
  private server: net.Server | undefined;
  private mode: Mode = 'open';
  private readonly pairs = new Set<[net.Socket, net.Socket]>();
  /** Connections that pass nothing any more, whatever the mode. */
  private readonly stranded = new WeakSet<net.Socket>();
  private readonly subscribers = new WeakSet<net.Socket>();
  port = 0;

  constructor(
    private readonly upstreamHost = '127.0.0.1',
    private readonly upstreamPort = 6379,
  ) {}

  get url(): string {
    return `redis://127.0.0.1:${this.port}`;
  }

  /** Connections open through the proxy now (M6: an instance must never hold duplicates). */
  get connections(): number {
    return this.pairs.size;
  }

  /** Whether traffic is cut (`cut()`), for tests sampling health against the outage. */
  get isCut(): boolean {
    return this.mode === 'cut';
  }

  async start(): Promise<void> {
    this.server = net.createServer((client) => this.accept(client));
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.port = (this.server.address() as net.AddressInfo).port;
  }

  private accept(client: net.Socket): void {
    if (this.mode === 'cut') {
      client.destroy();
      return;
    }
    const upstream = net.connect(this.upstreamPort, this.upstreamHost);
    const pair: [net.Socket, net.Socket] = [client, upstream];
    this.pairs.add(pair);
    let subscriber = false;
    client.on('data', (chunk: Buffer) => {
      if (chunk.includes('-sub')) {
        subscriber = true; // its CLIENT SETNAME
        this.subscribers.add(client);
      }
      if (this.stranded.has(client)) return;
      if (this.mode === 'open' || this.mode === 'mute-subscribers') upstream.write(chunk);
    });
    upstream.on('data', (chunk: Buffer) => {
      if (this.stranded.has(client)) return;
      if (this.mode === 'open' || (this.mode === 'mute-subscribers' && !subscriber)) {
        client.write(chunk);
      }
    });
    const close = () => {
      this.pairs.delete(pair);
      client.destroy();
      upstream.destroy();
    };
    client.on('close', close);
    upstream.on('close', close);
    client.on('error', close);
    upstream.on('error', close);
  }

  muteSubscribers(): void {
    this.mode = 'mute-subscribers';
  }

  blackhole(): void {
    this.mode = 'blackhole';
  }

  strand(which: 'all' | 'subscribers' = 'all'): void {
    for (const [client] of this.pairs) {
      if (which === 'all' || this.subscribers.has(client)) this.stranded.add(client);
    }
  }

  cut(): void {
    this.mode = 'cut';
    this.dropAll();
  }

  restore(): void {
    if (this.mode === 'blackhole' || this.mode === 'mute-subscribers') this.dropAll();
    this.mode = 'open';
  }

  private dropAll(): void {
    for (const [a, b] of [...this.pairs]) {
      a.destroy();
      b.destroy();
    }
    this.pairs.clear();
  }

  async stop(): Promise<void> {
    this.dropAll();
    await new Promise<void>((resolve) =>
      this.server ? this.server.close(() => resolve()) : resolve(),
    );
  }
}
