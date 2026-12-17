import { Redis } from 'ioredis';
import { monitorEventLoopDelay, performance as perf } from 'node:perf_hooks';
import * as Y from 'yjs';
import { contentText, sleep, TestClient, waitFor } from '../test/support/client.js';
import { admin, fixture, newId, REDIS_URL } from '../test/support/db.js';
import type { FakeBackend } from '../test/support/fake-backend.js';
import { startCollab, type Started } from '../test/support/harness.js';
import { spawnCollab, type CollabProcess } from '../test/support/process.js';
import { RedisProxy } from '../test/support/redis-proxy.js';

/**
 * Building blocks of the collaboration load harness (Phase 5 M5). Everything here is local: real
 * collab servers (separate processes by default, so CPU and memory are per instance), the real
 * Postgres and Redis of `infra/docker-compose.yml`, real WebSocket clients, and the fake backend
 * of the integration tests (so backend CPU is not part of these figures; see the M5 report).
 */

/** The `/metrics` JSON of an instance, read field by field (harness code, not server types). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped JSON, every read guarded
export type Metrics = Record<string, any>;

export interface Percentiles {
  count: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

export function percentiles(samples: number[]): Percentiles {
  const s = [...samples].sort((a, b) => a - b);
  // Nearest rank: with few samples, p95 and p99 are the maximum.
  const at = (q: number) => (s.length ? round(s[Math.max(0, Math.ceil(q * s.length) - 1)]!) : 0);
  return { count: s.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: round(s.at(-1) ?? 0) };
}

export function round(n: number, digits = 1): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

// ---- instances ---------------------------------------------------------------------------------

export interface Instance {
  url: string;
  httpUrl: string;
  room: (workspaceId: string, documentId: string) => string;
  metrics(): Promise<Metrics>;
  /** Forced termination (process mode) or a graceful stop (in-process mode). */
  kill(): Promise<void>;
  proxy?: RedisProxy;
  /** The process's recent log lines (process mode). */
  output?: string[];
}

export type Mode = 'process' | 'inprocess';

export class Cluster {
  readonly instances: Instance[] = [];
  private readonly toStop: Array<() => Promise<void>> = [];

  constructor(
    private readonly backend: FakeBackend,
    private readonly mode: Mode,
    /** Settings every instance gets (the profile's timings), before each instance's own. */
    private readonly baseEnv: Record<string, string> = {},
  ) {}

  /** Starts an instance; `viaProxy`: its fan-out Redis goes through a proxy the test controls. */
  async add(env: Record<string, string> = {}, viaProxy = false): Promise<Instance> {
    let proxy: RedisProxy | undefined;
    if (viaProxy) {
      proxy = new RedisProxy('127.0.0.1', 6379);
      await proxy.start();
      env = { ...env, COLLAB_FANOUT_REDIS_URL: proxy.url };
      this.toStop.push(() => proxy!.stop());
    }
    env = { ...this.baseEnv, ...env };
    const instance = this.mode === 'process' ? await this.spawn(env) : await this.inProcess(env);
    if (proxy) instance.proxy = proxy;
    this.instances.push(instance);
    return instance;
  }

  private async spawn(env: Record<string, string>): Promise<Instance> {
    let p: CollabProcess | undefined;
    // Windows can refuse a new process for a moment after many (exit 0xC0000142, seen once in a
    // full run): retried, and reported on the console.
    for (let attempt = 1; !p; attempt++) {
      try {
        p = await spawnCollab(this.backend, { LOG_LEVEL: 'warn', ...env });
      } catch (e) {
        if (attempt >= 3 || !/exited early \(3221225794\)/.test((e as Error).message)) throw e;
        console.warn(`collab process failed to start (0xC0000142), retrying (${attempt})`);
        await sleep(3_000);
      }
    }
    const proc = p;
    this.toStop.push(() => proc.kill());
    return {
      url: proc.url,
      httpUrl: proc.httpUrl,
      room: proc.room,
      metrics: async () => (await fetch(`${proc.httpUrl}/metrics`)).json() as Promise<Metrics>,
      kill: () => proc.kill(),
      output: proc.output,
    };
  }

