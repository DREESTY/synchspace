import type { BrowserContext, Page } from '@playwright/test';
import { addMember, type Api, browserSignIn, createWorkspace, ok } from '../support/api';
import {
  body,
  createDocument,
  docs,
  grantAccess,
  openPage,
  rawClients,
  status,
} from '../support/documents';
import { expect, test } from '../support/fixtures';
import { collabLink, localDbs, localDocIds } from '../support/offline';

/**
 * Phase 6 M4: what this device does when the server takes access away, or won't take edits made
 * offline. The copy goes; the user's own unsaved text is set aside for them; nothing refused is
 * ever sent, whatever access they get later.
 */

const raw = rawClients((fn) => test.afterEach(fn));

async function network(ctx: BrowserContext) {
  const link = await collabLink(ctx);
  return {
    async off() {
      await link.cut();
      await ctx.setOffline(true);
    },
    async on() {
      link.restore();
      await ctx.setOffline(false);
    },
  };
}
const saved = (page: Page) =>
  expect(status(page)).toHaveAttribute('data-status', 'saved', { timeout: 30_000 });
const notice = (page: Page) => page.locator('[data-set-aside]');
async function review(page: Page) {
  await expect(notice(page)).toBeVisible({ timeout: 30_000 });
  await notice(page).getByRole('button', { name: 'Review' }).click();
  return page.getByRole('dialog', { name: /couldn’t be saved/ });
}
async function typeOffline(page: Page, text: string) {
  await body(page).click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(text);
  await expect(status(page)).toHaveAttribute('data-local', 'stored');
}
const setRole = async (owner: Api, ws: string, userId: string, role: string) => {
  const list = await ok<{ items: { userId: string; version: number }[] }>(
    await owner.get(`/api/v1/workspaces/${ws}/members`),
  );
  const { version } = list.items.find((m) => m.userId === userId)!;
  await ok(await owner.patch(`/api/v1/workspaces/${ws}/members/${userId}`, { role, version }));
};

test('access revoked while offline: the copy goes, the edits are set aside, and giving access back sends nothing', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const eddie = await newPerson('Eddie Editor');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, eddie.api, 'EDITOR');
  const doc = await createDocument(owner.api, ws.id, { title: 'Budget', visibility: 'PRIVATE' });
  await grantAccess(owner.api, ws.id, doc.id, eddie.api.userId, 'EDIT');
  const o = await raw(owner.api, ws.id, doc.id);
  const net = await network(page.context());
  const url = `/w/${ws.slug}/d/${doc.id}`;
  await browserSignIn(page, eddie.email, url);
  await saved(page);
  await body(page).click();
  await page.keyboard.type('Agreed figures.');
  await saved(page);

  await net.off();
  await typeOffline(page, ' My offline note.');
  await ok(await owner.api.delete(`${docs(ws.id)}/${doc.id}/access/${eddie.api.userId}`));
  await net.on();

  const panel = await review(page);
  const item = panel.getByRole('listitem', { name: 'Budget' });
  await expect(item).toContainText('Not part of the page');
  const text = item.getByRole('region', { name: 'Your unsaved text' });
  await expect(text).toContainText('My offline note.');
  await expect(text).not.toContainText('Agreed figures'); // no longer theirs to keep
  await expect
    .poll(async () => (await localDocIds(page, eddie.api.userId)).filter((d) => d === doc.id))
    .toEqual([]);

  // Access is back: the page is the server's, and the refused edits stay where they are.
  await grantAccess(owner.api, ws.id, doc.id, eddie.api.userId, 'EDIT');
  await page.goto(url);
  await saved(page);
  await expect(body(page)).toHaveText('Agreed figures.');
  await body(page).click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(' New.');
  await saved(page);
  expect(o.paragraphs()).toEqual(['Agreed figures. New.']);
  await expect(notice(page)).toBeVisible();
});

