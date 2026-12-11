import type { Page } from '@playwright/test';
import { addMember, browserSignIn, createWorkspace, invite } from '../support/api';
import { expect, test } from '../support/fixtures';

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
  });
}
