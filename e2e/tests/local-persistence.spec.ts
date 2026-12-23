import { chromium, type BrowserContext, type Page, type WebSocketRoute } from '@playwright/test';
import { PASSWORD } from '../support/accounts';
import { addMember, browserSignIn, createWorkspace, ok } from '../support/api';
import {
  body,
  type Doc,
  docs,
  grantAccess,
  openPage,
  pageReloadRefused,
  rawClients,
  status,
} from '../support/documents';
import { expect, test } from '../support/fixtures';

/**
 * Phase 6 M2: edits are stored on this device (IndexedDB) as they happen and come back after a
 * reload, a closed tab or a browser restart; "Saved" still means the server confirmed them. The
 * collaboration connection is cut in the browser (HTTP keeps working, so the app itself loads):
 * offline start and the service worker are later milestones.
 */

const raw = rawClients((fn) => test.afterEach(fn));

/** Cuts and restores the page's connection to the collaboration server. */
async function collabLink(ctx: BrowserContext) {
  let cut = false;
  const live = new Set<WebSocketRoute>();
  await ctx.routeWebSocket(/ws:\/\/localhost:1234/, (ws) => {
    if (cut) return void ws.close();
    live.add(ws);
    ws.connectToServer();
  });
  return {
    async cut() {
      cut = true;
      for (const r of live) await r.close();
      live.clear();
    },
    restore() {
      cut = false;
    },
  };
}

/** The `online` event: the page reconnects at once instead of waiting for its backoff. */
async function backOnline(page: Page) {
  await page.context().setOffline(true);
  await page.context().setOffline(false);
}

const localDbs = (page: Page) =>
  page.evaluate(async () =>
    (await indexedDB.databases())
      .map((d) => d.name ?? '')
      .filter((n) => n.startsWith('syncspace-local:'))
      .sort(),
  );

/** The pages this user's local store holds (read directly, without creating anything). */
const localDocIds = (page: Page, userId: string) =>
  page.evaluate(async (name) => {
    if (!(await indexedDB.databases()).some((d) => d.name === name)) return [];
    return new Promise<string[]>((resolve, reject) => {
      const r = indexedDB.open(name);
      r.onerror = () => reject(r.error);
      r.onsuccess = () => {
        const db = r.result;
        const g = db.transaction('docs').objectStore('docs').getAllKeys();
        g.onsuccess = () => {
          db.close();
          resolve(g.result.map(String));
        };
      };
    });
  }, `syncspace-local:${userId}`);

test('a reload while the collaboration server is unreachable brings unsynced edits back; they are saved once it is back', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const ws = await createWorkspace(owner.api);
  const doc = await ok<Doc>(await owner.api.post(docs(ws.id), { title: 'Field notes' }), 201);
  const net = await collabLink(page.context());
  await browserSignIn(page, owner.email, `/w/${ws.slug}/d/${doc.id}`);
  await expect(status(page)).toHaveAttribute('data-status', 'saved');
  await body(page).click();
  await page.keyboard.type('Before.');
  await expect(status(page)).toHaveAttribute('data-status', 'saved');

  await net.cut();
  await expect(status(page)).toHaveAttribute('data-status', 'reconnecting');
  await page.keyboard.type(' Written offline.');
  await expect(status(page)).toHaveAttribute('data-local', 'stored');
  await expect(status(page)).toContainText('stored on this device');
  const o = await raw(owner.api, ws.id, doc.id);
  expect(o.paragraphs()).toEqual(['Before.']);

  // No leave-page prompt is needed: every waiting change is stored on this device.
  await page.reload();
  await expect(body(page)).toHaveText('Before. Written offline.'); // from this device
  await expect(status(page)).toHaveAttribute('data-local', 'stored');
  await expect(status(page)).toHaveAttribute('data-status', /connecting|reconnecting/);
  await expect(body(page)).toHaveAttribute('contenteditable', 'false'); // until the server answers
  expect(o.paragraphs()).toEqual(['Before.']);

  net.restore();
  await backOnline(page);
  await expect(status(page)).toHaveAttribute('data-status', 'saved', { timeout: 30_000 });
  await expect(body(page)).toHaveAttribute('contenteditable', 'true');
  await expect.poll(() => o.paragraphs()).toEqual(['Before. Written offline.']);
  const fresh = await raw(owner.api, ws.id, doc.id);
  expect(fresh.paragraphs()).toEqual(['Before. Written offline.']); // stored exactly once
});

