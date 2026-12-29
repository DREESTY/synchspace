import type { BrowserContext, Page } from '@playwright/test';
import { PASSWORD } from '../support/accounts';
import { addMember, browserSignIn, createWorkspace, ok } from '../support/api';
import { body, type Doc, docs, rawClients, status } from '../support/documents';
import { expect, test } from '../support/fixtures';
import { collabLink, localDbs } from '../support/offline';

/**
 * Phase 6 M3: the app is open when the network goes away, the session ends, or somebody else
 * signs in. (Starting or reloading the app itself offline needs the service worker: M7.)
 */

const raw = rawClients((fn) => test.afterEach(fn));

/** The whole network, collaboration connection included. */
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
const banner = (page: Page) => page.locator('[data-connection]');
/** The session runs out while offline: the browser drops its cookies. */
const expireSession = (ctx: BrowserContext) => ctx.clearCookies();

async function signInHere(page: Page, email: string) {
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
}
async function signOut(page: Page) {
  await page.getByRole('button', { name: /Account menu/ }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
}
async function saved(page: Page) {
  await expect(status(page)).toHaveAttribute('data-status', 'saved', { timeout: 30_000 });
}

test('offline: the open page stays editable and stored here, server actions are off, nothing is requested; then it syncs', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const ws = await createWorkspace(owner.api);
  const first = await ok<Doc>(await owner.api.post(docs(ws.id), { title: 'First page' }), 201);
  const second = await ok<Doc>(await owner.api.post(docs(ws.id), { title: 'Second page' }), 201);
  const net = await network(page.context());
  await browserSignIn(page, owner.email, `/w/${ws.slug}/d/${first.id}`);
  await saved(page);
  const tree = page.getByRole('link', { name: 'Second page' }).first();
  await tree.click();
  await expect(page).toHaveURL(new RegExp(second.id));
  await saved(page);
  await body(page).click();
  await page.keyboard.type('Online.');
  await saved(page);

  await net.off();
  await expect(banner(page)).toContainText('Offline: not verified');
  const requests: string[] = [];
  page.on('request', (r) => requests.push(`${r.method()} ${r.url()}`));
  await page.keyboard.type(' Offline.');
  await expect(status(page)).toHaveAttribute('data-local', 'stored');
  await expect(status(page)).toHaveAttribute('data-status', 'offline');
  await expect(status(page)).not.toContainText('Saved');

  const share = page.getByRole('button', { name: 'Share', exact: true });
  await expect(share).toHaveAttribute('aria-disabled', 'true');
  await share.click({ force: true });
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Upload' })).toHaveAttribute(
    'aria-disabled',
    'true',
  );
  await expect(page.getByLabel('Page title')).toHaveAttribute('readonly', '');

  // A route this tab opened before still opens, from what the tab and the device hold.
  await page.getByRole('link', { name: 'First page' }).first().click();
  await expect(page).toHaveURL(new RegExp(first.id));
  await expect(page.getByLabel('Page title')).toHaveValue('First page');
  await expect(status(page)).not.toContainText('Saved');
  // One it never opened is refused in place, instead of leaving for the browser's error page.
  await page.getByRole('link', { name: 'Members' }).first().click();
  await expect(page.getByText('Not available offline')).toBeVisible();
  await expect(page).toHaveURL(new RegExp(first.id));
  await page.getByRole('link', { name: 'Second page' }).first().click();
  await expect(body(page)).toHaveText('Online. Offline.');
  expect(requests.filter((r) => r.includes('/api/'))).toEqual([]);
  const o = await raw(owner.api, ws.id, second.id);
  expect(o.paragraphs()).toEqual(['Online.']);

  await net.on();
  await expect(banner(page)).toHaveCount(0);
  await saved(page);
  await expect(share).not.toHaveAttribute('aria-disabled', 'true');
  await expect.poll(() => o.paragraphs()).toEqual(['Online. Offline.']);
  await share.click();
  await expect(page.getByRole('dialog')).toBeVisible();
});

test('the session ends offline: the app locks, the same person signs in again and the edits sync', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const ws = await createWorkspace(owner.api);
  const doc = await ok<Doc>(await owner.api.post(docs(ws.id), { title: 'Expiring' }), 201);
  const net = await network(page.context());
  await browserSignIn(page, owner.email, `/w/${ws.slug}/d/${doc.id}`);
  await saved(page);
  await net.off();
  await expect(banner(page)).toBeVisible();
  await body(page).click();
  await page.keyboard.type('Typed offline.');
  await expireSession(page.context());

  await expect(page.getByText('Your session has ended')).toBeVisible({ timeout: 20_000 });
  await expect(body(page)).toHaveCount(0);
  await expect(page.getByText('Typed offline.')).toHaveCount(0);

  await net.on();
  await page.waitForURL(/\/login\?notice=expired/, { timeout: 30_000 });
  expect(await localDbs(page)).toEqual([`syncspace-local:${owner.api.userId}`]); // kept
  const o = await raw(owner.api, ws.id, doc.id);
  expect(o.paragraphs().join('')).toBe('');
  await signInHere(page, owner.email);
  await page.waitForURL(new RegExp(doc.id));
  await saved(page);
  await expect(body(page)).toHaveText('Typed offline.');
  await expect.poll(() => o.paragraphs()).toEqual(['Typed offline.']);
});

