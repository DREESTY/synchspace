import type { Locator, Page } from '@playwright/test';
import { type Api, addMember, browserSignIn, createWorkspace, ok } from '../support/api';
import { expect, test } from '../support/fixtures';

/**
 * Pages in the browser against the real stack (Phase 4 M5): the sidebar tree, moving and
 * reordering, the trash, sharing, the admin's private-page list and the mobile drawer. Setup goes
 * through the API; what is under test is driven in the UI.
 */

interface Doc {
  id: string;
  version: number;
}

const docs = (wsId: string) => `/api/v1/workspaces/${wsId}/documents`;

async function createDoc(
  api: Api,
  wsId: string,
  title: string,
  extra: { parentId?: string; visibility?: 'PRIVATE' | 'WORKSPACE' } = {},
): Promise<Doc> {
  return ok<Doc>(await api.post(docs(wsId), { title, ...extra }), 201);
}

const tree = (page: Page) => page.getByRole('tree', { name: 'Pages' });
const item = (scope: Locator, name: string) => scope.getByRole('treeitem', { name, exact: true });

/** Labels of the tree items directly under `scope` (the tree, or an item's group). */
async function level(scope: Locator): Promise<string[]> {
  return scope.evaluate((el) => {
    const host =
      el.getAttribute('role') === 'tree' ? el : el.querySelector(':scope > [role="group"]');
    return Array.from(host?.querySelectorAll(':scope > [role="treeitem"]') ?? []).map(
      (i) => i.getAttribute('aria-label') ?? '',
    );
  });
}

async function menu(page: Page, scope: Locator, title: string, action: string) {
  await scope
    .getByRole('button', { name: `Actions for ${title}`, exact: true })
    .first()
    .click();
  await page.getByRole('menuitem', { name: action }).click();
}

test('build a nested structure, move and reorder it, and it is all still there after a reload', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const ws = await createWorkspace(owner.api);
  await createDoc(owner.api, ws.id, 'Handbook');
  await createDoc(owner.api, ws.id, 'Roadmap');

  await browserSignIn(page, owner.email, `/w/${ws.slug}/documents`);
  const t = tree(page);
  await expect(item(t, 'Handbook')).toBeVisible();

  // A new page from the sidebar opens it; rename it from its own menu.
  await page
    .getByRole('complementary', { name: 'Sidebar' })
    .getByRole('button', { name: 'New page' })
    .click();
  await expect(page).toHaveURL(/\/w\/[^/]+\/d\/[0-9a-f-]{36}$/);
  await menu(page, page.locator('main'), 'Untitled', 'Rename');
  const rename = page.getByRole('dialog', { name: 'Rename page' });
  await rename.getByLabel('Title').fill('Onboarding');
  await rename.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Onboarding' })).toBeVisible();
  await expect(item(t, 'Onboarding')).toBeVisible();
  await expect.poll(() => level(t)).toEqual(['Handbook', 'Roadmap', 'Onboarding']);

  // Move it inside Handbook with the menu alternative to drag and drop.
  await menu(page, t, 'Onboarding', 'Move to…');
  const move = page.getByRole('dialog', { name: 'Move “Onboarding”' });
  await move.getByRole('radio', { name: 'Handbook' }).click();
  await move.getByRole('button', { name: 'Move here' }).click();
  await expect(move).toBeHidden();
  await expect.poll(() => level(t)).toEqual(['Handbook', 'Roadmap']);
  await expect(item(t, 'Handbook')).toHaveAttribute('aria-expanded', 'true');
  await expect(item(t, 'Onboarding')).toHaveAttribute('aria-level', '2');

  // Reorder the top level, then drag Roadmap into Handbook too.
  await menu(page, t, 'Roadmap', 'Move up');
  await expect.poll(() => level(t)).toEqual(['Roadmap', 'Handbook']);
  const moved = page.waitForResponse(
    (r) => r.url().endsWith('/move') && r.request().method() === 'POST',
  );
  await item(t, 'Roadmap').locator('> div').dragTo(item(t, 'Handbook').locator('> div'));
  await expect.poll(() => level(item(t, 'Handbook'))).toEqual(['Onboarding', 'Roadmap']);
  // The tree shows the move at once (optimistic); reload only once the server has answered.
  expect((await moved).status()).toBe(200);

  // The server kept all of it.
  await page.reload();
  await expect(item(t, 'Handbook')).toBeVisible();
  await expect.poll(() => level(t)).toEqual(['Handbook']);
  await item(t, 'Handbook').focus();
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => level(item(t, 'Handbook'))).toEqual(['Onboarding', 'Roadmap']);

  // The page shows where it lives.
  await item(t, 'Roadmap').getByRole('link').first().click();
  await expect(page.getByRole('heading', { level: 1, name: 'Roadmap' })).toBeVisible();
  const crumbs = page.getByRole('navigation', { name: 'Breadcrumb' });
  await expect(crumbs.getByRole('link', { name: 'Pages' })).toBeVisible();
  await expect(crumbs.getByRole('link', { name: 'Handbook' })).toBeVisible();
  await expect(item(t, 'Roadmap')).toHaveAttribute('aria-selected', 'true');
});