test('closing the tab with unsynced edits: reopening the page sends them', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const ws = await createWorkspace(owner.api);
  const doc = await ok<Doc>(await owner.api.post(docs(ws.id), { title: 'Trip' }), 201);
  const url = `/w/${ws.slug}/d/${doc.id}`;
  const net = await collabLink(page.context());
  await browserSignIn(page, owner.email, url);
  await expect(status(page)).toHaveAttribute('data-status', 'saved');
  await net.cut();
  await expect(status(page)).toHaveAttribute('data-status', 'reconnecting');
  await body(page).click();
  await page.keyboard.type('Typed, then the tab was closed.');
  await expect(status(page)).toHaveAttribute('data-local', 'stored');
  await page.close();

  net.restore();
  const again = await page.context().newPage();
  await again.goto(url);
  await expect(status(again)).toHaveAttribute('data-status', 'saved', { timeout: 30_000 });
  await expect(body(again)).toHaveText('Typed, then the tab was closed.');
  const o = await raw(owner.api, ws.id, doc.id);
  expect(o.paragraphs()).toEqual(['Typed, then the tab was closed.']);
});

test('a browser restart keeps unsynced edits; they are saved after it', async ({
  newPerson,
}, testInfo) => {
  const owner = await newPerson('Olivia Owner');
  const ws = await createWorkspace(owner.api);
  const doc = await ok<Doc>(await owner.api.post(docs(ws.id), { title: 'Journal' }), 201);
  const url = `/w/${ws.slug}/d/${doc.id}`;
  const dir = testInfo.outputPath('profile');
  const launch = () =>
    chromium.launchPersistentContext(dir, {
      ...(process.env.PW_CHANNEL ? { channel: process.env.PW_CHANNEL } : {}),
      baseURL: 'http://localhost:3000',
    });

  let ctx = await launch();
  const net = await collabLink(ctx);
  let page = ctx.pages()[0] ?? (await ctx.newPage());
  // "Remember me": the session survives the restart (a session cookie would not).
  await ok(
    await page.request.post('/api/v1/auth/login', {
      data: { email: owner.email, password: PASSWORD, rememberMe: true },
    }),
  );
  await page.goto(url);
  await expect(status(page)).toHaveAttribute('data-status', 'saved');
  await net.cut();
  await expect(status(page)).toHaveAttribute('data-status', 'reconnecting');
  await body(page).click();
  await page.keyboard.type('Written before the restart.');
  await expect(status(page)).toHaveAttribute('data-local', 'stored');
  await ctx.close(); // the browser quits

  ctx = await launch();
  try {
    page = ctx.pages()[0] ?? (await ctx.newPage());
    await page.goto(url);
    await expect(status(page)).toHaveAttribute('data-status', 'saved', { timeout: 30_000 });
    await expect(body(page)).toHaveText('Written before the restart.');
    const o = await raw(owner.api, ws.id, doc.id);
    expect(o.paragraphs()).toEqual(['Written before the restart.']);
  } finally {
    await ctx.close();
  }
});

