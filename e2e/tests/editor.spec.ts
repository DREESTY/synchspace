import { type ChildProcess, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Browser, Page, WebSocketRoute } from '@playwright/test';
import { TestClient } from '../../apps/collab/test/support/client';
import { type Api, addMember, browserSignIn, createWorkspace, ok } from '../support/api';
import { expect, test } from '../support/fixtures';

/**
 * The collaborative editor (Phase 4 M6) in real browsers against the real stack: the page's body
 * through the collab server into Postgres, permissions decided by the backend, revocation over
 * Redis. Setup goes through the API; what is under test is driven in the browser. Where the
 * server's side matters (writes it must refuse, what it stored) a raw protocol client checks it.
 */

const COLLAB_WS = 'ws://localhost:1234';
const room = (ws: string, doc: string) => `ws:${ws}:doc:${doc}`;
const docs = (ws: string) => `/api/v1/workspaces/${ws}/documents`;

interface Doc {
  id: string;
  version: number;
}

let clients: TestClient[] = [];
test.afterEach(async () => {
  for (const c of clients) await c.disconnect().catch(() => {});
  clients = [];
});

async function raw(api: Api, ws: string, doc: string, url = COLLAB_WS): Promise<TestClient> {
  const c = await TestClient.open(url, room(ws, doc), api.token);
  clients.push(c);
  return c;
}

async function share(owner: Api, ws: string, doc: string, userId: string, access: string) {
  await ok(
    await owner.request.put(`${docs(ws)}/${doc}/access/${userId}`, {
      headers: { Authorization: `Bearer ${owner.token}` },
      data: { access },
    }),
  );
}

const body = (page: Page) => page.getByRole('textbox', { name: 'Page content' });
const status = (page: Page) => page.locator('[role="status"][data-status]');

async function openPage(browser: Browser, email: string, url: string): Promise<Page> {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await browserSignIn(page, email, url);
  return page;
}

test('write and format a page; it is saved, and still there after a reload', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const ws = await createWorkspace(owner.api);
  const doc = await ok<Doc>(await owner.api.post(docs(ws.id), { title: 'Launch plan' }), 201);
  await browserSignIn(page, owner.email, `/w/${ws.slug}/d/${doc.id}`);

  await expect(status(page)).toHaveAttribute('data-status', 'saved');
  await expect(page.getByRole('toolbar', { name: 'Formatting' })).toBeVisible();
  const ed = body(page);
  await ed.click();

  // The slash menu, then marks by shortcut and from the toolbar.
  await page.keyboard.type('/head');
  await page
    .getByRole('listbox', { name: 'Insert block' })
    .getByRole('option', { name: /Heading 2/ })
    .click();
  await page.keyboard.type('Goals');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Ship ');
  await page.keyboard.press('ControlOrMeta+b');
  await page.keyboard.type('bold');
  await page.keyboard.press('ControlOrMeta+b');
  await page.keyboard.type(' and ');
  await page.keyboard.press('ControlOrMeta+i');
  await page.keyboard.type('italic');
  await page.keyboard.press('ControlOrMeta+i');
  await page.keyboard.press('Enter');
  await page.keyboard.type('[ ] ');
  await page.keyboard.type('a task');
  await expect(ed.locator('h2')).toHaveText('Goals');
  await expect(ed.locator('strong')).toHaveText('bold');
  await expect(ed.locator('em')).toHaveText('italic');
  await expect(ed.locator('ul[data-type="taskList"] li > div')).toHaveText('a task');
  await expect(ed.getByRole('checkbox', { name: /a task/ })).not.toBeChecked();

  // A link through the dialog: an unsafe address is refused.
  await ed.locator('strong').dblclick();
  await page.getByRole('button', { name: /^Link/ }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Add link' });
  await dialog.getByRole('textbox').fill('javascript:alert(1)');
  await dialog.getByRole('button', { name: /Save|Apply|Add/ }).click();
  await expect(dialog.getByText(/Use a web address/)).toBeVisible();
  await dialog.getByRole('textbox').fill('example.com/plan');
  await dialog.getByRole('button', { name: /Save|Apply|Add/ }).click();
  await expect(ed.locator('a')).toHaveAttribute('href', 'https://example.com/plan');
  await expect(ed.locator('a')).toHaveAttribute('rel', 'noopener noreferrer nofollow');

  // "Saved" is the server's commit acknowledgement; the stored state proves it.
  await expect(status(page)).toHaveAttribute('data-status', 'saved');
  const check = await raw(owner.api, ws.id, doc.id);
  expect(check.paragraphs()).toEqual(['Goals', 'Ship bold and italic', 'a task']);

  // The title is page metadata: edited in place, saved over the REST API.
  const title = page.getByRole('textbox', { name: 'Page title' });
  await title.fill('Launch plan v2');
  await title.press('Enter');
  await expect(
    page.getByRole('tree', { name: 'Pages' }).getByRole('treeitem', { name: 'Launch plan v2' }),
  ).toBeVisible();

  await page.reload();
  await expect(body(page).locator('h2')).toHaveText('Goals');
  await expect(body(page).locator('a')).toHaveAttribute('href', 'https://example.com/plan');
  await expect(page.getByRole('textbox', { name: 'Page title' })).toHaveValue('Launch plan v2');
});

