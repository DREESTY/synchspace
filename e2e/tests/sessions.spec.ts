import { expect, test } from '../support/fixtures';
import { createVerifiedAccount, signIn } from '../support/accounts';

test('two tabs share one session: simultaneous reloads survive rotation, sign-out reaches both', async ({
  context,
  request,
}) => {
  const acct = await createVerifiedAccount(request);
  const tab1 = await context.newPage();
  await signIn(tab1, acct.email);
  const tab2 = await context.newPage();
  await tab2.goto('/app');
  await expect(tab2.getByRole('heading', { name: /^Welcome,/ })).toBeVisible();

  // Both tabs refresh at the same moment; Web Locks must serialise the rotations.
  for (let i = 0; i < 3; i++) {
    await Promise.all([tab1.reload(), tab2.reload()]);
    await expect(tab1.getByRole('heading', { name: /^Welcome,/ })).toBeVisible();
    await expect(tab2.getByRole('heading', { name: /^Welcome,/ })).toBeVisible();
  }

  // Sign out in tab 1 → tab 2 follows without a reload
  await tab1.getByRole('button', { name: /Account menu/ }).click();
  await tab1.getByRole('menuitem', { name: 'Sign out' }).click();
  await expect(tab1).toHaveURL(/\/login\?notice=signed-out$/);
  await expect(tab1.getByText('You have been signed out.')).toBeVisible();
  await expect(tab2).toHaveURL(/\/login/);
});

test('revoking another device from Security settings ends that session', async ({
  browser,
  request,
}) => {
  const acct = await createVerifiedAccount(request);
  const desktop = await browser.newContext();
  const other = await browser.newContext();
  const page = await desktop.newPage();
  const otherPage = await other.newPage();
  await signIn(page, acct.email);
  await signIn(otherPage, acct.email);

  await page.goto('/settings/security');
  const list = page.getByRole('region', { name: 'Active sessions' }).getByRole('listitem');
  await expect(list).toHaveCount(2);
  await expect(list.filter({ hasText: 'This device' })).toHaveCount(1);
  await list
    .filter({ hasNotText: 'This device' })
    .getByRole('button', { name: /^Sign out/ })
    .click();
  await expect(page.getByText('Session signed out.')).toBeVisible();
  await expect(list).toHaveCount(1);

  await otherPage.reload();
  await expect(otherPage).toHaveURL(/\/login/);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Active sessions' })).toBeVisible();
  await desktop.close();
  await other.close();
});

test('changing the password keeps this session and signs out the others', async ({
  browser,
  request,
}) => {
  const acct = await createVerifiedAccount(request);
  const a = await browser.newContext();
  const b = await browser.newContext();
  const pageA = await a.newPage();
  const pageB = await b.newPage();
  await signIn(pageA, acct.email);
  await signIn(pageB, acct.email);

  await pageA.goto('/settings/security');
  const section = pageA.getByRole('region', { name: 'Password' });
  await section.getByLabel('Current password').fill('violet tractor glimmer');
  await section.getByLabel('New password', { exact: true }).fill('amber lantern orchard');
  await section.getByLabel('Confirm new password').fill('amber lantern orchard');
  await section.getByRole('button', { name: 'Update password' }).click();
  await expect(section.getByText('Password changed. Signed out 1 other session.')).toBeVisible();

  await pageA.reload();
  await expect(pageA.getByRole('heading', { name: 'Active sessions' })).toBeVisible();
  await pageB.reload();
  await expect(pageB).toHaveURL(/\/login/);
  await a.close();
  await b.close();
});
