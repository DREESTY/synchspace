import { expect, test } from '../support/fixtures';
import { createVerifiedAccount, PASSWORD, signIn } from '../support/accounts';
import { linkFrom, waitForEmail } from '../support/mailpit';

const NEW_PASSWORD = 'amber lantern orchard';

test('password reset by email signs out every other session', async ({ browser, request }) => {
  const acct = await createVerifiedAccount(request);

  // A device that is signed in before the reset
  const laptop = await browser.newContext();
  const laptopPage = await laptop.newPage();
  await signIn(laptopPage, acct.email, PASSWORD, true);

  // Someone (the owner) resets the password from another browser
  const phone = await browser.newContext();
  const page = await phone.newPage();
  const since = new Date(Date.now() - 1000);
  await page.goto('/login');
  await page.getByRole('link', { name: 'Forgot password?' }).click();
  // A client-side route change: the sign-in page (which also has an Email field) stays mounted
  // until the new page renders. Wait for the destination before filling, or the value is typed
  // into the outgoing form and the reset form is submitted empty.
  await expect(page).toHaveURL(/\/forgot-password$/);
  await expect(page.getByRole('heading', { name: 'Reset your password' })).toBeVisible();
  await page.getByLabel('Email').fill(acct.email);
  await page.getByRole('button', { name: 'Send reset link' }).click();
  await expect(page.getByText('Check your email')).toBeVisible();

  const mail = await waitForEmail(acct.email, 'Reset your SyncSpace password', since);
  const link = linkFrom(mail.text, '/reset-password');
  await page.goto(link);
  // The one-time token is stripped from the address bar once the page has hydrated, which can
  // be after the load event on a busy machine: wait for it rather than reading the URL once.
  await expect.poll(() => new URL(page.url()).hash).toBe('');

  // Weak password is rejected by the server without consuming the link
  await page.getByLabel('New password', { exact: true }).fill('password12345');
  await page.getByLabel('Confirm new password').fill('password12345');
  await page.getByRole('button', { name: 'Set new password' }).click();
  await expect(page.getByLabel('New password', { exact: true })).toHaveAccessibleDescription(
    /too common/,
  );

  await page.getByLabel('New password', { exact: true }).fill(NEW_PASSWORD);
  await page.getByLabel('Confirm new password').fill(NEW_PASSWORD);
  await page.getByRole('button', { name: 'Set new password' }).click();
  await expect(page).toHaveURL(/\/login\?notice=reset$/);
  await expect(page.getByText('Your password has been changed.')).toBeVisible();

  // The laptop's session is gone: a reload lands on sign-in
  await laptopPage.reload();
  await expect(laptopPage).toHaveURL(/\/login/);

  // Old password fails, new one works; the link can't be reused
  await page.getByLabel('Email').fill(acct.email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('main').getByRole('alert')).toHaveText(
    'Incorrect email or password.',
  );
  await page.getByLabel('Password', { exact: true }).fill(NEW_PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/app$/);

  const reuse = await phone.newPage();
  await reuse.goto(link);
  await reuse.getByLabel('New password', { exact: true }).fill('another fine passphrase');
  await reuse.getByLabel('Confirm new password').fill('another fine passphrase');
  await reuse.getByRole('button', { name: 'Set new password' }).click();
  await expect(reuse.getByRole('main').getByRole('alert')).toContainText('already been used');

  await expect(
    waitForEmail(acct.email, 'Your SyncSpace password was changed', since),
  ).resolves.toBeTruthy();
  await laptop.close();
  await phone.close();
});