test('removed from the workspace while offline: every page of it goes from the device', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const eddie = await newPerson('Eddie Editor');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, eddie.api, 'EDITOR');
  const first = await createDocument(owner.api, ws.id, { title: 'First' });
  const second = await createDocument(owner.api, ws.id, { title: 'Second' });
  const net = await network(page.context());
  await browserSignIn(page, eddie.email, `/w/${ws.slug}/d/${first.id}`);
  for (const d of [first, second]) {
    await page.goto(`/w/${ws.slug}/d/${d.id}`);
    await saved(page);
    await body(page).click();
    await page.keyboard.type(`Text of ${d.title}.`);
    await saved(page);
  }
  await expect
    .poll(async () => (await localDocIds(page, eddie.api.userId)).sort())
    .toEqual([first.id, second.id].sort());

  await net.off();
  await typeOffline(page, ' Unsaved.');
  await ok(await owner.api.delete(`/api/v1/workspaces/${ws.id}/members/${eddie.api.userId}`), 204);
  await net.on();
  const panel = await review(page);
  await expect(panel.getByRole('listitem')).toHaveCount(1);
  await expect(panel.getByRole('listitem', { name: 'Second' })).toContainText('Unsaved.');
  await expect
    .poll(async () => (await localDocIds(page, eddie.api.userId)).map((d) => d.split('#')[0]))
    .toEqual([second.id]); // only what was set aside
});

test('a page deleted while the app is closed: its copy survives a failing server, and goes once the server says so', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const eddie = await newPerson('Eddie Editor');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, eddie.api, 'EDITOR');
  const doc = await createDocument(owner.api, ws.id, { title: 'Doomed' });
  await browserSignIn(page, eddie.email, `/w/${ws.slug}/d/${doc.id}`);
  await saved(page);
  await body(page).click();
  await page.keyboard.type('Saved text.');
  await saved(page);
  await expect.poll(() => localDocIds(page, eddie.api.userId)).toEqual([doc.id]);
  await page.goto('about:blank');
  await ok(await owner.api.post(`${docs(ws.id)}/${doc.id}/trash`), 204);
  await ok(await owner.api.delete(`${docs(ws.id)}/${doc.id}`), 204);

  let failed = 0;
  await page.route(`**/documents/${doc.id}`, (r) => {
    failed++;
    return r.fulfill({ status: 503, body: 'down' });
  });
  await page.goto('/app');
  await expect.poll(() => failed).toBeGreaterThan(0);
  await page.waitForTimeout(500);
  expect(await localDocIds(page, eddie.api.userId)).toEqual([doc.id]);

  await page.unrouteAll();
  await page.goto('/app');
  await expect.poll(() => localDocIds(page, eddie.api.userId)).toEqual([]);
  await expect(notice(page)).toHaveCount(0); // nothing of theirs was unsaved
});

test('narrowed to view only while offline: the edits are refused, shown apart from the page, and not sent when edit access returns', async ({
  browser,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const eddie = await newPerson('Eddie Editor');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, eddie.api, 'EDITOR');
  const doc = await createDocument(owner.api, ws.id, { title: 'Plans' });
  const o = await raw(owner.api, ws.id, doc.id);
  const page = await openPage(browser, eddie.email, `/w/${ws.slug}/d/${doc.id}`, {
    waitSaved: true,
  });
  await body(page).click();
  await page.keyboard.type('Before.');
  await saved(page);
  // From here on through a link we control (routes apply to new connections).
  const net = await network(page.context());
  await page.reload();
  await saved(page);

  await net.off();
  await typeOffline(page, ' Refused words.');
  await setRole(owner.api, ws.id, eddie.api.userId, 'VIEWER');
  await net.on();
  const section = page.getByRole('region', { name: "Edits that couldn't be saved" });
  await expect(section).toContainText('changed to view only', { timeout: 30_000 });
  await expect(section).toContainText('Refused words.');
  await expect(section).toContainText('set aside on this device');
  await expect(body(page)).toHaveCount(0); // not in the editor, where it would pass for the page
  await expect(status(page)).toHaveAttribute('data-status', 'cannot-save');

  await setRole(owner.api, ws.id, eddie.api.userId, 'EDITOR');
  await section.getByRole('button', { name: 'Open the current page' }).click();
  await saved(page);
  await expect(body(page)).toHaveText('Before.');
  await page.reload();
  await saved(page);
  await expect(body(page)).toHaveText('Before.');
  await page.waitForTimeout(1_000);
  expect(o.paragraphs()).toEqual(['Before.']);
  await expect(notice(page)).toBeVisible();
  await page.context().close();
});