test('two people edit the same page at once: both see each other and every change', async ({
  browser,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const editor = await newPerson('Eddie Editor');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, editor.api, 'EDITOR');
  const doc = await ok<Doc>(await owner.api.post(docs(ws.id), { title: 'Notes' }), 201);
  const url = `/w/${ws.slug}/d/${doc.id}`;

  const a = await openPage(browser, owner.email, url);
  const b = await openPage(browser, editor.email, url);
  await expect(status(a)).toHaveAttribute('data-status', 'saved');
  await expect(status(b)).toHaveAttribute('data-status', 'saved');

  // Presence: each sees the other by name, with a labelled caret once they type.
  await expect(a.getByRole('group', { name: 'Also here: Eddie Editor' })).toBeVisible();
  await expect(b.getByRole('group', { name: 'Also here: Olivia Owner' })).toBeVisible();

  await body(a).click();
  await a.keyboard.type('From Olivia.');
  await expect(body(b)).toContainText('From Olivia.');
  await expect(b.locator('.collaboration-carets__label')).toHaveText('Olivia Owner');

  // Both type at the same time in different places: nothing is lost or overwritten.
  await body(b).click();
  await b.keyboard.press('ControlOrMeta+End');
  await b.keyboard.press('Enter');
  await Promise.all([
    a.keyboard.type(' Olivia again.', { delay: 15 }),
    b.keyboard.type('From Eddie.', { delay: 15 }),
  ]);
  for (const p of [a, b]) {
    await expect(body(p)).toContainText('From Olivia. Olivia again.');
    await expect(body(p)).toContainText('From Eddie.');
    await expect(status(p)).toHaveAttribute('data-status', 'saved');
  }
  const stored = await raw(owner.api, ws.id, doc.id);
  expect(stored.paragraphs()).toEqual(['From Olivia. Olivia again.', 'From Eddie.']);

  // Leaving removes the presence.
  await b.context().close();
  await expect(a.getByRole('group', { name: /Also here/ })).toHaveCount(0);
  await a.context().close();
});

