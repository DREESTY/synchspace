import type { APIResponse } from '@playwright/test';
import {
  addMember,
  browserSignIn,
  createWorkspace,
  getWorkspace,
  members,
  ok,
  type Role,
} from '../support/api';
import { PASSWORD } from '../support/accounts';
import { expect, test } from '../support/fixtures';

/** Roles, permissions, escalation prevention, removal, leaving and ownership transfer. */

async function expectRefused(res: APIResponse, code: string) {
  const body = await res.text();
  expect(res.status(), body).toBeGreaterThanOrEqual(400);
  expect(res.status(), body).toBeLessThan(500);
  expect(JSON.parse(body).code, body).toBe(code);
}

const roleOf = async (api: Parameters<typeof members>[0], wsId: string, userId: string) =>
  (await members(api, wsId)).find((m) => m.userId === userId)?.role;

test('the owner changes a role in the UI and the new role is enforced', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const editor = await newPerson('Edgar Editor');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, editor.api, 'EDITOR');

  // As an editor: no invitations or activity, and inviting is refused by the API.
  await expectRefused(
    await editor.api.post(`/api/v1/workspaces/${ws.id}/invitations`, {
      email: 'someone@example.com',
      role: 'VIEWER',
    }),
    'FORBIDDEN',
  );

  await browserSignIn(page, owner.email, `/w/${ws.slug}/members`);
  await page.getByRole('button', { name: 'Actions for Edgar Editor' }).click();
  await page.getByRole('menuitem', { name: 'Change role' }).click();
  const dialog = page.getByRole('dialog', { name: "Change Edgar Editor's role" });
  await expect(dialog.getByRole('radio')).toHaveCount(3); // Admin, Editor, Viewer
  await dialog.getByRole('radio', { name: /^Viewer/ }).check();
  await dialog.getByRole('button', { name: 'Save role' }).click();
  await expect(page.getByText('Edgar Editor is now viewer.')).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: 'Edgar Editor' })).toContainText('Viewer');
  expect(await roleOf(owner.api, ws.id, editor.api.userId)).toBe('VIEWER');

  // Promote to admin: now the same request succeeds.
  await page.getByRole('button', { name: 'Actions for Edgar Editor' }).click();
  await page.getByRole('menuitem', { name: 'Change role' }).click();
  await dialog.getByRole('radio', { name: /^Admin/ }).check();
  await dialog.getByRole('button', { name: 'Save role' }).click();
  await expect(page.getByRole('row').filter({ hasText: 'Edgar Editor' })).toContainText('Admin');
  await ok(
    await editor.api.post(`/api/v1/workspaces/${ws.id}/invitations`, {
      email: `e2e-x-${Date.now()}@example.com`,
      role: 'VIEWER',
    }),
    201,
  );
});