test('trashing a page takes its sub-pages along, and restoring brings them back', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const ws = await createWorkspace(owner.api);
  const parent = await createDoc(owner.api, ws.id, 'Projects');
  await createDoc(owner.api, ws.id, 'Apollo', { parentId: parent.id });

  await browserSignIn(page, owner.email, `/w/${ws.slug}/d/${parent.id}`);
  await expect(page.getByRole('link', { name: /Apollo/ })).toBeVisible();
  await menu(page, page.locator('main'), 'Projects', 'Move to trash');
  const confirm = page.getByRole('dialog', { name: 'Move “Projects” to the trash?' });
  await confirm.getByRole('button', { name: 'Move to trash' }).click();
  await expect(page).toHaveURL(new RegExp(`/w/${ws.slug}/documents$`));
  await expect(page.getByText('No pages yet').first()).toBeVisible();

  await page.getByRole('link', { name: 'Trash' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Trash' })).toBeVisible();
  // One entry for the batch: the sub-page went with its parent.
  await expect(page.getByText('Projects')).toBeVisible();
  await expect(page.getByText('Apollo')).toBeHidden();
  await expect(page.getByText('30 days left')).toBeVisible();
  await page.getByRole('button', { name: 'Restore Projects' }).click();
  await expect(page.getByText('The trash is empty')).toBeVisible();

  const t = tree(page);
  await item(t, 'Projects').focus();
  await page.keyboard.press('ArrowRight');
  await expect(item(t, 'Apollo')).toBeVisible();
});

test('a private page is invisible to other members until it is shared with them', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const editor = await newPerson('Eddie Editor');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, editor.api, 'EDITOR');
  await createDoc(owner.api, ws.id, 'Open notes');
  const secret = await createDoc(owner.api, ws.id, 'Salary review', { visibility: 'PRIVATE' });

  // The editor sees the open page only, and the private one's address says nothing about it.
  await browserSignIn(page, editor.email, `/w/${ws.slug}/documents`);
  await expect(item(tree(page), 'Open notes')).toBeVisible();
  await expect(item(tree(page), 'Salary review')).toHaveCount(0);
  await page.goto(`/w/${ws.slug}/d/${secret.id}`);
  await expect(page.getByText('Page not available')).toBeVisible();
  await expect(page.getByText('Salary review')).toHaveCount(0);

  // The owner shares it with the editor, view only, from the share dialog.
  const ownerPage = await page.context().browser()!.newPage();
  await browserSignIn(ownerPage, owner.email, `/w/${ws.slug}/d/${secret.id}`);
  await ownerPage.getByRole('button', { name: 'Share' }).click();
  const share = ownerPage.getByRole('dialog', { name: /Share/ });
  await expect(share.getByRole('radio', { name: /Private/ })).toBeChecked();
  const memberSelect = share.getByRole('combobox', { name: 'Member' });
  await expect(memberSelect.getByRole('option', { name: /Eddie Editor/ })).toBeAttached();
  await memberSelect.selectOption({ label: 'Eddie Editor (Editor)' });
  await share.getByRole('combobox', { name: 'Access to give' }).selectOption('VIEW');
  await share.getByRole('button', { name: 'Share', exact: true }).click();
  await expect(share.getByRole('combobox', { name: 'Access for Eddie Editor' })).toHaveValue(
    'VIEW',
  );
  await ownerPage.close();

  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Salary review' })).toBeVisible();
  await expect(page.getByText('Can view', { exact: true })).toBeVisible();
  // View only: nothing to change it with.
  await page.locator('main').getByRole('button', { name: 'Actions for Salary review' }).click();
  await expect(page.getByRole('menuitem', { name: 'Rename' })).toHaveCount(0);
  await expect(page.getByRole('menuitem', { name: 'Move to trash' })).toHaveCount(0);
});