test('viewers and commenters get a read-only page, and the server refuses their writes', async ({
  browser,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const viewer = await newPerson('Vera Viewer');
  const commenter = await newPerson('Cody Commenter');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, viewer.api, 'VIEWER');
  await addMember(owner.api, ws.id, commenter.api, 'EDITOR');
  const doc = await ok<Doc>(
    await owner.api.post(docs(ws.id), { title: 'Policy', visibility: 'PRIVATE' }),
    201,
  );
  await share(owner.api, ws.id, doc.id, viewer.api.userId, 'VIEW');
  await share(owner.api, ws.id, doc.id, commenter.api.userId, 'COMMENT');
  const o = await raw(owner.api, ws.id, doc.id);
  o.typeParagraph('Original text');
  await o.waitPersisted();

  const url = `/w/${ws.slug}/d/${doc.id}`;
  for (const [person, notice] of [
    [viewer, /You can view this page/],
    [commenter, /You can comment on this page, so it opens read-only/],
  ] as const) {
    const page = await openPage(browser, person.email, url);
    await expect(body(page)).toContainText('Original text');
    await expect(page.getByText(notice)).toBeVisible();
    await expect(body(page)).toHaveAttribute('contenteditable', 'false');
    await expect(page.getByRole('toolbar', { name: 'Formatting' })).toHaveCount(0);
    // Not even a rename: the title is plain text for them.
    await expect(page.getByRole('textbox', { name: 'Page title' })).toHaveCount(0);
    await body(page).click();
    await page.keyboard.type('vandalism');
    await expect(body(page)).not.toContainText('vandalism');
    await page.context().close();

    // Hidden buttons aren't the protection: a client that writes anyway is refused.
    const sneaky = await raw(person.api, ws.id, doc.id);
    expect(sneaky.scope).toBe('readonly');
    sneaky.typeParagraph('forced write');
    await new Promise((r) => setTimeout(r, 500));
  }
  expect(o.paragraphs()).toEqual(['Original text']);
  const fresh = await raw(owner.api, ws.id, doc.id);
  expect(fresh.paragraphs()).toEqual(['Original text']);
});

test('revoking access closes the open page and nothing more reaches it', async ({
  browser,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const editor = await newPerson('Eddie Editor');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, editor.api, 'EDITOR');
  const doc = await ok<Doc>(
    await owner.api.post(docs(ws.id), { title: 'Secret', visibility: 'PRIVATE' }),
    201,
  );
  await share(owner.api, ws.id, doc.id, editor.api.userId, 'EDIT');

  const page = await openPage(browser, editor.email, `/w/${ws.slug}/d/${doc.id}`);
  await body(page).click();
  await page.keyboard.type('Draft by Eddie');
  await expect(status(page)).toHaveAttribute('data-status', 'saved');

  await ok(await owner.api.delete(`${docs(ws.id)}/${doc.id}/access/${editor.api.userId}`));
  await expect(page.getByText("You don't have access to this page anymore")).toBeVisible();
  await expect(body(page)).toHaveCount(0); // the content is gone from the screen

  // The owner keeps writing; none of it reaches the closed page (no silent reconnect).
  const o = await raw(owner.api, ws.id, doc.id);
  o.typeParagraph('After revocation');
  await o.waitPersisted();
  await page.waitForTimeout(1500);
  await expect(page.getByText('After revocation')).toHaveCount(0);
  expect(o.paragraphs()).toEqual(['After revocation', 'Draft by Eddie']);
  await page.context().close();
});

test('losing the connection keeps changes until the server confirms them, and sends each once', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const ws = await createWorkspace(owner.api);
  const doc = await ok<Doc>(await owner.api.post(docs(ws.id), { title: 'Flaky' }), 201);

  // The page's socket through a switch we control; off means the network is gone.
  let cut = false;
  const live = new Set<WebSocketRoute>();
  await page.routeWebSocket(/ws:\/\/localhost:1234/, (ws) => {
    if (cut) return void ws.close();
    live.add(ws);
    ws.connectToServer();
  });
  await browserSignIn(page, owner.email, `/w/${ws.slug}/d/${doc.id}`);
  await expect(status(page)).toHaveAttribute('data-status', 'saved');
  await body(page).click();
  await page.keyboard.type('Before.');
  await expect(status(page)).toHaveAttribute('data-status', 'saved');

  // The connection drops: what is typed now is kept, never shown as saved.
  cut = true;
  for (const ws of live) await ws.close();
  live.clear();
  await expect(status(page)).toHaveAttribute('data-status', 'reconnecting');
  await page.keyboard.type(' During.');
  await expect(status(page)).toHaveAttribute('data-status', 'reconnecting');
  await expect(status(page)).toContainText(/Reconnecting/);

  // The browser goes offline too.
  await page.context().setOffline(true);
  await expect(status(page)).toHaveAttribute('data-status', 'offline');
  await page.keyboard.type(' Offline.');
  const o = await raw(owner.api, ws.id, doc.id);
  expect(o.paragraphs()).toEqual(['Before.']);

  // Back: the waiting changes are sent, committed and acknowledged; each lands exactly once.
  cut = false;
  await page.context().setOffline(false);
  await expect(status(page)).toHaveAttribute('data-status', 'saved', { timeout: 20_000 });
  await expect.poll(() => o.paragraphs()).toEqual(['Before. During. Offline.']);
  const fresh = await raw(owner.api, ws.id, doc.id);
  expect(fresh.paragraphs()).toEqual(['Before. During. Offline.']);
  await page.reload();
  await expect(body(page)).toHaveText('Before. During. Offline.');
});

