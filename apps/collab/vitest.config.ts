import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // Resolve the shared package from source so tests don't depend on a prior build.
    alias: {
      '@syncspace/shared/editor': fileURLToPath(
        new URL('../../packages/shared/src/editor/index.ts', import.meta.url),
      ),
      '@syncspace/shared': fileURLToPath(
        new URL('../../packages/shared/src/index.ts', import.meta.url),
      ),
    },
  },
  // Integration tests need Postgres and Redis: vitest.integration.config.ts.
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['test/integration/**', '**/node_modules/**'],
    // RSA key generation in the JWT tests is slow under the whole repo's parallel test load.
    testTimeout: 30_000,
  },
});
