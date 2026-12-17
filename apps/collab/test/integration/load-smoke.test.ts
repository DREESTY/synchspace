import { describe, expect, it } from 'vitest';
import { runProfile } from '../../load/run.js';

/**
 * The load harness's CI smoke profile (Phase 5 M5): small numbers and generous limits, so it
 * checks that the harness and the multi-instance paths work under concurrent load, not
 * performance. The local baseline (`npx tsx load/run.ts full`) is recorded in the docs.
 */
describe('load harness, smoke profile (M5)', () => {
  it('concurrent documents, writers, presence, a reconnect storm and a Redis outage: all converge, nothing lost', async () => {
    const r = await runProfile(
      'smoke',
      ['docs-2', 'bursty', 'presence', 'storm', 'redis-outage'],
      () => {},
    );
    for (const [name, result] of Object.entries(r)) {
      expect(result, name).not.toHaveProperty('error');
    }
    type Prop = { p99: number; count: number; expected: number; missing: number };
    const docs = r['docs-2'] as { converged: boolean; propagationMs: Prop };
    expect(docs.converged).toBe(true);
    expect(docs.propagationMs.count).toBeGreaterThan(0);
    expect(docs.propagationMs.missing).toBe(0); // every token seen by every other client
    expect(docs.propagationMs.p99).toBeLessThan(2_000);
    const bursty = r.bursty as { converged: boolean; propagationMs: Prop };
    expect(bursty.converged).toBe(true);
    expect(bursty.propagationMs.missing).toBe(0);
    const presence = r.presence as { propagationMs: { p99: number } };
    expect(presence.propagationMs.p99).toBeLessThan(2_000);
    const storm = r.storm as { clients: number; failures: number; resyncedMs: { count: number } };
    expect(storm.failures).toBe(0);
    expect(storm.resyncedMs.count).toBe(storm.clients);
    const outage = r['redis-outage'] as {
      converged: boolean;
      missingFromDatabase: number;
      convergedAfterRestoreMs: number;
      resubscribes: number;
    };
    expect(outage.resubscribes).toBeGreaterThan(0); // the outage happened and was recovered from
    expect(outage.converged).toBe(true);
    expect(outage.missingFromDatabase).toBe(0);
    expect(outage.convergedAfterRestoreMs).toBeLessThan(15_000);
  }, 180_000);
});