test('changes waiting for a lost connection survive moving to another page, and are saved on reconnect', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const ws = await createWorkspace(owner.api);
  const doc = await ok<Doc>(await owner.api.post(docs(ws.id), { title: 'Draft' }), 201);
  await ok<Doc>(await owner.api.post(docs(ws.id), { title: 'Elsewhere' }), 201);

  let cut = false;
  const live = new Set<WebSocketRoute>();
  await page.routeWebSocket(/ws:\/\/localhost:1234/, (ws) => {
    if (cut) return void ws.close();
    live.add(ws);
    ws.connectToServer();
  });
  await browserSignIn(page, owner.email, `/w/${ws.slug}/d/${doc.id}`);
  await expect(status(page)).toHaveAttribute('data-status', 'saved');

  cut = true;
  for (const r of live) await r.close();
  live.clear();
  // The collab connection is down (the page itself still loads: HTTP is fine).
  await expect(status(page)).toHaveAttribute('data-status', 'reconnecting');
  await body(page).click();
  await page.keyboard.type('Written on the train.');

  // In-app navigation: no beforeunload, the editor unmounts. The changes must not go with it.
  await page
    .getByRole('tree', { name: 'Pages' })
    .getByRole('treeitem', { name: 'Elsewhere' })
    .getByRole('link')
    .click();
  await expect(page.getByRole('textbox', { name: 'Page title' })).toHaveValue('Elsewhere');
  const o0 = await raw(owner.api, ws.id, doc.id);
  expect(o0.paragraphs()).toEqual([]); // not saved yet: nothing reached the server

  cut = false; // the earlier page's connection retries in the background and gets through
  const o = await raw(owner.api, ws.id, doc.id);
  await expect.poll(() => o.paragraphs(), { timeout: 40_000 }).toEqual(['Written on the train.']);
});

