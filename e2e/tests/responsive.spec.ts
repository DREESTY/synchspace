import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { addMember, browserSignIn, createWorkspace, invite, ok } from '../support/api';
import {
  body,
  createDocument,
  docs,
  files,
  pageMenu,
  status,
  uploadFile,
} from '../support/documents';
import { expect, test } from '../support/fixtures';

const PNG = readFileSync(
  fileURLToPath(new URL('../../backend/src/test/resources/images/avatar.png', import.meta.url)),
);

/**
 * Layout and navigation at desktop, tablet and phone widths. The sidebar is fixed from the
 * `lg` breakpoint (1024px); below it, navigation lives in a drawer behind "Open navigation".
 */

const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 800, drawer: false },
  { name: 'tablet', width: 768, height: 1024, drawer: true },
  { name: 'mobile', width: 375, height: 812, drawer: true },
] as const;

const PAGES = [
  '',
  '/documents',
  '/members',
  '/invitations',
  '/activity',
  '/settings',
  '/settings/danger',
];

async function noHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, `horizontal overflow on ${page.url()}`).toBeLessThanOrEqual(0);
}

for (const vp of VIEWPORTS) {
  test.describe(`${vp.name} ${vp.width}×${vp.height}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    test('navigation works and no page scrolls sideways', async ({ page, newPerson }) => {
      const owner = await newPerson('Olivia Owner');
      const editor = await newPerson('Edgar Editor');
      const ws = await createWorkspace(owner.api);
      await addMember(owner.api, ws.id, editor.api, 'EDITOR');
      await invite(owner.api, ws.id, `e2e-pending-${Date.now()}@example.com`, 'VIEWER');

      await browserSignIn(page, owner.email, `/w/${ws.slug}`);
      await expect(page.getByRole('heading', { level: 1, name: ws.name })).toBeVisible();

      const openNav = page.getByRole('button', { name: 'Open navigation' });
      const sidebar = page.getByRole('complementary', { name: 'Sidebar' });
      if (vp.drawer) {
        await expect(sidebar).toBeHidden();
        await openNav.click();
        const drawer = page.getByRole('dialog', { name: 'Navigation' });
        await expect(drawer).toBeVisible();
        await drawer.getByRole('link', { name: 'Members' }).click();
        await expect(drawer).toBeHidden();
      } else {
        await expect(openNav).toBeHidden();
        await expect(sidebar).toBeVisible();
        await sidebar.getByRole('link', { name: 'Members' }).click();
      }
      await expect(page).toHaveURL(new RegExp(`/w/${ws.slug}/members$`));
      await expect(page.getByRole('row').filter({ hasText: 'Edgar Editor' })).toBeVisible();

      // Member actions stay reachable at every width.
      await page.getByRole('button', { name: 'Actions for Edgar Editor' }).click();
      await expect(page.getByRole('menuitem', { name: 'Change role' })).toBeInViewport();
      await page.keyboard.press('Escape');

      for (const path of PAGES) {
        await page.goto(`/w/${ws.slug}${path}`);
        await expect(page.getByRole('main').getByRole('heading', { level: 1 })).toBeVisible();
        await noHorizontalOverflow(page);
      }

      // Dialogs fit the screen.
      await page.goto(`/w/${ws.slug}/invitations`);
      await page.getByRole('button', { name: 'Invite people' }).click();
      const dialog = page.getByRole('dialog', { name: `Invite to ${ws.name}` });
      await expect(dialog).toBeInViewport({ ratio: 1 });
      await expect(dialog.getByRole('button', { name: 'Send invitation' })).toBeInViewport();
    });

    test('pages, the editor, files, templates and the trash fit (Phase 4)', async ({
      page,
      newPerson,
    }) => {
      const owner = await newPerson('Olivia Owner');
      const ws = await createWorkspace(owner.api);
      const doc = await createDocument(owner.api, ws.id, {
        title: 'A page with a rather long title to see how it wraps on a phone',
      });
      await createDocument(owner.api, ws.id, { title: 'Sub-page', parentId: doc.id });
      await uploadFile(
        owner.api,
        ws.id,
        doc.id,
        'a-file-with-a-long-name-for-small-screens.png',
        'image/png',
        PNG,
      );
      await ok(
        await owner.api.post(`${docs(ws.id)}/${doc.id}/save-as-template`, {
          title: 'A template with a rather long title to see how it wraps on a phone',
        }),
        201,
      );
      const old = await createDocument(owner.api, ws.id, { title: 'Old notes' });
      await ok(await owner.api.post(`${docs(ws.id)}/${old.id}/trash`), 204);

      await browserSignIn(page, owner.email, `/w/${ws.slug}/d/${doc.id}`);
      await expect(status(page)).toHaveAttribute('data-status', 'saved');
      await expect(page.getByRole('toolbar', { name: 'Formatting' })).toBeVisible();
      await expect(files(page).getByTestId('file-row')).toHaveCount(1);
      await noHorizontalOverflow(page);
      // Typing works at every width.
      await body(page).click();
      await page.keyboard.type('Fits');
      await expect(status(page)).toHaveAttribute('data-status', 'saved');

      // The file's actions and the page's menu stay on screen.
      await expect(
        files(page).getByRole('button', { name: /^Delete a-file-with-a-long-name/ }),
      ).toBeInViewport();
      await pageMenu(
        page,
        'A page with a rather long title to see how it wraps on a phone',
      ).click();
      await expect(page.getByRole('menuitem', { name: 'Duplicate' })).toBeInViewport();
      await page.keyboard.press('Escape');

      // The sharing dialog fits.
      await page.getByRole('button', { name: 'Share' }).click();
      const share = page.getByRole('dialog');
      await expect(share).toBeInViewport({ ratio: 1 });
      await page.keyboard.press('Escape');

      for (const [path, heading] of [
        ['/documents', 'Pages'],
        ['/documents/templates', 'Templates'],
        ['/documents/trash', 'Trash'],
      ] as const) {
        await page.goto(`/w/${ws.slug}${path}`);
        await expect(
          page.getByRole('main').getByRole('heading', { level: 1, name: heading }),
        ).toBeVisible();
        await noHorizontalOverflow(page);
      }
      await expect(page.getByRole('button', { name: 'Restore Old notes' })).toBeInViewport();

      // The template picker fits, long template titles included.
      await page.goto(`/w/${ws.slug}/documents`);
      await page.getByRole('button', { name: 'From template' }).click();
      const picker = page.getByRole('dialog');
      await expect(picker.getByText('A template with a rather long title').first()).toBeVisible();
      await expect(picker).toBeInViewport({ ratio: 1 });
      expect(await picker.evaluate((d) => d.scrollWidth - d.clientWidth)).toBeLessThanOrEqual(0);
      await noHorizontalOverflow(page);
    });
  });
}
