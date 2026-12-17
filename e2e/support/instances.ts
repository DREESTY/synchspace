import { type ChildProcess, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { Browser, BrowserContext, Page, WebSocketRoute } from '@playwright/test';
import { RedisProxy } from '../../apps/collab/test/support/redis-proxy';
import { expect } from './fixtures';

/**
 * Several collaboration servers for one test (Phase 5 M7; plan §6): real `apps/collab` processes
 * (the built `dist/`, as `pnpm start` runs it) with Redis fan-out on, sharing the stack's backend,
 * Postgres and Redis. Each reaches Redis through a TCP proxy of the test's own, so a test can cut
 * Redis for the collaboration servers while the backend keeps its own connection.
 *
 * Browsers are pinned to an instance with `page.routeWebSocket`: the page's socket to
 * `ws://localhost:1234` (the address built into the web app) is bridged byte for byte to the
 * chosen instance. When that instance is gone, the page's next socket goes to the next one alive
 * (a load balancer's failover). No application change and no load balancer are involved.
 */

const COLLAB_DIR = fileURLToPath(new URL('../../apps/collab', import.meta.url));
const REDIS = new URL(process.env.REDIS_URL ?? 'redis://localhost:6379');

/** Every process any test started, ended if the test runner exits before a test's own cleanup. */
const running = new Set<ChildProcess>();
process.once('exit', () => {
  for (const p of running) p.kill('SIGKILL');
});

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

export interface InstanceHealth {
  status: string;
  fanout?: { state: string; peers: number };
}

export class CollabInstance {
  private proc: ChildProcess | undefined;
  /** Every process this instance has been (a restart is a new process). */
  readonly pids: number[] = [];

  constructor(
    readonly name: string,
    readonly port: number,
    private readonly redisUrl: string,
  ) {}

  get url(): string {
    return `ws://localhost:${this.port}`;
  }

  get pid(): number | undefined {
    return this.alive ? this.proc!.pid : undefined;
  }

  get alive(): boolean {
    return this.proc !== undefined && this.proc.exitCode === null && this.proc.signalCode === null;
  }

  async start(): Promise<void> {
    if (this.alive) throw new Error(`${this.name} is already running`);
    const proc = spawn(process.execPath, ['dist/index.js'], {
      cwd: COLLAB_DIR,
      env: {
        ...process.env,
        COLLAB_PORT: String(this.port),
        BACKEND_URL: 'http://localhost:8080',
        LOG_LEVEL: 'warn',
        REDIS_URL: this.redisUrl,
        COLLAB_FANOUT: 'on',
        COLLAB_INSTANCE_NAME: this.name,
      },
      stdio: 'ignore',
    });
    this.proc = proc;
    this.pids.push(proc.pid!);
    running.add(proc);
    proc.once('exit', () => running.delete(proc));
    await expect
      .poll(async () => (await this.health().catch(() => null))?.fanout?.state, {
        timeout: 30_000,
        message: `${this.name} started`,
      })
      .toBe('ok');
  }

  /** Ends the process at once, as a crash would (on Windows every signal does). */
  async kill(): Promise<void> {
    const p = this.proc;
    if (!p || !this.alive) return;
    const exited = new Promise((r) => p.once('exit', r));
    p.kill('SIGKILL');
    await exited;
  }

  async health(): Promise<InstanceHealth> {
    const r = await fetch(`http://localhost:${this.port}/health`);
    return (await r.json()) as InstanceHealth;
  }

  async metrics(): Promise<{ connections: number; documents: number; fanout: FanoutMetrics }> {
    const r = await fetch(`http://localhost:${this.port}/metrics`);
    if (!r.ok) throw new Error(`${this.name}: /metrics ${r.status}`);
    return (await r.json()) as { connections: number; documents: number; fanout: FanoutMetrics };
  }
}

export interface FanoutMetrics {
  received: number;
  rejected: Record<string, number>;
  busLost: number;
  resubscribes: number;
  [key: string]: unknown;
}

/** The instances of one test, the Redis proxy in front of them, and the pages pinned to them. */
export class Cluster {
  readonly instances: CollabInstance[] = [];
  /** Per page: the instance each of its sockets was bridged to, in order. */
  private readonly routed = new Map<Page, CollabInstance[]>();
  /** Per page: the instance its next socket goes to (then the others, when that one is down). */
  private readonly preferred = new Map<Page, CollabInstance>();
  private readonly contexts: BrowserContext[] = [];
  private readonly bridges = new Set<{ up: WebSocket; route: WebSocketRoute; page: Page }>();
  /** Sockets opened while held: bridged once released. */
  private held: (() => void)[] | undefined;

  private constructor(readonly redis: RedisProxy) {}

  static async create(count: number): Promise<Cluster> {
    const redis = new RedisProxy(REDIS.hostname, Number(REDIS.port || 6379));
    await redis.start();
    const cluster = new Cluster(redis);
    for (let i = 0; i < count; i++) {
      const instance = new CollabInstance(`collab-${i + 1}`, await freePort(), redis.url);
      cluster.instances.push(instance);
    }
    // One at a time: each must see the ones before it (fan-out peers), and Windows sometimes
    // refuses a burst of process starts.
    for (const instance of cluster.instances) await instance.start();
    await cluster.expectPeers();
    return cluster;
  }

  /** Every live instance's fan-out sees every other live one as a peer: distinct processes. */
  async expectPeers(): Promise<void> {
    const alive = this.instances.filter((i) => i.alive);
    await expect
      .poll(async () => Promise.all(alive.map(async (i) => (await i.health()).fanout?.peers)), {
        timeout: 20_000,
        message: 'instances see each other',
      })
      .toEqual(alive.map(() => alive.length - 1));
    const pids = alive.map((i) => i.pid);
    expect(new Set(pids).size).toBe(alive.length);
  }

  /**
   * Pins the page's collaboration sockets to `preferred`, then (when it is down) to the other
   * instances in order. Call before the page first opens the editor.
   */
  async pin(page: Page, preferred: CollabInstance): Promise<void> {
    this.preferred.set(page, preferred);
    this.routed.set(page, []);
    await page.routeWebSocket(/ws:\/\/localhost:1234/, (route) => {
      // What the page sends before the server side is open waits here (held, or connecting).
      const queued: (string | Buffer)[] = [];
      let up: WebSocket | undefined;
      let closed = false;
      route.onMessage((m) => (up?.readyState === WebSocket.OPEN ? up.send(m) : queued.push(m)));
      route.onClose(() => {
        closed = true;
        up?.close();
      });
      const connect = () => {
        if (closed) return;
        const first = this.preferred.get(page)!;
        const target = [first, ...this.instances.filter((i) => i !== first)].find((i) => i.alive);
        if (!target) return void route.close().catch(() => {});
        this.routed.get(page)!.push(target);
        const path = new URL(route.url()).pathname;
        const socket = new WebSocket(`${target.url}${path === '/' ? '' : path}`);
        up = socket;
        socket.binaryType = 'arraybuffer';
        const bridge = { up: socket, route, page };
        this.bridges.add(bridge);
        socket.onopen = () => queued.splice(0).forEach((m) => socket.send(m));
        socket.onmessage = (e) =>
          route.send(typeof e.data === 'string' ? e.data : Buffer.from(e.data as ArrayBuffer));
        socket.onclose = () => {
          this.bridges.delete(bridge);
          void route.close().catch(() => {});
        };
        socket.onerror = () => socket.close();
      };
      if (this.held) this.held.push(connect);
      else connect();
    });
  }

  /**
   * New sockets wait (open on the page's side, not yet bridged), as behind a slow load balancer,
   * until `release()`: a test decides when a page that lost its server gets a new one.
   */
  hold(): void {
    this.held ??= [];
  }

  release(): void {
    const waiting = this.held ?? [];
    this.held = undefined;
    for (const connect of waiting) connect();
  }

  /** Sockets waiting in `hold()`. */
  get waiting(): number {
    return this.held?.length ?? 0;
  }

  /** A person's browser (a context of its own) whose sockets go to `instance`; closed by `stop()`. */
  async newPage(browser: Browser, instance: CollabInstance): Promise<Page> {
    const context = await browser.newContext();
    this.contexts.push(context);
    const page = await context.newPage();
    await this.pin(page, instance);
    return page;
  }

  /**
   * The page's connection drops (a network blip: its server stays up) and its next socket goes to
   * `instance`, as a load balancer may send a reconnect elsewhere.
   */
  async move(page: Page, instance: CollabInstance): Promise<void> {
    this.preferred.set(page, instance);
    for (const b of [...this.bridges]) {
      if (b.page !== page) continue;
      b.up.close();
      await b.route.close().catch(() => {});
    }
  }

  /** The instance the page's latest socket went to. */
  instanceOf(page: Page): CollabInstance | undefined {
    return this.routed.get(page)?.at(-1);
  }

  /** How many sockets the page has opened, over its life (reconnects included). */
  socketsOf(page: Page): number {
    return this.routed.get(page)?.length ?? 0;
  }

  async stop(): Promise<void> {
    // Pages first, so nothing reconnects into instances on their way down.
    for (const c of this.contexts.splice(0)) await c.close().catch(() => {});
    this.release();
    for (const b of this.bridges) b.up.close();
    this.bridges.clear();
    for (const i of this.instances) await i.kill();
    await this.redis.stop();
  }
}