test('the collaboration server restarting mid-session loses nothing', async ({
  page,
  newPerson,
}) => {
  // Two server start-ups, and the client's reconnect backoff (up to 30 s) while it was down.
  test.setTimeout(150_000);
  const owner = await newPerson('Olivia Owner');
  const ws = await createWorkspace(owner.api);
  const doc = await ok<Doc>(await owner.api.post(docs(ws.id), { title: 'Restart' }), 201);

  // A collab server of this test's own (same backend, Postgres and Redis) on another port, so it
  // can be stopped and started; the page's socket is routed to it.
  const PORT = 1235;
  const collabDir = fileURLToPath(new URL('../../apps/collab', import.meta.url));
  let server: ChildProcess | undefined;
  const start = async () => {
    server = spawn(process.execPath, ['dist/index.js'], {
      cwd: collabDir,
      env: {
        ...process.env,
        COLLAB_PORT: String(PORT),
        BACKEND_URL: 'http://localhost:8080',
        LOG_LEVEL: 'warn',
      },
      stdio: 'ignore',
    });
    await expect
      .poll(
        async () => (await fetch(`http://localhost:${PORT}/health`).catch(() => null))?.ok ?? false,
        {
          timeout: 30_000,
        },
      )
      .toBe(true);
  };
  const stop = async () => {
    const s = server!;
    const exited = new Promise((r) => s.once('exit', r));
    s.kill('SIGTERM');
    await exited;
  };
  try {
    await start();
    // A small bridge: the page's socket to the test's server, byte for byte, closed together.
    await page.routeWebSocket(/ws:\/\/localhost:1234/, (route) => {
      const up = new WebSocket(`ws://localhost:${PORT}`);
      up.binaryType = 'arraybuffer';
      const queued: (string | Buffer)[] = [];
      up.onopen = () => queued.splice(0).forEach((m) => up.send(m));
      route.onMessage((m) => (up.readyState === WebSocket.OPEN ? up.send(m) : queued.push(m)));
      up.onmessage = (e) =>
        route.send(typeof e.data === 'string' ? e.data : Buffer.from(e.data as ArrayBuffer));
      up.onclose = () => void route.close().catch(() => {});
      route.onClose(() => up.close());
    });
    await browserSignIn(page, owner.email, `/w/${ws.slug}/d/${doc.id}`);
    await expect(status(page)).toHaveAttribute('data-status', 'saved');
    await body(page).click();
    await page.keyboard.type('Saved before the restart.');
    await expect(status(page)).toHaveAttribute('data-status', 'saved');

    await stop();
    await expect(status(page)).toHaveAttribute('data-status', 'reconnecting');
    await page.keyboard.type(' Typed while it was down.');
    await start();
    await expect(status(page)).toHaveAttribute('data-status', 'saved', { timeout: 75_000 });

    const check = await raw(owner.api, ws.id, doc.id, `ws://localhost:${PORT}`);
    expect(check.paragraphs()).toEqual(['Saved before the restart. Typed while it was down.']);
    await page.reload();
    await expect(body(page)).toHaveText('Saved before the restart. Typed while it was down.');
  } finally {
    if (server && server.exitCode === null) await stop();
  }
});

test('pasting hostile HTML keeps the text and drops scripts, handlers and unsafe links', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const ws = await createWorkspace(owner.api);
  const doc = await ok<Doc>(await owner.api.post(docs(ws.id), { title: 'Paste' }), 201);
  await browserSignIn(page, owner.email, `/w/${ws.slug}/d/${doc.id}`);
  await expect(status(page)).toHaveAttribute('data-status', 'saved');
  await body(page).click();

  const dialogs: string[] = [];
  page.on('dialog', (d) => {
    dialogs.push(d.message());
    void d.dismiss();
  });
  await body(page).evaluate((el) => {
    const html =
      '<p>Hello <b>world</b><img src=x onerror="window.__pwned=1">' +
      '<a href="javascript:alert(1)">click</a> <a href="https://example.com" onclick="alert(2)">ok</a></p>' +
      '<script>window.__pwned=2</script><iframe src="javascript:alert(3)"></iframe>' +
      '<p style="background:url(javascript:alert(4))"><span style="color:red">red?</span></p>';
    const data = new DataTransfer();
    data.setData('text/html', html);
    data.setData('text/plain', 'Hello world click ok red?');
    el.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
    );
  });

  const ed = body(page);
  await expect(ed).toContainText('Hello world');
  await expect(ed.locator('strong')).toHaveText('world');
  const html = await ed.innerHTML();
  for (const bad of ['<script', 'onerror', 'onclick', 'javascript:', '<iframe', '<img', 'style=']) {
    expect(html).not.toContain(bad);
  }
  await expect(ed.locator('a')).toHaveCount(1);
  await expect(ed.locator('a')).toHaveAttribute('href', 'https://example.com/');
  expect(await page.evaluate(() => (window as { __pwned?: number }).__pwned)).toBeUndefined();
  expect(dialogs).toEqual([]);

  // What was stored is what was shown: the dropped parts never reached the server.
  await expect(status(page)).toHaveAttribute('data-status', 'saved');
  await page.reload();
  await expect(body(page)).toContainText('Hello world');
  expect(await body(page).innerHTML()).not.toContain('javascript:');
});
