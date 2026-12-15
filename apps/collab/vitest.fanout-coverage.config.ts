import { defineConfig, mergeConfig } from 'vitest/config';
import base from './vitest.config.js';

/**
 * Coverage gate for the security-sensitive fan-out modules only (Phase 5; owner decision
 * 2026-12-15): 100 % of statements, branches, functions and lines of `src/fanout/`, measured with
 * V8 while running their own tests. Nothing else in the application is held to this threshold.
 * Run with `pnpm --filter @syncspace/collab test:coverage:fanout` (CI does).
 */
export default mergeConfig(
  base,
  defineConfig({
    test: {
      include: ['test/fanout/**/*.test.ts'],
      coverage: {
        enabled: true,
        provider: 'v8',
        include: ['src/fanout/**/*.ts'],
        reporter: ['text', 'json-summary'],
        reportsDirectory: 'coverage/fanout',
        thresholds: { statements: 100, branches: 100, functions: 100, lines: 100 },
      },
    },
  }),
);