  private async inProcess(env: Record<string, string>): Promise<Instance> {
    const s: Started = await startCollab(
      this.backend,
      {
        COLLAB_FANOUT: 'on',
        COLLAB_FANOUT_REMOTE_STORE_DELAY_MS: '0',
        COLLAB_FANOUT_INITIAL_SYNC_MS: '1000',
        ...env,
      },
      { retryInitialMs: 100 },
    );
    this.toStop.push(() => s.stop());
    const httpUrl = s.url.replace('ws://', 'http://');
    return {
      url: s.url,
      httpUrl,
      room: s.room,
      metrics: async () => (await fetch(`${httpUrl}/metrics`)).json() as Promise<Metrics>,
      kill: () => s.stop(),
    };
  }

  async stop(): Promise<void> {
    for (const stop of this.toStop.splice(0).reverse()) await stop().catch(() => {});
  }
}

// ---- documents and clients ---------------------------------------------------------------------

export interface Doc {
  workspaceId: string;
  documentId: string;
}

/** A workspace, a document and its owner in the database, known to the fake backend. */
export async function newDoc(backend: FakeBackend): Promise<Doc> {
  const f = await fixture();
  backend.document(f.workspaceId, f.documentId);
  return { workspaceId: f.workspaceId, documentId: f.documentId };
}

export async function connect(
  backend: FakeBackend,
  instance: Instance,
  doc: Doc,
  userId = newId(),
): Promise<TestClient> {
  backend.setAccess(userId, doc.documentId, 'EDIT');
  const c = await TestClient.open(
    instance.url,
    instance.room(doc.workspaceId, doc.documentId),
    backend.token(userId),
  );
  if (c.state !== 'authenticated')
    throw new Error(`not authenticated: ${c.deniedReason ?? c.state}`);
  await waitFor(() => c.synced, 20_000, 'initial sync');
  return c;
}

/** Moves a client to another instance, keeping its document and unacknowledged edits (a reload). */
export async function reconnect(c: TestClient, instance: Instance, doc: Doc): Promise<TestClient> {
  await c.disconnect().catch(() => {});
  const next = new TestClient(
    instance.url,
    instance.room(doc.workspaceId, doc.documentId),
    c.token,
    c.doc,
    c.unacked,
  );
  try {
    await next.connect();
    // A refused handshake fails at once, with the server's reason (M6), not after the timeout.
    if (next.state === 'denied') throw new Error(`denied: ${next.deniedReason}`);
    await waitFor(() => next.synced, 30_000, 'synced after reconnecting');
  } catch (e) {
    await next.disconnect().catch(() => {});
    throw e;
  }
  return next;
}

// ---- propagation latency -----------------------------------------------------------------------

const TOKEN = /\[(\d+)\.(\d+)\]/g;

/**
 * Edit propagation, end to end: a writer types a token `[writer.seq]`; every other client of the
 * document records how long it took to see it (its own document's update event). All clients
 * run in this process, so one clock times both ends.
 */
export class Propagation {
  private readonly sentAt = new Map<string, number>();
  readonly samples: number[] = [];
  private writers = 0;
  private expected = 0;
  /** Edits not acknowledged yet: acknowledgement latency is edit → `persisted` covering it. */
  private pendingAcks: Array<{ c: TestClient; update: Uint8Array; t0: number }> = [];
  readonly ackSamples: number[] = [];
  private ackTimer: NodeJS.Timeout | undefined;

