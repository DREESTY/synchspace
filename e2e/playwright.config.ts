import { defineConfig, devices } from '@playwright/test';

/**
 * End-to-end tests against the real stack: backend jar + `next start`, with Postgres, Redis
 * and Mailpit from infra/docker-compose.yml (start it first). Build first:
 *   backend: ./mvnw -DskipTests package   web: pnpm --filter @syncspace/web build
 */
const CI = !!process.env.CI;
const java = process.env.JAVA_HOME ? `"${process.env.JAVA_HOME}/bin/java"` : 'java';

export default defineConfig({
  testDir: './tests',
  fullyParallel: false,
  workers: 1,
  forbidOnly: CI,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: CI ? [['list'], ['html', { open: 'never' }]] : [['list']],
  globalSetup: './support/global-setup.ts',
  use: {
    baseURL: 'http://localhost:3000',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  // Locally, PW_CHANNEL=msedge (or chrome) uses an installed Chromium-based browser instead of
  // Playwright's download. CI always uses Playwright's pinned Chromium.
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        ...(process.env.PW_CHANNEL ? { channel: process.env.PW_CHANNEL } : {}),
      },
    },
  ],
  webServer: [
    {
      command: `${java} -jar ../backend/target/syncspace-backend-0.1.0-SNAPSHOT.jar`,
      url: 'http://localhost:8080/api/v1/health',
      reuseExistingServer: !CI,
      timeout: 180_000,
      stdout: 'ignore',
      stderr: 'pipe',
      // Cookies over http://localhost: browsers treat localhost as a secure context.
      env: { SPRING_PROFILES_ACTIVE: 'default' },
    },
    {
      command: 'pnpm --dir ../apps/web start',
      url: 'http://localhost:3000/login',
      reuseExistingServer: !CI,
      timeout: 120_000,
    },
  ],
});
