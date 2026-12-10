import { type APIRequestContext, type Page, expect } from '@playwright/test';
import { linkFrom, waitForEmail } from './mailpit';

export const PASSWORD = 'violet tractor glimmer';

export function uniqueAccount(fullName = 'Ada Tester') {
  const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  return {
    email: `e2e-${id}@example.com`,
    username: `e2e_${id}`.slice(0, 30),
    fullName,
  };
}

/** Registers and verifies an account through the public API (setup for non-registration tests). */
export async function createVerifiedAccount(request: APIRequestContext, fullName?: string) {
  const acct = uniqueAccount(fullName);
  const since = new Date(Date.now() - 1000);
  const res = await request.post('/api/v1/auth/register', {
    data: { ...acct, password: PASSWORD, acceptTerms: true },
  });
  expect(res.status()).toBe(202);
  const mail = await waitForEmail(acct.email, 'Verify your SyncSpace email', since);
  const token = linkFrom(mail.text, '/verify-email').split('#token=')[1];
  expect((await request.post('/api/v1/auth/verify-email', { data: { token } })).status()).toBe(200);
  return acct;
}

export async function signIn(page: Page, email: string, password = PASSWORD, rememberMe = false) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  if (rememberMe) await page.getByLabel('Keep me signed in for 30 days').check();
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/app$/);
  await expect(page.getByRole('heading', { name: /^Welcome,/ })).toBeVisible();
}
