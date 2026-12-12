import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * Integration tests: the real collab app against the real, migrated Postgres (as syncspace_collab)
 * and Redis. Needs `pnpm infra:up` and a migrated database (the backend migrates on start).
 * Run with `pnpm --filter @syncspace/collab test:integration`.
 */
export default defineConfig({
  resolve: {
    alias: {
      '@syncspace/shared/editor': fileURLToPath(
        new URL('../../packages/shared/src/editor/index.ts', import.meta.url),
      ),
      '@syncspace/shared': fileURLToPath(
        new URL('../../packages/shared/src/index.ts', import.meta.url),
      ),
    },
  },
  test: {
    include: ['test/integration/**/*.test.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
