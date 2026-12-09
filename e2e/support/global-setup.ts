import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * Every browser request reaches the backend from the same local proxy address, so per-IP rate
 * limits would leak between runs. Clear the limiter's counters in the *test* Redis before a run.
 */
export default function globalSetup(): void {
  const compose = fileURLToPath(new URL('../../infra/docker-compose.yml', import.meta.url));
  execFileSync(
    'docker',
    [
      'compose',
      '-f',
      compose,
      'exec',
      '-T',
      'redis',
      'redis-cli',
      'EVAL',
      "for _,k in ipairs(redis.call('KEYS','rl:*')) do redis.call('DEL',k) end return 0",
      '0',
    ],
    { stdio: 'inherit' },
  );
}