test('viewers cannot create pages', async ({ page, newPerson }) => {
  const owner = await newPerson('Olivia Owner');
  const viewer = await newPerson('Vera Viewer');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, viewer.api, 'VIEWER');
  await createDoc(owner.api, ws.id, 'Guide');

  await browserSignIn(page, viewer.email, `/w/${ws.slug}/documents`);
  await expect(item(tree(page), 'Guide')).toBeVisible();
  await expect(page.getByRole('button', { name: 'New page' })).toHaveCount(0);
  await page.goto(
    `/w/${ws.slug}/d/${(await ok<{ items: Doc[] }>(await viewer.api.get(docs(ws.id)))).items[0]!.id}`,
  );
  await expect(page.getByRole('heading', { level: 1, name: 'Guide' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add sub-page' })).toHaveCount(0);
  // And the API agrees.
  const res = await viewer.api.post(docs(ws.id), { title: 'Sneaky' });
  expect(res.status()).toBe(403);
});

test('an admin sees private titles but cannot open them, and hands a departed member’s page on', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const admin = await newPerson('Adam Admin');
  const leaver = await newPerson('Lena Leaver');
  const heir = await newPerson('Hugo Heir');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, admin.api, 'ADMIN');
  await addMember(owner.api, ws.id, leaver.api, 'EDITOR');
  await addMember(owner.api, ws.id, heir.api, 'EDITOR');
  const diary = await createDoc(leaver.api, ws.id, 'Lena diary', { visibility: 'PRIVATE' });
  await createDoc(owner.api, ws.id, 'Olivia plans', { visibility: 'PRIVATE' });
  await ok(await owner.api.delete(`/api/v1/workspaces/${ws.id}/members/${leaver.api.userId}`), 204);

  await browserSignIn(page, admin.email, `/w/${ws.slug}/documents`);
  await page.getByRole('link', { name: 'Private pages' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Private pages' })).toBeVisible();
  const row = page.getByRole('row', { name: /Lena diary/ });
  await expect(row.getByText('Left the workspace')).toBeVisible();
  await expect(page.getByRole('row', { name: /Olivia plans/ })).toBeVisible();
  await expect(page.getByRole('link', { name: /Lena diary/ })).toHaveCount(0);

  await page.getByLabel('Only pages whose owner left the workspace').check();
  await expect(page.getByRole('row', { name: /Olivia plans/ })).toHaveCount(0);
  await expect(row).toBeVisible();

  // Opening it directly: refused, the same as a page that doesn't exist.
  await page.goto(`/w/${ws.slug}/d/${diary.id}`);
  await expect(page.getByText('Page not available')).toBeVisible();
  await expect(page.getByText('Lena diary')).toHaveCount(0);

  await page.goto(`/w/${ws.slug}/documents/private`);
  await page.getByRole('button', { name: 'Transfer Lena diary' }).click();
  const dialog = page.getByRole('dialog', { name: 'Transfer “Lena diary”' });
  const to = dialog.getByRole('combobox', { name: 'New owner' });
  await expect(to.getByRole('option', { name: /Adam Admin/ })).toHaveCount(0); // never to yourself
  await to.selectOption({ label: 'Hugo Heir (Editor)' });
  await dialog.getByRole('button', { name: 'Transfer' }).click();
  await expect(page.getByText('Ownership transferred')).toBeVisible();
  await expect(page.getByRole('row', { name: /Lena diary/ })).not.toContainText(
    'Left the workspace',
  );

  // The new owner can open it; the admin still can't.
  const got = await heir.api.get(`${docs(ws.id)}/${diary.id}`);
  expect(got.status()).toBe(200);
  expect((await admin.api.get(`${docs(ws.id)}/${diary.id}`)).status()).toBe(404);
});

test.describe('mobile', () => {
  test.use({ viewport: { width: 375, height: 812 } });

  test('the page tree works in the navigation drawer', async ({ page, newPerson }) => {
    const owner = await newPerson('Olivia Owner');
    const ws = await createWorkspace(owner.api);
    const parent = await createDoc(owner.api, ws.id, 'Field guide');
    await createDoc(owner.api, ws.id, 'Birds', { parentId: parent.id });

    await browserSignIn(page, owner.email, `/w/${ws.slug}/documents`);
    await page.getByRole('button', { name: 'Open navigation' }).click();
    const drawer = page.getByRole('dialog', { name: 'Navigation' });
    const t = drawer.getByRole('tree', { name: 'Pages' });
    await item(t, 'Field guide').focus();
    await page.keyboard.press('ArrowRight');
    await item(t, 'Birds').getByRole('link').first().click();
    await expect(drawer).toBeHidden();
    await expect(page.getByRole('heading', { level: 1, name: 'Birds' })).toBeVisible();
    // Phones show only the current crumb.
    await expect(
      page.getByRole('navigation', { name: 'Breadcrumb' }).locator('[aria-current="page"]'),
    ).toHaveText('Birds');
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
  });
});
