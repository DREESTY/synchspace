import { defineConfig, devices } from '@playwright/test';

/**
 * End-to-end tests against the real stack: backend jar + `next start`, with Postgres, Redis,
 * Mailpit and MinIO from infra/docker-compose.yml (start it first). Build first:
 *   backend: ./mvnw -DskipTests package   web: pnpm --filter "@syncspace/web..." build
 *   collab: pnpm --filter @syncspace/collab build
 * On failure: a trace, screenshot and the docker service logs per test in test-results/, and
 * the backend's log in logs/backend.log (when Playwright started the backend).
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
      env: { SPRING_PROFILES_ACTIVE: 'default', LOGGING_FILE_NAME: 'logs/backend.log' },
    },
    {
      // Collaboration server (build: pnpm --filter @syncspace/collab build). Its JWT checks use the
      // backend's JWKS and its access checks the backend's private channel (dev service token).
      command: 'pnpm --dir ../apps/collab start',
      url: 'http://localhost:1234/health',
      reuseExistingServer: !CI,
      timeout: 60_000,
      env: { BACKEND_URL: 'http://localhost:8080', LOG_LEVEL: 'warn' },
    },
    {
      command: 'pnpm --dir ../apps/web start',
      url: 'http://localhost:3000/login',
      reuseExistingServer: !CI,
      timeout: 120_000,
    },
  ],
});