test('signing out deletes this device’s copy; the next account in the browser sees none of it', async ({
  page,
  newPerson,
}) => {
  const ada = await newPerson('Ada Lovelace');
  const bo = await newPerson('Bo Peep');
  const wsA = await createWorkspace(ada.api);
  const docA = await ok<Doc>(await ada.api.post(docs(wsA.id), { title: 'Ada only' }), 201);
  const wsB = await createWorkspace(bo.api);
  const docB = await ok<Doc>(await bo.api.post(docs(wsB.id), { title: 'Bo only' }), 201);

  await browserSignIn(page, ada.email, `/w/${wsA.slug}/d/${docA.id}`);
  await expect(status(page)).toHaveAttribute('data-status', 'saved');
  await body(page).click();
  await page.keyboard.type('Private to Ada.');
  await expect(status(page)).toHaveAttribute('data-status', 'saved');
  await expect.poll(() => localDbs(page)).toEqual([`syncspace-local:${ada.api.userId}`]);
  await expect.poll(() => localDocIds(page, ada.api.userId)).toContain(docA.id);

  await page.getByRole('button', { name: /Account menu/ }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await page.waitForURL(/\/login/);
  await expect.poll(() => localDbs(page)).toEqual([]);

  await browserSignIn(page, bo.email, `/w/${wsB.slug}/d/${docB.id}`);
  await expect(status(page)).toHaveAttribute('data-status', 'saved');
  await body(page).click();
  await page.keyboard.type('Bo writes.');
  await expect(status(page)).toHaveAttribute('data-status', 'saved');
  await expect.poll(() => localDbs(page)).toEqual([`syncspace-local:${bo.api.userId}`]);
  await expect.poll(() => localDocIds(page, bo.api.userId)).toEqual([docB.id]);
});

test('signing out with unsynced edits asks first; confirming deletes them from this device', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const ws = await createWorkspace(owner.api);
  const doc = await ok<Doc>(await owner.api.post(docs(ws.id), { title: 'Draft' }), 201);
  const net = await collabLink(page.context());
  await browserSignIn(page, owner.email, `/w/${ws.slug}/d/${doc.id}`);
  await expect(status(page)).toHaveAttribute('data-status', 'saved');
  await net.cut();
  await expect(status(page)).toHaveAttribute('data-status', 'reconnecting');
  await body(page).click();
  await page.keyboard.type('Never synced.');
  await expect(status(page)).toHaveAttribute('data-local', 'stored');

  await page.getByRole('button', { name: /Account menu/ }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  const dialog = page.getByRole('dialog', { name: 'Sign out with unsaved changes?' });
  await expect(dialog).toContainText('deleted from this device and lost');
  await dialog.getByRole('button', { name: 'Sign out anyway' }).click();
  await page.waitForURL(/\/login/);
  await expect.poll(() => localDbs(page)).toEqual([]);
});

/*
 * Chromium did not refuse small writes under an overridden quota (the M0 spike reached the real
 * quota only with megabytes of incompressible data), so the failure is injected where the browser
 * would raise it: the object store's writes throw QuotaExceededError, as a full disk makes them.
 */
test('storing on this device failing is shown as such, never as stored; the server still saves', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const ws = await createWorkspace(owner.api);
  const doc = await ok<Doc>(await owner.api.post(docs(ws.id), { title: 'Full disk' }), 201);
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
  const net = await collabLink(page.context());
  await browserSignIn(page, owner.email, `/w/${ws.slug}/d/${doc.id}`);
  await expect(status(page)).toHaveAttribute('data-status', 'saved');
  await page.evaluate(
    () => ((window as unknown as { __failWrites?: boolean }).__failWrites = true),
  );
  await net.cut();
  await expect(status(page)).toHaveAttribute('data-status', 'reconnecting');
  await body(page).click();
  await page.keyboard.type('Cannot be stored here.');
  await expect(status(page)).toHaveAttribute('data-local', 'failed');
  await expect(status(page)).toContainText('Storage failed');
  await expect(status(page)).toHaveAttribute('title', /storage on this device is full/);
  await expect(status(page)).not.toContainText('· stored on this device'); // the "stored" label
  await expect(status(page)).toContainText("couldn't be stored on this device");

  net.restore();
  await backOnline(page);
  await expect(status(page)).toHaveAttribute('data-status', 'saved', { timeout: 30_000 });
  const o = await raw(owner.api, ws.id, doc.id);
  expect(o.paragraphs()).toEqual(['Cannot be stored here.']);
});

test('losing access to a page deletes its copy on this device', async ({ browser, newPerson }) => {
  const owner = await newPerson('Olivia Owner');
  const editor = await newPerson('Eddie Editor');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, editor.api, 'EDITOR');
  const doc = await ok<Doc>(
    await owner.api.post(docs(ws.id), { title: 'Secret', visibility: 'PRIVATE' }),
    201,
  );
  await grantAccess(owner.api, ws.id, doc.id, editor.api.userId, 'EDIT');
  const page = await openPage(browser, editor.email, `/w/${ws.slug}/d/${doc.id}`);
  await body(page).click();
  await page.keyboard.type('Draft by Eddie');
  await expect(status(page)).toHaveAttribute('data-status', 'saved');
  await expect.poll(() => localDocIds(page, editor.api.userId)).toContain(doc.id);

  const refused = pageReloadRefused(page, doc.id);
  await ok(await owner.api.delete(`${docs(ws.id)}/${doc.id}/access/${editor.api.userId}`));
  await refused;
  await expect(page.getByText("You don't have access to this page anymore")).toBeVisible();
  await expect.poll(() => localDocIds(page, editor.api.userId)).not.toContain(doc.id);
  await page.context().close();
});
