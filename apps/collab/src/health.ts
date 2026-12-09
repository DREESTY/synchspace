import { aggregateStatus, type HealthStatus, type ServiceHealth } from '@syncspace/shared';

export type HealthProbe = () => Promise<void>;

const PROBE_TIMEOUT_MS = 2_000;

async function runProbe(probe: HealthProbe): Promise<HealthStatus> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      probe(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), PROBE_TIMEOUT_MS);
      }),
    ]);
    return 'UP';
  } catch {
    return 'DOWN';
  } finally {
    clearTimeout(timer);
  }
}

/** Runs every dependency probe in parallel and aggregates the result. */
export async function checkHealth(probes: Record<string, HealthProbe>): Promise<ServiceHealth> {
  const names = Object.keys(probes);
  const results = await Promise.all(names.map((n) => runProbe(probes[n]!)));
  const checks = Object.fromEntries(names.map((n, i) => [n, results[i]!])) as Record<
    string,
    HealthStatus
  >;
  return {
    service: 'collab',
    status: aggregateStatus(checks),
    time: new Date().toISOString(),
    checks,
  };
}