test('this device can’t read which edits were refused: nothing is sent until it can, or they are set aside', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const ws = await createWorkspace(owner.api);
  const doc = await createDocument(owner.api, ws.id, { title: 'Minutes' });
  const o = await raw(owner.api, ws.id, doc.id);
  // Reading the record of refused edits fails while `unreadable` is set, as on a failing disk.
  await page.addInitScript(() => {
    const get = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (key) {
      if (
        (window as unknown as { unreadable?: boolean }).unreadable &&
        String(key).startsWith('refused:')
      )
        throw new DOMException('disk', 'UnknownError');
      return get.call(this, key);
    };
  });
  const unreadable = (on: boolean) =>
    page.evaluate((v) => void ((window as unknown as { unreadable: boolean }).unreadable = v), on);
  const net = await network(page.context());
  await browserSignIn(page, owner.email, `/w/${ws.slug}/d/${doc.id}`);
  await saved(page);
  await body(page).click();
  await page.keyboard.type('Before.');
  await saved(page);

  const warning = page.getByRole('alert').filter({ hasText: 'haven’t been sent' });
  const goUnread = async (text: string) => {
    await net.off();
    await typeOffline(page, text);
    await unreadable(true);
    await net.on();
    await expect(warning).toContainText(text.trim(), { timeout: 30_000 });
    await expect(status(page)).toHaveAttribute('data-status', 'unverified');
    await expect(body(page)).toHaveAttribute('aria-readonly', 'true');
  };

  await goUnread(' First.');
  await warning.getByRole('button', { name: 'Try again' }).click();
  await page.waitForTimeout(1_000);
  await expect(warning).toBeVisible();
  expect(o.paragraphs()).toEqual(['Before.']); // the server got nothing
  await unreadable(false);
  await warning.getByRole('button', { name: 'Try again' }).click();
  await saved(page);
  await expect.poll(() => o.paragraphs()).toEqual(['Before. First.']);

  await goUnread(' Second.');
  await unreadable(false);
  await warning.getByRole('button', { name: 'Set these edits aside' }).click();
  const section = page.getByRole('region', { name: "Edits that couldn't be saved" });
  await expect(section).toContainText('set aside on this device');
  await section.getByRole('button', { name: 'Open the current page' }).click();
  await saved(page);
  await expect(body(page)).toHaveText('Before. First.');
  expect(o.paragraphs()).toEqual(['Before. First.']);
  const item = (await review(page)).getByRole('listitem', { name: 'Minutes' });
  await expect(item).toContainText('Second.');
});

test('an edit over the size limit: set aside, private to its user across accounts, copied, then deleted', async ({
  page,
  newPerson,
}) => {
  const ada = await newPerson('Ada Lovelace');
  const bo = await newPerson('Bo Peep');
  const ws = await createWorkspace(ada.api);
  const doc = await createDocument(ada.api, ws.id, { title: 'Long read' });
  const url = `/w/${ws.slug}/d/${doc.id}`;
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await browserSignIn(page, ada.email, url);
  await saved(page);
  const huge = `Start ${'x'.repeat(1_100_000)} end`;
  await body(page).click();
  await page.keyboard.insertText(huge);
  const section = page.getByRole('region', { name: "Edits that couldn't be saved" });
  await expect(section).toContainText('over its size limit', { timeout: 30_000 });
  await expect(section).toContainText('set aside on this device');
  await page.reload();
  await saved(page);
  await expect(body(page)).toHaveText('');

  // Her session ends; someone else uses the browser. The store stays, unseen.
  await page.context().clearCookies();
  await browserSignIn(page, bo.email, '/app');
  await expect(page.getByRole('button', { name: /Account menu/ })).toContainText('Bo Peep');
  await page.waitForTimeout(1_000);
  await expect(notice(page)).toHaveCount(0);
  expect(await localDbs(page)).toContain(`syncspace-local:${ada.api.userId}`);

  await page.context().clearCookies();
  await browserSignIn(page, ada.email, '/app');
  const panel = await review(page);
  await panel.getByRole('button', { name: 'Copy text' }).click();
  await expect(panel.getByRole('button', { name: 'Copied' })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(huge);
  await panel.getByRole('button', { name: 'Delete these edits' }).click();
  await page.getByRole('button', { name: 'Delete edits' }).click();
  await expect(notice(page)).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('button', { name: /Account menu/ })).toBeVisible();
  await page.waitForTimeout(500);
  await expect(notice(page)).toHaveCount(0);
  expect(await localDocIds(page, ada.api.userId)).toEqual([]);
});