  /** A writer whose document has `receivers` other watched clients. */
  writer(c: TestClient, receivers: number): (n: number) => void {
    const id = ++this.writers;
    return (seq: number) => {
      const key = `${id}.${seq}`;
      this.sentAt.set(key, performance.now());
      this.expected += receivers;
      const t0 = performance.now();
      c.type(`[${key}]`, 0);
      const update = c.unacked.at(-1);
      if (update) this.pendingAcks.push({ c, update, t0 });
      // Checked every 20 ms (acknowledgements take hundreds of milliseconds: debounce 500 ms).
      this.ackTimer ??= setInterval(() => this.checkAcks(), 20);
    };
  }

  private checkAcks(): void {
    const now = performance.now();
    this.pendingAcks = this.pendingAcks.filter((p) => {
      // A reconnect replaces the client but carries its unacknowledged updates over.
      if (p.c.unacked.includes(p.update)) return true;
      this.ackSamples.push(now - p.t0);
      return false;
    });
  }

  /** Follows a client that replaced `old` (a reconnect), for acknowledgements. */
  moved(old: TestClient, next: TestClient): void {
    for (const p of this.pendingAcks) if (p.c === old) p.c = next;
  }

  /** Acknowledgement latency (edit → `persisted`), and edits never acknowledged so far. */
  acks(): Percentiles & { unacknowledged: number } {
    this.checkAcks();
    clearInterval(this.ackTimer);
    this.ackTimer = undefined;
    return { ...percentiles(this.ackSamples), unacknowledged: this.pendingAcks.length };
  }

  /** Percentiles, with how many observations were expected and how many never came. */
  report(): Percentiles & { expected: number; missing: number } {
    return {
      ...percentiles(this.samples),
      expected: this.expected,
      missing: this.expected - this.samples.length,
    };
  }

  /** Watches a client's shared text (the document must be seeded first). */
  watch(c: TestClient): void {
    contentText(c.doc).observe((event, tr) => {
      if (tr.local) return; // own edits
      const now = performance.now();
      for (const d of event.delta) {
        if (typeof d.insert !== 'string') continue;
        for (const m of d.insert.matchAll(TOKEN)) {
          const t0 = this.sentAt.get(`${m[1]}.${m[2]}`);
          if (t0 !== undefined) this.samples.push(now - t0);
        }
      }
    });
  }
}

/** Seeds a document's shared text through one client and waits until every client has it. */
export async function seed(clients: TestClient[], text = 'seed '): Promise<void> {
  clients[0]!.type(text, 0);
  for (const c of clients) await c.waitText(text, 20_000);
}

// ---- sampling the instances --------------------------------------------------------------------

export interface InstanceUsage {
  cpuPercent: number;
  rssMaxMiB: number;
  heapMaxMiB: number;
  /** Worst one-second window's p99 and the maximum (each `/metrics` read covers one window). */
  eventLoopDelayP99MsWorstSecond: number;
  eventLoopDelayMaxMs: number;
  eventLoopUtilizationMean: number;
}

export interface Usage {
  instances: InstanceUsage[];
  /**
   * In-process mode, every instance and the harness share one process: the figures are the
   * process's, not an instance's.
   */
  sharedProcess: boolean;
  /** The harness's own event loop (clients run there): high values inflate latencies. */
  harness: { eventLoopDelayP99Ms: number; eventLoopUtilization: number };
}

/** Samples every instance's `/metrics` once a second while a workload runs. */
export class Sampler {
  private timer: NodeJS.Timeout | undefined;
  private readonly first = new Map<Instance, { cpu: number; at: number }>();
  private readonly last = new Map<Instance, { cpu: number; at: number }>();
  private readonly rss = new Map<Instance, number>();
  private readonly heap = new Map<Instance, number>();
  private readonly eldP99 = new Map<Instance, number>();
  private readonly eldMax = new Map<Instance, number>();
  private readonly elu = new Map<Instance, number[]>();
  private readonly harnessDelay = monitorEventLoopDelay({ resolution: 10 });
  private harnessElu = perf.eventLoopUtilization();
  readonly rssSeries: number[][] = [];

  constructor(
    private readonly instances: Instance[],
    private readonly sharedProcess = false,
  ) {}

