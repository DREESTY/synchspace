import { Redis } from 'ioredis';
import { REDIS_URL } from '../test/support/db.js';
import { TestRevocationPublisher } from '../test/support/revocation-signing.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { admin } from '../test/support/db.js';
import {
  busyDocument,
  catchUpFlood,
  scale,
  concurrentDocuments,
  instanceFailure,
  instanceKillAtLoad,
  largeDocument,
  largeUpdates,
  longSession,
  makeCtx,
  presence,
  PROFILES,
  reconnectStorm,
  redisInterruption,
  redisRecovery,
  redisLatency,
  type Result,
  writersOnOneDocument,
} from './scenarios.js';

/**
 * Runs the collaboration load harness (Phase 5 M5):
 *
 *   npx tsx load/run.ts [smoke|full] [scenario ...]
 *
 * Needs the local infrastructure (`pnpm infra:up`, a migrated database). Results go to stdout and
 * to `load/results/<profile>-<time>.json` (not committed). These are local measurements on one
 * machine, not production capacity.
 */

export const SCENARIOS: Record<string, (ctx: ReturnType<typeof makeCtx>) => Promise<Result>> = {
  redis: redisLatency,
  'docs-1': (c) => concurrentDocuments(c, 1),
  'docs-2': (c) => concurrentDocuments(c, 2),
  'docs-3': (c) => concurrentDocuments(c, 3),
  writers: (c) => writersOnOneDocument(c, false),
  bursty: (c) => writersOnOneDocument(c, true),
  'large-doc': largeDocument,
  'large-updates': largeUpdates,
  presence,
  storm: reconnectStorm,
  'redis-outage': redisInterruption,
  'instance-kill': (c) => instanceFailure(c, 'immediate'),
  'instance-kill-client': (c) => instanceFailure(c, 'client'),
  'redis-recovery': redisRecovery,
  'kill-at-load': (c) => instanceKillAtLoad(c, 'immediate'),
  'kill-at-load-client': (c) => instanceKillAtLoad(c, 'client'),
  'catchup-flood': catchUpFlood,
  scale,
  'busy-doc': busyDocument,
  long: longSession,
};

export async function runProfile(
  profileName: string,
  only: string[] = [],
  log: (line: string) => void = console.log,
): Promise<Record<string, Result>> {
  const profile = PROFILES[profileName];
  if (!profile) throw new Error(`unknown profile ${profileName}`);
  const ctx = makeCtx(profile);
  await ctx.backend.start();
  // The backend's signed revocation heartbeat, once a second (production: RevocationHeartbeat).
  // Without it collab trusts no lease: every write more than 3 s after the last check waits for
  // a backend authorization (the degraded mode), which is not what production measures.
  const pub = new Redis(REDIS_URL);
  const revocation = new TestRevocationPublisher(pub);
  const heartbeat = setInterval(() => void revocation.heartbeat().catch(() => {}), 1_000);
  await revocation.heartbeat();
  const results: Record<string, Result> = {};
  try {
    for (const [name, scenario] of Object.entries(SCENARIOS)) {
      if (only.length && !only.includes(name)) continue;
      if (name === 'instance-kill' && profile.mode !== 'process') continue; // needs real processes
      const t0 = Date.now();
      log(`▶ ${name}`);
      try {
        results[name] = await scenario(ctx);
      } catch (e) {
        results[name] = { error: (e as Error).message };
      }
      log(
        `  ${name} (${Math.round((Date.now() - t0) / 1000)} s): ${JSON.stringify(results[name])}`,
      );
    }
  } finally {
    clearInterval(heartbeat);
    await pub.quit();
    await ctx.backend.stop();
  }
  return results;
}

async function main(): Promise<void> {
  const [profileName = 'smoke', ...only] = process.argv.slice(2);
  const machine = {
    platform: `${os.type()} ${os.release()}`,
    cpu: os.cpus()[0]?.model,
    cores: os.cpus().length,
    memoryGiB: Math.round(os.totalmem() / 2 ** 30),
    node: process.version,
  };
  console.log(`profile ${profileName}; machine ${JSON.stringify(machine)}`);
  const results = await runProfile(profileName, only);
  const dir = fileURLToPath(new URL('./results/', import.meta.url));
  mkdirSync(dir, { recursive: true });
  const file = `${dir}${profileName}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  writeFileSync(
    file,
    JSON.stringify(
      { profile: profileName, machine, at: new Date().toISOString(), results },
      null,
      2,
    ),
  );
  console.log(`saved ${file}`);
  await admin.end();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then(
    () => process.exit(0),
    (e) => {
      console.error(e);
      process.exit(1);
    },
  );
}
