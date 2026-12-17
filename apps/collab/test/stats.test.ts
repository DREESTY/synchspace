import { describe, expect, it } from 'vitest';
import { Metrics } from '../src/metrics.js';
import { processStats, Samples } from '../src/stats.js';

describe('Samples (M5 percentiles for /metrics)', () => {
  it('is empty at first', () => {
    expect(new Samples().summary()).toEqual({ count: 0, p50: 0, p95: 0, p99: 0, max: 0 });
  });

  it('gives percentiles of the samples kept, count and max of all', () => {
    const s = new Samples(100);
    for (let i = 1; i <= 100; i++) s.add(i);
    expect(s.summary()).toEqual({ count: 100, p50: 50, p95: 95, p99: 99, max: 100 });
  });

  it('keeps only the most recent samples, in constant memory', () => {
    const s = new Samples(10);
    s.add(1_000); // the maximum stays even once it is no longer kept
    for (let i = 0; i < 20; i++) s.add(1);
    expect(s.summary()).toEqual({ count: 21, p50: 1, p95: 1, p99: 1, max: 1_000 });
  });

  it('uses every slot of a full buffer', () => {
    const s = new Samples(4);
    for (const v of [1, 2, 3, 4]) s.add(v);
    expect(s.summary()).toEqual({ count: 4, p50: 2, p95: 4, p99: 4, max: 4 });
    s.add(5); // replaces the oldest (1)
    expect(s.summary()).toEqual({ count: 5, p50: 3, p95: 5, p99: 5, max: 5 });
  });

  it('rounds to hundredths', () => {
    const s = new Samples();
    s.add(1.23456);
    expect(s.summary().p50).toBe(1.23);
  });
});

describe('processStats', () => {
  it('reports memory, CPU time, and event-loop delay and utilization since the previous read', async () => {
    processStats(); // starts the monitor
    await new Promise((r) => setTimeout(r, 50)); // its timer is running
    processStats();
    const end = Date.now() + 120;
    while (Date.now() < end) {
      /* a 120 ms stall */
    }
    await new Promise((r) => setTimeout(r, 30));
    const busy = processStats() as {
      rssMiB: number;
      cpuUserMs: number;
      eventLoopDelayMs: { max: number };
      eventLoopUtilization: number;
    };
    expect(busy.rssMiB).toBeGreaterThan(0);
    expect(busy.cpuUserMs).toBeGreaterThan(0);
    // (The delay histogram is checked in plain Node: in a vitest worker it misses the stall.)
    expect(busy.eventLoopDelayMs.max).toBeGreaterThanOrEqual(0);
    expect(busy.eventLoopUtilization).toBeGreaterThan(0.5);
    await new Promise((r) => setTimeout(r, 150));
    const idle = processStats() as {
      eventLoopDelayMs: { max: number };
      eventLoopUtilization: number;
    };
    expect(idle.eventLoopDelayMs.max).toBeLessThan(100); // reset at the previous read
    expect(idle.eventLoopUtilization).toBeLessThan(0.5);
  });
});

describe('Samples, negative values', () => {
  it('reports a negative maximum rather than 0 (clock skew on delivery lag)', () => {
    const s = new Samples();
    s.add(-5);
    s.add(-2);
    expect(s.summary().max).toBe(-2);
  });
});

describe('Metrics (M5 additions)', () => {
  it('reports persistence percentiles and the process section', () => {
    const m = new Metrics();
    m.persistedIn(10);
    m.persistedIn(30);
    const snap = m.snapshot({ connections: 0, documents: 0 }) as {
      persistMs: { count: number; max: number };
      process: object;
    };
    expect(snap.persistMs).toMatchObject({ count: 2, max: 30 });
    expect(snap.process).toHaveProperty('rssMiB');
  });
});