  async start(): Promise<void> {
    await this.sample(true);
    this.harnessDelay.enable();
    this.harnessElu = perf.eventLoopUtilization();
    this.timer = setInterval(() => void this.sample(false), 1_000);
  }

  private async sample(first: boolean): Promise<void> {
    const row: number[] = [];
    for (const i of this.instances) {
      try {
        const m = await i.metrics();
        const pr = m.process;
        const cpu = (pr.cpuUserMs as number) + (pr.cpuSystemMs as number);
        const at = performance.now();
        if (!this.first.has(i)) this.first.set(i, { cpu, at });
        this.last.set(i, { cpu, at });
        this.rss.set(i, Math.max(this.rss.get(i) ?? 0, pr.rssMiB as number));
        this.heap.set(i, Math.max(this.heap.get(i) ?? 0, pr.heapUsedMiB as number));
        if (!first) {
          // The first read only opens the window (it covers the time before the workload).
          this.eldP99.set(i, Math.max(this.eldP99.get(i) ?? 0, pr.eventLoopDelayMs.p99 as number));
          this.eldMax.set(i, Math.max(this.eldMax.get(i) ?? 0, pr.eventLoopDelayMs.max as number));
          const list = this.elu.get(i) ?? [];
          list.push(pr.eventLoopUtilization as number);
          this.elu.set(i, list);
        }
        row.push(pr.rssMiB as number);
      } catch {
        row.push(Number.NaN); // killed, or busy beyond the fetch
      }
    }
    this.rssSeries.push(row);
  }

  async stop(): Promise<Usage> {
    clearInterval(this.timer);
    await this.sample(false);
    this.harnessDelay.disable();
    const harnessElu = perf.eventLoopUtilization(this.harnessElu);
    const instances: InstanceUsage[] = [];
    for (const i of this.instances) {
      const a = this.first.get(i);
      const b = this.last.get(i);
      const elu = this.elu.get(i) ?? [];
      instances.push({
        cpuPercent: a && b && b.at > a.at ? round(((b.cpu - a.cpu) / (b.at - a.at)) * 100) : 0,
        rssMaxMiB: this.rss.get(i) ?? 0,
        heapMaxMiB: this.heap.get(i) ?? 0,
        eventLoopDelayP99MsWorstSecond: this.eldP99.get(i) ?? 0,
        eventLoopDelayMaxMs: this.eldMax.get(i) ?? 0,
        eventLoopUtilizationMean: elu.length
          ? round(elu.reduce((x, y) => x + y, 0) / elu.length, 3)
          : 0,
      });
    }
    return {
      instances,
      sharedProcess: this.sharedProcess,
      harness: {
        eventLoopDelayP99Ms: round(this.harnessDelay.percentile(99) / 1e6),
        eventLoopUtilization: round(harnessElu.utilization, 3),
      },
    };
  }
}

/**
 * Polls `check` on every turn of the event loop (not a 10 ms timer, whose granularity is about
 * 15 ms on Windows): for latencies of a few milliseconds. Costs CPU while waiting.
 */
export async function waitTight(
  check: () => boolean,
  timeoutMs: number,
  what: string,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!check()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setImmediate(r));
  }
}

/** Sums numeric fan-out and persistence counters over instances (after minus before). */
export function counterDelta(
  before: Metrics[],
  after: Metrics[],
  pick: (m: Metrics) => number,
): number {
  let total = 0;
  for (let i = 0; i < after.length; i++)
    total += pick(after[i]!) - (before[i] ? pick(before[i]!) : 0);
  return total;
}

export async function allMetrics(instances: Instance[]): Promise<Metrics[]> {
  return Promise.all(instances.map((i) => i.metrics().catch(() => ({}))));
}

// ---- database ----------------------------------------------------------------------------------

export interface StorageStats {
  logRows: number;
  logBytes: number;
  snapshots: number;
  snapshotBytes: number;
}

