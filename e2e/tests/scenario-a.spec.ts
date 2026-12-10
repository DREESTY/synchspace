import { expect, test } from '../support/fixtures';
import { PASSWORD, uniqueAccount } from '../support/accounts';
import { linkFrom, waitForEmail } from '../support/mailpit';

/** Scenario A, steps 1–4: register → verify email → sign in → session survives a reload. */
test('register, verify by email, sign in and stay signed in across reloads', async ({
  page,
  context,
}) => {
  const acct = uniqueAccount();
  const since = new Date(Date.now() - 1000);

  // 1. Register
  await page.goto('/register');
  await page.getByLabel('Full name').fill(acct.fullName);
  await page.getByLabel('Username').fill(acct.username);
  await page.getByLabel('Email').fill(acct.email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByLabel(/I agree/).check();
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page).toHaveURL(/\/check-email$/);
  await expect(page.getByText(acct.email)).toBeVisible();

  // Unverified accounts can't sign in yet
  await page.goto('/login');
  await page.getByLabel('Email').fill(acct.email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByText('Verify your email to continue')).toBeVisible();

  // 2. Verify via the emailed link (Mailpit)
  const mail = await waitForEmail(acct.email, 'Verify your SyncSpace email', since);
  await page.goto(linkFrom(mail.text, '/verify-email'));
  await expect(
    page.getByRole('status').filter({ hasText: 'Your email is verified.' }),
  ).toBeVisible();
  // The one-time token is stripped from the address bar once the page has hydrated, which can
  // be after the load event on a busy machine: wait for it rather than reading the URL once.
  await expect.poll(() => new URL(page.url()).hash).toBe('');

  // 3. Sign in
  await page.getByRole('link', { name: 'Sign in' }).click();
  await expect(page.getByText('Your email is verified. You can sign in now.')).toBeVisible();
  await page.getByLabel('Email').fill(acct.email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/app$/);
  await expect(page.getByRole('heading', { name: 'Welcome, Ada' })).toBeVisible();

  // Token storage: refresh token only in an HttpOnly cookie, access token never persisted
  const cookies = await context.cookies();
  const rt = cookies.find((c) => c.name === 'ss_rt');
  expect(rt).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Lax', path: '/api/v1/auth' });
  expect(cookies.find((c) => c.name === 'ss_csrf')?.httpOnly).toBe(false);
  const storage = await page.evaluate(
    () => JSON.stringify({ ...localStorage, ...sessionStorage }) + document.cookie,
  );
  expect(storage).not.toMatch(/eyJ[A-Za-z0-9_-]+\./); // no JWT anywhere JS can read

  // 4. Reload: session restored from the refresh cookie
  const refresh = page.waitForResponse((r) => r.url().endsWith('/api/v1/auth/refresh'));
  await page.reload();
  expect((await refresh).status()).toBe(200);
  await expect(page.getByRole('heading', { name: 'Welcome, Ada' })).toBeVisible();
  await expect(page).toHaveURL(/\/app$/);

  // …and on a deep link in a fresh tab of the same browser
  const tab = await context.newPage();
  await tab.goto('/settings/profile');
  await expect(tab.getByLabel('Full name')).toHaveValue(acct.fullName);
});

test('protected pages send signed-out visitors to sign in and back', async ({ page, request }) => {
  const { createVerifiedAccount } = await import('../support/accounts');
  const acct = await createVerifiedAccount(request);
  await page.goto('/settings/security');
  await expect(page).toHaveURL(/\/login\?next=%2Fsettings%2Fsecurity$/);
  await page.getByLabel('Email').fill(acct.email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/settings\/security$/);
  await expect(page.getByRole('heading', { name: 'Active sessions' })).toBeVisible();
});
