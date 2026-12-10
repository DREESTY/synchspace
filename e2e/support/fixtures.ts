import { test as base, expect } from '@playwright/test';
import { createVerifiedAccount } from './accounts';
import { type Api, apiSignIn } from './api';
import { clearRateLimits, serviceLogs } from './services';

export interface Person {
  email: string;
  username: string;
  fullName: string;
  api: Api;
}

interface Fixtures {
  /** Per test: rate-limit counters reset first; service logs attached when the test fails. */
  isolation: void;
  /** A fresh verified account, signed in to the API. Each call to `newPerson` makes another. */
  newPerson: (fullName?: string) => Promise<Person>;
}

export const test = base.extend<Fixtures>({
  isolation: [
    // Playwright reads fixture dependencies from this pattern; this fixture has none.
    // eslint-disable-next-line no-empty-pattern
    async ({}, use, testInfo) => {
      clearRateLimits();
      await use();
      if (testInfo.status !== testInfo.expectedStatus) {
        await testInfo.attach('service-logs.txt', {
          body: serviceLogs(),
          contentType: 'text/plain',
        });
      }
    },
    { auto: true },
  ],
  newPerson: async ({ playwright }, use) => {
    const contexts: { dispose(): Promise<void> }[] = [];
    await use(async (fullName = 'Ada Tester') => {
      // Each person gets their own API context (cookie jar), like a separate device.
      const request = await playwright.request.newContext({ baseURL: 'http://localhost:3000' });
      contexts.push(request);
      const acct = await createVerifiedAccount(request, fullName);
      return { ...acct, api: await apiSignIn(request, acct.email) };
    });
    await Promise.all(contexts.map((c) => c.dispose()));
  },
});

export { expect };