export async function storage(docs: Doc[]): Promise<StorageStats> {
  const ids = docs.map((d) => d.documentId);
  const log = await admin.query<{ n: string; b: string | null }>(
    'SELECT count(*) AS n, sum(octet_length("update")) AS b FROM document_updates WHERE document_id = ANY($1)',
    [ids],
  );
  const snap = await admin.query<{ n: string; b: string | null }>(
    'SELECT count(*) AS n, sum(octet_length(state)) AS b FROM document_snapshots WHERE document_id = ANY($1)',
    [ids],
  );
  return {
    logRows: Number(log.rows[0]!.n),
    logBytes: Number(log.rows[0]!.b ?? 0),
    snapshots: Number(snap.rows[0]!.n),
    snapshotBytes: Number(snap.rows[0]!.b ?? 0),
  };
}

/** The stored text of a document (snapshot and log merged), for "nothing acknowledged lost". */
export async function storedState(documentId: string): Promise<Y.Doc> {
  const snap = await admin.query<{ state: Buffer }>(
    'SELECT state FROM document_snapshots WHERE document_id = $1',
    [documentId],
  );
  const rows = await admin.query<{ update: Buffer }>(
    'SELECT "update" FROM document_updates WHERE document_id = $1 ORDER BY seq',
    [documentId],
  );
  const d = new Y.Doc();
  if (snap.rows[0]) Y.applyUpdate(d, snap.rows[0].state);
  for (const r of rows.rows) Y.applyUpdate(d, r.update);
  return d;
}

// ---- Redis -------------------------------------------------------------------------------------

/**
 * Redis server usage over a workload: CPU (from `INFO cpu`, the server's own accounting), commands
 * and network bytes per second (`INFO stats`).
 */
export class RedisUsage {
  private readonly redis = new Redis(REDIS_URL);
  private start: { info: Record<string, number>; at: number } | undefined;

  private async info(): Promise<Record<string, number>> {
    const text = (await this.redis.info('cpu')) + (await this.redis.info('stats'));
    const out: Record<string, number> = {};
    for (const line of text.split('\r\n')) {
      const [k, v] = line.split(':');
      if (k && v !== undefined && !Number.isNaN(Number(v))) out[k] = Number(v);
    }
    return out;
  }

  async begin(): Promise<void> {
    this.start = { info: await this.info(), at: performance.now() };
  }

  async end(): Promise<Record<string, number>> {
    const a = this.start!;
    const b = await this.info();
    const seconds = (performance.now() - a.at) / 1000;
    const d = (k: string) => (b[k] ?? 0) - (a.info[k] ?? 0);
    await this.redis.quit();
    return {
      cpuPercent: round(((d('used_cpu_sys') + d('used_cpu_user')) / seconds) * 100),
      commandsPerSecond: round(d('total_commands_processed') / seconds),
      netInKiBPerSecond: round(d('total_net_input_bytes') / 1024 / seconds),
      netOutKiBPerSecond: round(d('total_net_output_bytes') / 1024 / seconds),
    };
  }
}

/** Raw Redis publish→subscribe latency on this machine (no collab code involved). */
export async function redisRoundTrip(messages: number, size = 200): Promise<Percentiles> {
  const pub = new Redis(REDIS_URL);
  const sub = new Redis(REDIS_URL);
  const channel = `syncspace:load:rtt:${newId()}`;
  const samples: number[] = [];
  await sub.subscribe(channel);
  const payload = 'x'.repeat(size);
  let pending: { resolve: () => void; t0: number } | undefined;
  sub.on('message', () => {
    if (!pending) return;
    samples.push(performance.now() - pending.t0);
    pending.resolve();
    pending = undefined;
  });
  for (let i = 0; i < messages; i++) {
    await new Promise<void>((resolve) => {
      pending = { resolve, t0: performance.now() };
      void pub.publish(channel, payload);
    });
  }
  await sub.quit();
  await pub.quit();
  return percentiles(samples);
}

export { sleep, waitFor, TestClient };
