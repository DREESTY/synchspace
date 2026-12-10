import {
  browserSignIn,
  createWorkspace,
  invite,
  members,
  ok,
  type Invitation,
} from '../support/api';
import { PASSWORD } from '../support/accounts';
import { linkFrom, waitForEmail } from '../support/mailpit';
import { sql } from '../support/services';
import { expect, test } from '../support/fixtures';

/**
 * Invitations end to end: the email Mailpit received, the /invite page, and the result the
 * backend records. Each invitee uses their own browser context (a separate device).
 */

async function invitationStatus(
  api: { get(p: string): Promise<import('@playwright/test').APIResponse> },
  wsId: string,
  id: string,
) {
  const page = await ok<{ items: Invitation[] }>(
    await api.get(`/api/v1/workspaces/${wsId}/invitations?limit=100`),
  );
  return page.items.find((i) => i.id === id)?.status;
}

test('invite from the UI; a signed-out invitee signs in from the email link and joins', async ({
  page,
  browser,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const invitee = await newPerson('Ivan Invitee');
  const ws = await createWorkspace(owner.api);

  await browserSignIn(page, owner.email, `/w/${ws.slug}/invitations`);
  const since = new Date(Date.now() - 1000);
  // The page header's button (an empty list shows a second one).
  await expect(page.getByText('No pending invitations')).toBeVisible();
  await page.getByRole('button', { name: 'Invite people' }).first().click();
  const dialog = page.getByRole('dialog', { name: `Invite to ${ws.name}` });
  await dialog.getByLabel('Email address').fill(invitee.email);
  await dialog.getByLabel('Role').selectOption('VIEWER');
  await dialog.getByRole('button', { name: 'Send invitation' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('listitem').filter({ hasText: invitee.email })).toBeVisible();

  const mail = await waitForEmail(invitee.email, `invited you to ${ws.name}`, since);
  const link = linkFrom(mail.text, '/invite');

  // The invitee opens the link on another device, signed out.
  const device = await browser.newContext();
  const ip = await device.newPage();
  await ip.goto(link);
  await expect(ip.getByRole('heading', { name: `Join ${ws.name}` })).toBeVisible();
  await expect(ip.getByText('to join as viewer')).toBeVisible();
  await ip.getByRole('link', { name: 'Sign in to accept' }).click();
  await ip.getByLabel('Email').fill(invitee.email);
  await ip.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await ip.getByRole('button', { name: 'Sign in' }).click();
  await expect(ip).toHaveURL(/\/invite/);
  await ip.getByRole('button', { name: 'Accept invitation' }).click();
  await expect(ip).toHaveURL(new RegExp(`/w/${ws.slug}$`));
  await expect(ip.getByRole('heading', { level: 1, name: ws.name })).toBeVisible();
  await expect(
    ip.getByRole('button', { name: `Workspace: ${ws.name}. Switch workspace` }),
  ).toContainText('Viewer');

  // The owner sees the new member, and the invitation as accepted.
  await page.goto(`/w/${ws.slug}/members`);
  await expect(page.getByRole('row').filter({ hasText: 'Ivan Invitee' })).toContainText('Viewer');
  expect((await members(owner.api, ws.id)).map((m) => m.role).sort()).toEqual(['OWNER', 'VIEWER']);

  // The link is single-use.
  await ip.goto(link);
  await expect(ip.getByRole('heading', { name: 'This invitation was already used' })).toBeVisible();
  await device.close();
});

test('a pending invitation appears on the home page and can be declined there or by link', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const invitee = await newPerson('Ivan Invitee');
  const ws1 = await createWorkspace(owner.api);
  const ws2 = await createWorkspace(owner.api);
  const inv1 = await invite(owner.api, ws1.id, invitee.email, 'EDITOR');
  const inv2 = await invite(owner.api, ws2.id, invitee.email, 'VIEWER');

  await browserSignIn(page, invitee.email);
  const card = page
    .locator('div')
    .filter({ hasText: `invited you to ${ws1.name} as editor` })
    .last();
  await expect(card).toBeVisible();
  await card.getByRole('button', { name: 'Decline' }).click();
  await expect(page.getByText(`invited you to ${ws1.name}`)).toBeHidden();
  await expect.poll(() => invitationStatus(owner.api, ws1.id, inv1.id)).toBe('REJECTED');

  // Declining from the email link.
  await page.goto(inv2.link);
  await page.getByRole('button', { name: 'Decline' }).click();
  await expect(page.getByRole('heading', { name: 'Invitation declined' })).toBeVisible();
  await expect.poll(() => invitationStatus(owner.api, ws2.id, inv2.id)).toBe('REJECTED');
  await page.goto('/app');
  await page.goto(inv2.link);
  await expect(page.getByRole('heading', { name: 'This invitation was declined' })).toBeVisible();
  expect(await members(owner.api, ws2.id)).toHaveLength(1);
});

test('an expired invitation cannot be accepted', async ({ page, newPerson }) => {
  const owner = await newPerson();
  const invitee = await newPerson();
  const ws = await createWorkspace(owner.api);
  const inv = await invite(owner.api, ws.id, invitee.email, 'EDITOR');
  // Invitations last days; move this one's clock back instead of waiting.
  sql(
    `update workspace_invitations set created_at = now() - interval '9 days',` +
      ` expires_at = now() - interval '2 days' where id = '${inv.id}'`,
  );

  await browserSignIn(page, invitee.email);
  await expect(page.getByText(`invited you to ${ws.name}`)).toBeHidden();
  await page.goto(inv.link);
  await expect(page.getByRole('heading', { name: 'This invitation has expired' })).toBeVisible();

  const res = await invitee.api.post('/api/v1/invitations/accept', { token: inv.token });
  expect(res.status()).toBe(410);
  expect((await res.json()).code).toBe('INVITATION_EXPIRED');
  expect(await invitationStatus(owner.api, ws.id, inv.id)).toBe('EXPIRED');
  expect(await members(owner.api, ws.id)).toHaveLength(1);
});

test('a revoked invitation stops working at once', async ({ page, browser, newPerson }) => {
  const owner = await newPerson();
  const invitee = await newPerson();
  const ws = await createWorkspace(owner.api);
  const inv = await invite(owner.api, ws.id, invitee.email, 'VIEWER');

  await browserSignIn(page, owner.email, `/w/${ws.slug}/invitations`);
  await page
    .getByRole('button', { name: `Actions for the invitation to ${invitee.email}` })
    .click();
  await page.getByRole('menuitem', { name: 'Revoke' }).click();
  await page.getByRole('button', { name: 'Revoke invitation' }).click();
  await expect(page.getByRole('listitem').filter({ hasText: invitee.email })).toBeHidden();
  await page.getByRole('tab', { name: 'Revoked' }).click();
  await expect(page.getByRole('listitem').filter({ hasText: invitee.email })).toBeVisible();

  const device = await browser.newContext();
  const ip = await device.newPage();
  await browserSignIn(ip, invitee.email, '/app');
  await ip.goto(inv.link);
  await expect(ip.getByRole('heading', { name: 'This invitation was revoked' })).toBeVisible();
  const res = await invitee.api.post('/api/v1/invitations/accept', { token: inv.token });
  expect((await res.json()).code).toBe('INVITATION_REVOKED');
  await device.close();
});

test('an invitation cannot be accepted by a different account', async ({ page, newPerson }) => {
  const owner = await newPerson();
  const invitee = await newPerson();
  const other = await newPerson('Mallory Other');
  const ws = await createWorkspace(owner.api);
  const inv = await invite(owner.api, ws.id, invitee.email, 'ADMIN');

  await browserSignIn(page, other.email);
  await page.goto(inv.link);
  await page.getByRole('button', { name: 'Accept invitation' }).click();
  await expect(page.getByText('This invitation is for a different address')).toBeVisible();
  expect(await members(owner.api, ws.id)).toHaveLength(1);
  expect(await invitationStatus(owner.api, ws.id, inv.id)).toBe('PENDING');

  // A made-up token reveals nothing (a fresh page load, as when opening another link).
  await page.goto('/app');
  await page.goto('/invite#token=not-a-real-token-0000000000000000000000000');
  await expect(
    page.getByRole('heading', { name: /This invitation link isn.t valid/ }),
  ).toBeVisible();
});