test('admins cannot escalate: no admin grants, no owner changes, no self-promotion', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const admin = await newPerson('Adam Admin');
  const editor = await newPerson('Edgar Editor');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, admin.api, 'ADMIN');
  await addMember(owner.api, ws.id, editor.api, 'EDITOR');
  const list = await members(admin.api, ws.id);
  const v = (id: string) => list.find((m) => m.userId === id)!.version;
  const patch = (id: string, role: Role) =>
    admin.api.patch(`/api/v1/workspaces/${ws.id}/members/${id}`, { role, version: v(id) });

  // In the UI the admin is only offered Editor and Viewer, and has no actions on the owner.
  await browserSignIn(page, admin.email, `/w/${ws.slug}/members`);
  await expect(page.getByRole('button', { name: 'Actions for Olivia Owner' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Actions for Edgar Editor' }).click();
  await page.getByRole('menuitem', { name: 'Change role' }).click();
  const dialog = page.getByRole('dialog', { name: "Change Edgar Editor's role" });
  await expect(dialog.getByRole('radio')).toHaveCount(2);
  await expect(dialog.getByRole('radio', { name: /^Admin/ })).toHaveCount(0);
  await expect(dialog.getByText('Only the owner can make someone an admin.')).toBeVisible();
  await page.keyboard.press('Escape');

  // The API refuses what the UI does not offer.
  await expectRefused(await patch(editor.api.userId, 'ADMIN'), 'ADMIN_IS_OWNER_ONLY');
  await expectRefused(await patch(editor.api.userId, 'OWNER'), 'OWNER_ROLE_NOT_ASSIGNABLE');
  await expectRefused(await patch(owner.api.userId, 'VIEWER'), 'OWNER_ROLE_NOT_ASSIGNABLE');
  await expectRefused(await patch(admin.api.userId, 'EDITOR'), 'CANNOT_CHANGE_OWN_ROLE');
  await expectRefused(
    await admin.api.post(`/api/v1/workspaces/${ws.id}/invitations`, {
      email: `e2e-x-${Date.now()}@example.com`,
      role: 'ADMIN',
    }),
    'INVITE_ROLE_FORBIDDEN',
  );
  await expectRefused(
    await admin.api.delete(`/api/v1/workspaces/${ws.id}/members/${owner.api.userId}`),
    'CANNOT_REMOVE_OWNER',
  );
  // An editor cannot manage members at all.
  await expectRefused(
    await editor.api.delete(`/api/v1/workspaces/${ws.id}/members/${admin.api.userId}`),
    'FORBIDDEN',
  );
  // Stale versions are rejected rather than overwriting a newer change.
  await ok(await patch(editor.api.userId, 'VIEWER'));
  await expectRefused(await patch(editor.api.userId, 'EDITOR'), 'VERSION_CONFLICT');

  const roles = Object.fromEntries(
    (await members(owner.api, ws.id)).map((m) => [m.userId, m.role]),
  );
  expect(roles).toEqual({
    [owner.api.userId]: 'OWNER',
    [admin.api.userId]: 'ADMIN',
    [editor.api.userId]: 'VIEWER',
  });
});

test('a removed member loses access at once; a member can leave', async ({
  page,
  browser,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const removed = await newPerson('Rita Removed');
  const leaver = await newPerson('Leo Leaver');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, removed.api, 'EDITOR');
  await addMember(owner.api, ws.id, leaver.api, 'VIEWER');

  // Rita has the workspace open on her device.
  const device = await browser.newContext();
  const rita = await device.newPage();
  await browserSignIn(rita, removed.email, `/w/${ws.slug}`);
  await expect(rita.getByRole('heading', { level: 1, name: ws.name })).toBeVisible();

  await browserSignIn(page, owner.email, `/w/${ws.slug}/members`);
  await page.getByRole('button', { name: 'Actions for Rita Removed' }).click();
  await page.getByRole('menuitem', { name: 'Remove from workspace' }).click();
  await page.getByRole('button', { name: 'Remove member' }).click();
  await expect(page.getByText('Rita Removed was removed')).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: 'Rita Removed' })).toHaveCount(0);

  await rita.reload();
  await expect(rita.getByText('Workspace not available')).toBeVisible();
  const res = await removed.api.get(`/api/v1/workspaces/${ws.id}`);
  expect(res.status()).toBe(404);
  expect((await res.json()).code).toBe('WORKSPACE_NOT_FOUND');
  await device.close();

  // Leo leaves from the danger zone.
  const device2 = await browser.newContext();
  const leo = await device2.newPage();
  await browserSignIn(leo, leaver.email, `/w/${ws.slug}/settings/danger`);
  await leo.getByRole('button', { name: 'Leave workspace' }).click();
  await leo
    .getByRole('dialog', { name: `Leave ${ws.name}?` })
    .getByRole('button', { name: 'Leave workspace' })
    .click();
  await expect(leo.getByText(`You left ${ws.name}`)).toBeVisible();
  await expect(leo).toHaveURL(/\/app$/);
  await expect(leo.getByText('Workspace not available')).toHaveCount(0);
  expect((await members(owner.api, ws.id)).map((m) => m.fullName)).toEqual(['Olivia Owner']);
  await device2.close();

  // The owner cannot leave.
  await page.goto(`/w/${ws.slug}/settings/danger`);
  await expect(page.getByRole('button', { name: 'Leave workspace' })).toBeDisabled();
});

test('ownership transfer needs the password and swaps owner and admin', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const admin = await newPerson('Adam Admin');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, admin.api, 'ADMIN');

  // An admin cannot transfer ownership.
  await expectRefused(
    await admin.api.post(`/api/v1/workspaces/${ws.id}/transfer-ownership`, {
      newOwnerId: admin.api.userId,
      password: PASSWORD,
      version: (await getWorkspace(admin.api, ws.id)).version,
    }),
    'FORBIDDEN',
  );

  await browserSignIn(page, owner.email, `/w/${ws.slug}/settings/security`);
  await page.getByRole('button', { name: 'Transfer ownership' }).click();
  const dialog = page.getByRole('dialog', { name: 'Transfer ownership' });
  await dialog.getByLabel('New owner').selectOption(admin.api.userId);
  await dialog.getByRole('button', { name: 'Continue' }).click();
  await dialog.getByLabel('Your password').fill('wrong password here');
  await dialog.getByRole('button', { name: 'Transfer ownership' }).click();
  await expect(dialog.getByText('Your password is incorrect')).toBeVisible();
  expect(await roleOf(owner.api, ws.id, owner.api.userId)).toBe('OWNER');

  await dialog.getByLabel('Your password').fill(PASSWORD);
  await dialog.getByRole('button', { name: 'Transfer ownership' }).click();
  await expect(page.getByText('Ownership transferred')).toBeVisible();
  await expect(
    page.getByRole('button', { name: `Workspace: ${ws.name}. Switch workspace` }),
  ).toContainText('Admin');

  expect(await roleOf(owner.api, ws.id, owner.api.userId)).toBe('ADMIN');
  expect(await roleOf(owner.api, ws.id, admin.api.userId)).toBe('OWNER');
  // The former owner can no longer delete it.
  await page.goto(`/w/${ws.slug}/settings/danger`);
  await expect(page.getByText('Only the owner can delete this workspace.')).toBeVisible();
});
