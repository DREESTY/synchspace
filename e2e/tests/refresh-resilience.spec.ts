import type { BrowserContext, Page, Route } from '@playwright/test';
import { expect, test } from '../support/fixtures';
import { createVerifiedAccount, signIn } from '../support/accounts';

/**
 * Refresh tokens rotate on every use and a replayed one revokes the session. These tests cover
 * the cases where the *server* rotated a token but the browser never stored the successor
 * (response lost, request cancelled by a navigation), and uncoordinated concurrent refreshes.
 * All run against the real backend; Playwright only intercepts to lose or delay a response.
 */

const REFRESH = '**/api/v1/auth/refresh';

/**
 * Lets the refresh reach the backend (which rotates the token) while the browser keeps its
 * previous cookies, as when the response never arrives. `route.fetch()` shares the context's
 * cookie jar, so the previous refresh and CSRF cookies are put back afterwards.
 */
async function rotateWithoutStoring(route: Route, context: BrowserContext) {
  const before = (await context.cookies()).filter(
    (c) => c.name === 'ss_rt' || c.name === 'ss_csrf',
  );
  if (before.length !== 2) throw new Error('expected the refresh and CSRF cookies');
  const res = await route.fetch();
  await context.addCookies(before);
  return res;
}

const welcome = (page: Page) => page.getByRole('heading', { name: /^Welcome,/ });

/** Sends one refresh from the page itself (same cookies, CSRF header and Origin as the app). */
function rawRefresh(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const csrf = document.cookie.match(/(?:^|; )ss_csrf=([^;]+)/)?.[1] ?? '';
    const res = await fetch('/api/v1/auth/refresh', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'X-CSRF-Token': decodeURIComponent(csrf) },
    });
    return res.status;
  });
}

test('a refresh response lost after the server rotated the token does not end the session', async ({
  page,
  context,
  request,
}) => {
  const acct = await createVerifiedAccount(request);
  await signIn(page, acct.email);

  // The next refresh reaches the backend (which rotates the token) but the browser never sees
  // the response, so it keeps the previous cookies.
  let rotated = false;
  await page.route(
    REFRESH,
    async (route) => {
      const res = await rotateWithoutStoring(route, context);
      rotated = res.ok();
      await route.abort('connectionaborted');
    },
    { times: 1 },
  );
  const statuses: number[] = [];
  page.on('response', (r) => {
    if (r.url().endsWith('/api/v1/auth/refresh')) statuses.push(r.status());
  });
  await page.reload();
  // The app retries the lost refresh with the same cookies and gets the same successor.
  await expect(welcome(page)).toBeVisible();
  expect(rotated).toBe(true);
  expect(statuses).toEqual([200]);

  // And the cookie it now holds keeps working.
  await page.reload();
  await expect(welcome(page)).toBeVisible();
});

test('after repeated failures the user can retry by hand and stays signed in', async ({
  page,
  context,
  request,
}) => {
  const acct = await createVerifiedAccount(request);
  await signIn(page, acct.email);
  // First attempt rotates server-side and is lost; the automatic retries fail too (offline).
  let n = 0;
  await page.route(REFRESH, async (route) => {
    n++;
    if (n === 1) await rotateWithoutStoring(route, context);
    await route.abort('internetdisconnected');
  });
  await page.reload();
  await expect(page.getByText("We couldn't reach SyncSpace")).toBeVisible();
  expect(n).toBe(3);

  await page.unroute(REFRESH);
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(welcome(page)).toBeVisible();
});

test('a navigation that cancels an in-flight refresh does not end the session', async ({
  page,
  context,
  request,
}) => {
  const acct = await createVerifiedAccount(request);
  await signIn(page, acct.email);

  let reachedServer!: () => void;
  const atServer = new Promise<void>((r) => (reachedServer = r));
  let release!: () => void;
  const navigated = new Promise<void>((r) => (release = r));
  await page.route(
    REFRESH,
    async (route: Route) => {
      await rotateWithoutStoring(route, context); // rotated server-side, response still pending
      reachedServer();
      await navigated;
      // The document that sent it is gone: the browser drops the response.
      await route.abort('aborted').catch(() => {});
    },
    { times: 1 },
  );

  // A fresh load starts restoring the session…
  const first = page.goto('/settings/security', { waitUntil: 'commit' });
  await atServer;
  // …and the user navigates elsewhere before the refresh answered.
  await first.catch(() => {});
  await page.goto('/settings/profile');
  release();
  await expect(page.getByLabel('Full name')).toHaveValue(acct.fullName);
  await page.reload();
  await expect(page.getByLabel('Full name')).toHaveValue(acct.fullName);
});

test('simultaneous uncoordinated refreshes with the same cookie both succeed', async ({
  page,
  request,
}) => {
  const acct = await createVerifiedAccount(request);
  await signIn(page, acct.email);
  // Bypasses the app's in-tab sharing and Web Lock (e.g. a browser without Web Locks).
  const statuses = await Promise.all([rawRefresh(page), rawRefresh(page), rawRefresh(page)]);
  expect(statuses).toEqual([200, 200, 200]);
  await page.reload();
  await expect(welcome(page)).toBeVisible();
});
