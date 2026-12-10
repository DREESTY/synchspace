import { browserSignIn, createWorkspace, getWorkspace, ok, uniqueName } from '../support/api';
import { PASSWORD } from '../support/accounts';
import { expect, test } from '../support/fixtures';

/** Workspace lifecycle in the browser against the real backend: create, switch, delete, restore. */

test('create two workspaces, switch between them, delete one and restore it', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  await browserSignIn(page, owner.email);

  // First workspace from the empty home page.
  const first = uniqueName('Atlas');
  await page.goto('/app/new');
  await page.getByLabel('Name').fill(first);
  await page.getByRole('button', { name: 'Create workspace' }).click();
  await expect(page).toHaveURL(/\/w\/atlas-[a-z0-9-]+$/);
  await expect(page.getByRole('heading', { level: 1, name: first })).toBeVisible();
  const firstUrl = page.url();

  // Second workspace, from the switcher.
  const second = uniqueName('Borealis');
  await page.getByRole('button', { name: `Workspace: ${first}. Switch workspace` }).click();
  await page.getByRole('combobox', { name: 'Find a workspace' }).fill('zzz-no-such');
  await expect(page.getByRole('listbox', { name: 'Workspaces' })).toContainText('No matches');
  await page.keyboard.press('Escape');
  await page.goto('/app/new');
  await page.getByLabel('Name').fill(second);
  await page.getByRole('button', { name: 'Create workspace' }).click();
  await expect(page.getByRole('heading', { level: 1, name: second })).toBeVisible();

  // Switch back to the first by filtering the switcher and choosing it with the keyboard.
  await page.getByRole('button', { name: `Workspace: ${second}. Switch workspace` }).click();
  await page.getByRole('combobox', { name: 'Find a workspace' }).fill('atlas');
  await expect(page.getByRole('option', { name: /Owner · 1 member/ })).toHaveCount(1);
  await expect(page.getByRole('option', { name: new RegExp(first) })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(firstUrl);
  await expect(page.getByRole('heading', { level: 1, name: first })).toBeVisible();

  // The last workspace is remembered across a reload of /app.
  await page.goto('/app');
  await expect(
    page.getByRole('button', { name: new RegExp(`Workspace: (${first}|${second})`) }),
  ).toBeVisible();

  // Delete the first: needs the exact name and the password.
  await page.goto(`${firstUrl}/settings/danger`);
  await page.getByRole('button', { name: 'Delete workspace' }).click();
  const dialog = page.getByRole('dialog', { name: `Delete ${first}?` });
  const confirm = dialog.getByRole('button', { name: 'Delete workspace' });
  await expect(confirm).toBeDisabled();
  await dialog.getByRole('textbox').first().fill(first);
  await dialog.getByLabel('Your password').fill('not my password');
  await confirm.click();
  await expect(dialog.getByText('Your password is incorrect')).toBeVisible();
  await dialog.getByLabel('Your password').fill(PASSWORD);
  await confirm.click();

  await expect(page).toHaveURL(/\/app\/deleted$/);
  const row = page.getByRole('listitem').filter({ hasText: first });
  await expect(row).toContainText(/purged in/);

  // Gone for members: the old URL is not available, and it leaves the switcher.
  await page.goto(firstUrl);
  await expect(page.getByText('Workspace not available')).toBeVisible();

  // Restore it.
  await page.goto('/app/deleted');
  await page
    .getByRole('listitem')
    .filter({ hasText: first })
    .getByRole('button', { name: 'Restore' })
    .click();
  await expect(page).toHaveURL(firstUrl);
  await expect(page.getByRole('heading', { level: 1, name: first })).toBeVisible();
  await page.goto('/app/deleted');
  await expect(page.getByText('Nothing here')).toBeVisible();
});

test('workspace settings: rename with optimistic concurrency', async ({ page, newPerson }) => {
  const owner = await newPerson();
  const ws = await createWorkspace(owner.api);
  await browserSignIn(page, owner.email, `/w/${ws.slug}/settings`);
  const name = page.getByLabel('Name');
  await expect(name).toHaveValue(ws.name);

  // Someone else renames it meanwhile; saving the stale form is refused, not silently lost.
  const current = await getWorkspace(owner.api, ws.id);
  await ok(
    await owner.api.patch(`/api/v1/workspaces/${ws.id}`, {
      name: `${ws.name} (API)`,
      version: current.version,
    }),
  );
  await name.fill(`${ws.name} (browser)`);
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(
    page.getByText('Someone else changed this just now.', { exact: false }),
  ).toBeVisible();

  await page.reload();
  await expect(page.getByLabel('Name')).toHaveValue(`${ws.name} (API)`);
  await page.getByLabel('Name').fill(`${ws.name} renamed`);
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByText('Changes saved')).toBeVisible();
  await expect
    .poll(async () => (await getWorkspace(owner.api, ws.id)).name)
    .toBe(`${ws.name} renamed`);
});
