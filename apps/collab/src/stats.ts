import {
  monitorEventLoopDelay,
  performance,
  type EventLoopUtilization,
  type IntervalHistogram,
} from 'node:perf_hooks';

/** A summary of recent samples, for `/metrics` (Phase 5 M5). */
export interface SampleSummary {
  count: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

/**
 * The most recent samples of a duration (milliseconds), bounded: nearest-rank percentiles over
 * the last `capacity` samples (a window that can span older activity), the count and maximum over
 * all of them. Constant memory; sorting (native, numeric) happens only when `/metrics` is read.
 */
export class Samples {
  private readonly ring: Float64Array;
  private next = 0;
  private filled = 0;
  private total = 0;
  private highest = Number.NEGATIVE_INFINITY;

  constructor(capacity = 2048) {
    this.ring = new Float64Array(capacity);
  }

  add(ms: number): void {
    this.ring[this.next] = ms;
    this.next = (this.next + 1) % this.ring.length;
    if (this.filled < this.ring.length) this.filled++;
    this.total++;
    if (ms > this.highest) this.highest = ms;
  }

  summary(): SampleSummary {
    const sorted = Float64Array.from(this.ring.subarray(0, this.filled)).sort();
    const at = (q: number) =>
      sorted.length ? round(sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)]!) : 0;
    return {
      count: this.total,
      p50: at(0.5),
      p95: at(0.95),
      p99: at(0.99),
      max: this.total ? round(this.highest) : 0,
    };
  }
}

function round(ms: number): number {
  return Math.round(ms * 100) / 100;
}

let loopDelay: IntervalHistogram | undefined;
let lastUtilization: EventLoopUtilization | undefined;

/**
 * Process figures for `/metrics`: memory (MiB) and CPU time since start (ms); event-loop delay
 * (ms) and utilization (busy share) **since the previous read**, so a scrape shows recent
 * behaviour. The delay histogram samples every 10 ms, so an idle process reads about the timer
 * resolution (≈ 10 ms on Linux, ≈ 15 ms on Windows): that is the floor of the delay figures.
 * The monitor starts on the first call.
 */
export function processStats(): Record<string, unknown> {
  if (!loopDelay) {
    loopDelay = monitorEventLoopDelay({ resolution: 10 });
    loopDelay.enable();
  }
  const utilization = performance.eventLoopUtilization(lastUtilization);
  lastUtilization = performance.eventLoopUtilization();
  const mem = process.memoryUsage();
  const cpu = process.cpuUsage();
  const mib = (b: number) => Math.round((b / 1_048_576) * 10) / 10;
  const ms = (ns: number) => (Number.isFinite(ns) ? Math.round(ns / 10_000) / 100 : 0);
  const delay = {
    p50: ms(loopDelay.percentile(50)),
    p99: ms(loopDelay.percentile(99)),
    max: ms(loopDelay.max),
  };
  loopDelay.reset();
  return {
    rssMiB: mib(mem.rss),
    heapUsedMiB: mib(mem.heapUsed),
    externalMiB: mib(mem.external),
    cpuUserMs: Math.round(cpu.user / 1000),
    cpuSystemMs: Math.round(cpu.system / 1000),
    uptimeS: Math.round(process.uptime()),
    eventLoopDelayMs: delay,
    eventLoopUtilization: Math.round(utilization.utilization * 1000) / 1000,
  };
}
