import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { browserSignIn, createWorkspace, ok } from '../support/api';
import { createDocument, docs, files, pageMenu, status, uploadFile } from '../support/documents';
import { expect, test } from '../support/fixtures';

/**
 * Accessibility (Phase 4 M9): automated WCAG 2.1 A/AA scans with axe-core on every Phase 4 screen
 * and the shell around it, and keyboard-only checks of the controls a mouse user would click:
 * the page menu, the template picker, the sharing dialog and the file actions.
 */

const PNG = readFileSync(
  fileURLToPath(new URL('../../backend/src/test/resources/images/avatar.png', import.meta.url)),
);
const WCAG = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];

/**
 * Waits until every finite animation has finished (menus fade in over 120 ms, dialogs over
 * 160 ms). While one runs, text is blended with its container's partial opacity, so a scan in
 * that window measures a frame, not the screen users read: CI once scanned the page menu 60–85 ms
 * into its fade and found the danger item at 3.38:1 (5.41:1 at rest). Endless animations
 * (spinners) are not waited for.
 */
async function settled(page: Page) {
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((a) => a.effect?.getComputedTiming().endTime !== Infinity)
        .map((a) => a.finished.catch(() => undefined)),
    ),
  );
}

/** No WCAG 2.1 A/AA violation on the page once it has settled; lists them all if there are any. */
async function expectAccessible(page: Page, what: string) {
  await settled(page);
  const result = await new AxeBuilder({ page }).withTags(WCAG).analyze();
  const found = result.violations.map(
    (v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`,
  );
  expect(found, `${what}: accessibility violations`).toEqual([]);
}

/** Where keyboard focus is: the focused element's accessible label, role or text. */
const focused = (page: Page) =>
  page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    return el?.getAttribute('aria-label') ?? el?.textContent?.trim() ?? '';
  });

test('every Phase 4 screen passes an automated WCAG 2.1 AA scan', async ({ page, newPerson }) => {
  test.setTimeout(180_000);
  const owner = await newPerson('Olivia Owner');
  const ws = await createWorkspace(owner.api);
  const doc = await createDocument(owner.api, ws.id, { title: 'Plans' });
  await createDocument(owner.api, ws.id, { title: 'Child', parentId: doc.id });
  await uploadFile(owner.api, ws.id, doc.id, 'chart.png', 'image/png', PNG);
  const old = await createDocument(owner.api, ws.id, { title: 'Old notes' });
  await ok(await owner.api.post(`${docs(ws.id)}/${old.id}/trash`), 204);
  await ok(
    await owner.api.post(`${docs(ws.id)}/${doc.id}/save-as-template`, { title: 'Plan template' }),
    201,
  );

  await browserSignIn(page, owner.email, `/w/${ws.slug}/d/${doc.id}`);
  await expect(status(page)).toHaveAttribute('data-status', 'saved');
  await expect(files(page).getByTestId('file-row')).toHaveCount(1);
  await expectAccessible(page, 'page with editor and files');

  await page.getByRole('button', { name: 'Share' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expectAccessible(page, 'sharing dialog');
  await page.keyboard.press('Escape');

  await pageMenu(page, 'Plans').click();
  await expect(page.getByRole('menu')).toBeVisible();
  await expectAccessible(page, 'page menu');
  // The danger item ("Move to trash", `text-danger`) has the least contrast margin of the menu,
  // and least of all when highlighted (on `bg-muted`): checked in that state and in dark theme.
  const trash = page.getByRole('menuitem', { name: 'Move to trash' });
  await expect(trash).toHaveClass(/text-danger/);
  await trash.hover();
  await expect(trash).toHaveAttribute('data-highlighted', '');
  await expectAccessible(page, 'page menu, danger item highlighted');
  await page.keyboard.press('Escape');
  await page.emulateMedia({ colorScheme: 'dark' });
  await pageMenu(page, 'Plans').click();
  await expect(page.getByRole('menu')).toBeVisible();
  await expectAccessible(page, 'page menu, dark theme');
  await trash.hover();
  await expect(trash).toHaveAttribute('data-highlighted', '');
  await expectAccessible(page, 'page menu, dark theme, danger item highlighted');
  await page.keyboard.press('Escape');
  await page.emulateMedia({ colorScheme: 'light' });

  for (const [what, path, ready] of [
    ['pages', '/documents', 'Plans'],
    ['templates', '/documents/templates', 'Plan template'],
    ['trash', '/documents/trash', 'Old notes'],
    ['activity', '/activity', 'Activity'],
    ['overview', '', ws.name],
    ['members', '/members', 'Members'],
  ] as const) {
    await page.goto(`/w/${ws.slug}${path}`);
    await expect(page.getByText(ready).first()).toBeVisible();
    await expectAccessible(page, what);
  }
});

test('the page menu, template picker, sharing dialog and file actions work from the keyboard', async ({
  page,
  newPerson,
}) => {
  test.setTimeout(180_000);
  const owner = await newPerson('Olivia Owner');
  const ws = await createWorkspace(owner.api);
  const doc = await createDocument(owner.api, ws.id, { title: 'Plans' });
  await uploadFile(owner.api, ws.id, doc.id, 'chart.png', 'image/png', PNG);
  await browserSignIn(page, owner.email, `/w/${ws.slug}/d/${doc.id}`);
  await expect(status(page)).toHaveAttribute('data-status', 'saved');

  // A skip link comes first and takes focus past the navigation.
  await page.keyboard.press('Tab');
  expect(await focused(page)).toBe('Skip to content');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#main$/);

  // Page menu: Enter opens it on its first item, arrows move, Escape closes it and gives focus back.
  const trigger = pageMenu(page, 'Plans');
  await trigger.focus();
  await page.keyboard.press('Enter');
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  const items = menu.getByRole('menuitem');
  await expect(items.first()).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(items.nth(1)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(trigger).toBeFocused();

  // Sharing dialog: focus moves in, stays in while tabbing, and returns to Share on Escape.
  const share = page.getByRole('button', { name: 'Share' });
  await share.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press('Tab');
    expect(await dialog.evaluate((d) => d.contains(document.activeElement))).toBe(true);
  }
  const visibility = dialog.getByRole('radiogroup', { name: 'Visibility' });
  await visibility.getByRole('radio', { name: /Private/ }).focus();
  await page.keyboard.press('Space');
  await expect(visibility.getByRole('radio', { name: /Private/ })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  // Saving the change doesn't drop keyboard focus.
  await expect(visibility.getByRole('radio', { name: /Private/ })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(share).toBeFocused();

  // File actions: every one is a labelled button; delete asks first, and Escape cancels it.
  const row = files(page).getByTestId('file-row');
  for (const name of ['Open chart.png in a new tab', 'Download chart.png', 'Delete chart.png']) {
    await expect(row.getByRole('button', { name }).or(row.getByRole('link', { name }))).toHaveCount(
      1,
    );
  }
  const del = row.getByRole('button', { name: 'Delete chart.png' });
  await del.focus();
  await page.keyboard.press('Enter');
  const confirm = page.getByRole('alertdialog').or(page.getByRole('dialog'));
  await expect(confirm).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(confirm).toBeHidden();
  await expect(del).toBeFocused();
  await expect(row).toHaveCount(1);

  // Template picker: reach "Use Meeting notes" by keyboard and start a page from it with Enter.
  await page.goto(`/w/${ws.slug}/documents/templates`);
  const use = page.getByRole('button', { name: 'Use Meeting notes' });
  await use.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/d\/[0-9a-f-]{36}$/);
  await expect(page.getByRole('textbox', { name: 'Page title' })).toHaveValue('Meeting notes');
});
