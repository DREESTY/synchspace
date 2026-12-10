import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const COMPOSE = fileURLToPath(new URL('../../infra/docker-compose.yml', import.meta.url));

function compose(...args: string[]): string {
  return execFileSync('docker', ['compose', '-f', COMPOSE, ...args], { encoding: 'utf8' });
}

/**
 * Every browser and API request reaches the backend from the same local proxy address, so the
 * per-IP limits would leak between tests. Clears the limiter's counters in the *test* Redis.
 */
export function clearRateLimits(): void {
  compose(
    'exec',
    '-T',
    'redis',
    'redis-cli',
    'EVAL',
    "for _,k in ipairs(redis.call('KEYS','rl:*')) do redis.call('DEL',k) end return 0",
    '0',
  );
}

/**
 * Runs one SQL statement in the test database and returns psql's unaligned output. Only for
 * states the product cannot reach quickly on its own (an invitation or session that is days
 * old); never to fake a result the API would compute.
 */
export function sql(statement: string): string {
  return compose(
    'exec',
    '-T',
    'postgres',
    'psql',
    '-U',
    'postgres',
    '-d',
    'syncspace',
    '-v',
    'ON_ERROR_STOP=1',
    '-tAc',
    statement,
  ).trim();
}

/** Recent logs of the docker services (attached to failed tests). */
export function serviceLogs(lines = 200): string {
  try {
    return compose('logs', '--no-color', `--tail=${lines}`);
  } catch (e) {
    return `could not read service logs: ${String(e)}`;
  }
}