test('someone else signs in after an expiry: they see and send nothing of the first person’s edits, which sync when their author returns', async ({
  page,
  newPerson,
}) => {
  const ada = await newPerson('Ada Lovelace');
  const bo = await newPerson('Bo Peep');
  const ws = await createWorkspace(ada.api);
  await addMember(ada.api, ws.id, bo.api, 'EDITOR'); // may edit the very same page
  const doc = await ok<Doc>(await ada.api.post(docs(ws.id), { title: 'Shared' }), 201);
  const url = `/w/${ws.slug}/d/${doc.id}`;
  const net = await network(page.context());
  await browserSignIn(page, ada.email, url);
  await saved(page);
  await net.off();
  await expect(banner(page)).toBeVisible();
  await body(page).click();
  await page.keyboard.type('Unsent by Ada.');
  await expireSession(page.context());
  await expect(page.getByText('Your session has ended')).toBeVisible({ timeout: 20_000 });
  await net.on();
  await page.waitForURL(/\/login/, { timeout: 30_000 });

  await signInHere(page, bo.email); // same tab, no reload
  await page.waitForURL(new RegExp(doc.id));
  await saved(page);
  await expect(page.getByRole('button', { name: /Account menu/ })).toBeVisible();
  await expect(body(page)).toHaveText('');
  const o = await raw(ada.api, ws.id, doc.id);
  await body(page).click();
  await page.keyboard.type('Bo writes.');
  await saved(page);
  await expect.poll(() => o.paragraphs()).toEqual(['Bo writes.']);
  await signOut(page);
  await page.waitForURL(/\/login/);
  // Bo's copy is gone; Ada's, with unsent edits, is not Bo's to delete.
  await expect.poll(() => localDbs(page)).toEqual([`syncspace-local:${ada.api.userId}`]);

  await browserSignIn(page, ada.email, url);
  await saved(page);
  await expect(body(page)).toContainText('Unsent by Ada.');
  await expect(body(page)).toContainText('Bo writes.');
  await expect.poll(() => o.paragraphs().join('|')).toContain('Unsent by Ada.');
});

test('another account signing in in a second tab closes the first person’s tab at once', async ({
  page,
  newPerson,
}) => {
  const ada = await newPerson('Ada Lovelace');
  const bo = await newPerson('Bo Peep');
  const ws = await createWorkspace(ada.api);
  const doc = await ok<Doc>(await ada.api.post(docs(ws.id), { title: 'Ada’s' }), 201);
  await browserSignIn(page, ada.email, `/w/${ws.slug}/d/${doc.id}`);
  await saved(page);
  await body(page).click();
  await page.keyboard.type('Ada here.');
  await saved(page);

  const other = await page.context().newPage();
  await page.context().clearCookies(); // the browser's session is gone; Ada's tab still runs
  await other.goto('/login');
  await signInHere(other, bo.email);
  await expect(other.getByRole('heading', { name: /^Welcome,/ })).toBeVisible();
  await page.waitForURL(/\/login\?notice=switched/);
  await expect(page.getByText('Ada here.')).toHaveCount(0);
  await expect(other.getByRole('heading', { name: /^Welcome,/ })).toBeVisible();
});

test('signing out offline: warned, this device’s copy is deleted, and the session is not restored later', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const ws = await createWorkspace(owner.api);
  const doc = await ok<Doc>(await owner.api.post(docs(ws.id), { title: 'Bye' }), 201);
  const net = await network(page.context());
  await browserSignIn(page, owner.email, `/w/${ws.slug}/d/${doc.id}`);
  await saved(page);
  await net.off();
  await expect(banner(page)).toBeVisible();
  await signOut(page);
  const dialog = page.getByRole('dialog', { name: 'Sign out while offline?' });
  await expect(dialog).toContainText('until it expires');
  await dialog.getByRole('button', { name: 'Sign out anyway' }).click();
  await expect(page.getByText("You're signed out")).toBeVisible();
  await expect.poll(() => localDbs(page)).toEqual([]);

  await net.on();
  await page.waitForURL(/\/login/, { timeout: 30_000 });
  await page.goto(`/w/${ws.slug}/d/${doc.id}`);
  await page.waitForURL(/\/login/); // a reload does not bring the session back
});

test('edits that could not be stored on the device survive an expiry in the open tab and sync after signing in', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const ws = await createWorkspace(owner.api);
  const doc = await ok<Doc>(await owner.api.post(docs(ws.id), { title: 'Full disk' }), 201);
  // As in local-persistence.spec.ts: the failure is injected where the browser would raise it.
  await page.addInitScript(() => {
    const w = window as unknown as { __failWrites?: boolean };
    for (const m of ['add', 'put'] as const) {
      const real = IDBObjectStore.prototype[m];
      IDBObjectStore.prototype[m] = function (
        this: IDBObjectStore,
        ...args: [unknown, IDBValidKey?]
      ) {
        if (w.__failWrites)
          throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        return real.apply(this, args);
      };
    }
  });
  const net = await network(page.context());
  await browserSignIn(page, owner.email, `/w/${ws.slug}/d/${doc.id}`);
  await saved(page);
  await page.evaluate(
    () => ((window as unknown as { __failWrites?: boolean }).__failWrites = true),
  );
  await net.off();
  await expect(banner(page)).toBeVisible();
  await body(page).click();
  await page.keyboard.type('Only in memory.');
  await expect(status(page)).toHaveAttribute('data-local', 'failed');
  await expireSession(page.context());
  await expect(page.getByText('Your session has ended')).toBeVisible({ timeout: 20_000 });
  await net.on();
  await page.waitForURL(/\/login/, { timeout: 30_000 });
  await expect(page.getByText(/Keep this tab open/)).toBeVisible();
  await signInHere(page, owner.email); // the disk is still full
  await page.waitForURL(new RegExp(doc.id));
  await saved(page);
  await expect(body(page)).toHaveText('Only in memory.');
  const o = await raw(owner.api, ws.id, doc.id);
  expect(o.paragraphs()).toEqual(['Only in memory.']);
});
