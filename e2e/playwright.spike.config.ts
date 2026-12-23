import { defineConfig } from '@playwright/test';

/**
 * Phase 6 M0 IndexedDB spike (spike/idb-spike.spec.ts): a real browser, no SyncSpace servers.
 * Run: PW_CHANNEL=msedge npx playwright test -c playwright.spike.config.ts
 */
export default defineConfig({
  testDir: './spike',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 120_000,
  reporter: [['list']],
});
