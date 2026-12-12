import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Browser, Page } from '@playwright/test';
import { TestClient } from '../../apps/collab/test/support/client';
import {
  type Api,
  addMember,
  browserSignIn,
  createWorkspace,
  expectProblem,
  ok,
} from '../support/api';
import { expect, test } from '../support/fixtures';

/**
 * Templates, duplicates and the server's content rules (Phase 4 M8) in real browsers against the
 * real stack: the backend records where a new page's content comes from and copies its files; the
 * collab server writes the content when the page is first opened, and refuses updates that no
 * honest editor writes.
 */

const COLLAB_WS = 'ws://localhost:1234';
const room = (ws: string, doc: string) => `ws:${ws}:doc:${doc}`;
const docs = (ws: string) => `/api/v1/workspaces/${ws}/documents`;
const atts = (ws: string, doc: string) => `${docs(ws)}/${doc}/attachments`;
const PNG = readFileSync(
  fileURLToPath(new URL('../../backend/src/test/resources/images/avatar.png', import.meta.url)),
);

interface Doc {
  id: string;
  title: string;
  visibility: string;
  template: boolean;
}
interface Attachment {
  id: string;
  filename: string;
}
interface Templates {
  builtIn: { key: string; title: string }[];
  workspace: { id: string; title: string }[];
}

let clients: TestClient[] = [];
test.afterEach(async () => {
  for (const c of clients) await c.disconnect().catch(() => {});
  clients = [];
});

async function raw(api: Api, ws: string, doc: string): Promise<TestClient> {
  const c = await TestClient.open(COLLAB_WS, room(ws, doc), api.token);
  clients.push(c);
  return c;
}

const body = (page: Page) => page.getByRole('textbox', { name: 'Page content' });
const status = (page: Page) => page.locator('[role="status"][data-status]');
const files = (page: Page) => page.getByRole('list', { name: 'Files' });
/** The page header's menu (the sidebar has one per page too). */
const pageMenu = (page: Page, title: string) =>
  page.locator('article > header').getByRole('button', { name: `Actions for ${title}` });

async function openPage(browser: Browser, email: string, url: string): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await browserSignIn(page, email, url);
  return page;
}

async function upload(api: Api, ws: string, doc: string): Promise<Attachment> {
  const t = await ok<{ uploadId: string; url: string; headers: Record<string, string> }>(
    await api.post(`${atts(ws, doc)}/uploads`, {
      filename: 'diagram.png',
      contentType: 'image/png',
      size: PNG.length,
    }),
  );
  expect((await api.request.put(t.url, { headers: t.headers, data: PNG })).status()).toBe(200);
  return ok<Attachment>(await api.post(`${atts(ws, doc)}/uploads/${t.uploadId}/confirm`), 201);
}

test('start a page from a built-in template: its structure is there, and saved', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const ws = await createWorkspace(owner.api);
  await browserSignIn(page, owner.email, `/w/${ws.slug}/documents`);

  await page.getByRole('button', { name: 'From template' }).click();
  const dialog = page.getByRole('dialog');
  for (const t of ['Meeting notes', 'Project brief', 'Decision record', 'Weekly plan'])
    await expect(dialog.getByRole('button', { name: new RegExp(t) })).toBeVisible();
  await dialog.getByRole('button', { name: /Meeting notes/ }).click();

  await expect(page).toHaveURL(/\/d\/[0-9a-f-]{36}$/);
  await expect(page.getByRole('textbox', { name: 'Page title' })).toHaveValue('Meeting notes');
  await expect(body(page).locator('h2')).toHaveText([
    'Agenda',
    'Notes',
    'Decisions',
    'Action items',
  ]);
  await expect(body(page).locator('ul[data-type="taskList"]')).toHaveCount(1);
  await expect(status(page)).toHaveAttribute('data-status', 'saved');

  // Written once by the server, not by the browser: a reload shows the same, and editing works.
  await body(page).locator('h2').first().click();
  await page.keyboard.press('End');
  await page.keyboard.type(' for Monday');
  await expect(status(page)).toHaveAttribute('data-status', 'saved');
  await page.reload();
  await expect(body(page).locator('h2')).toHaveText([
    'Agenda for Monday',
    'Notes',
    'Decisions',
    'Action items',
  ]);
});

test('save a page as a template and duplicate it: content and images copied, files never shared', async ({
  browser,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const colleague = await newPerson('Cole League');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, colleague.api, 'EDITOR');
  const source = await ok<Doc>(await owner.api.post(docs(ws.id), { title: 'Launch plan' }), 201);
  const image = await upload(owner.api, ws.id, source.id);
  const writer = await raw(owner.api, ws.id, source.id);
  writer.typeParagraph('Steps to launch');
  writer.insertElement('image', { attachmentId: image.id, alt: 'diagram' });
  await writer.waitPersisted();
  await writer.disconnect();

  const page = await openPage(browser, owner.email, `/w/${ws.slug}/d/${source.id}`);
  await expect(body(page).locator('figure[data-type="image"] img')).toBeVisible({
    timeout: 15_000,
  });

  // Save as template: a separate page with its own copy; the original stays as it was.
  await pageMenu(page, 'Launch plan').click();
  await page.getByRole('menuitem', { name: /Save as template/ }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox', { name: 'Template name' }).fill('Launch checklist');
  await dialog.getByRole('button', { name: 'Save template' }).click();
  await expect(page.getByText('Saved as a template')).toBeVisible();

  const list = await ok<Templates>(await owner.api.get(`/api/v1/workspaces/${ws.id}/templates`));
  expect(list.builtIn.map((t) => t.key)).toEqual([
    'meeting-notes',
    'project-brief',
    'decision-record',
    'weekly-plan',
  ]);
  const tpl = list.workspace.find((t) => t.title === 'Launch checklist')!;
  expect(tpl).toBeTruthy();

  // A colleague uses it from the Templates page.
  const other = await openPage(browser, colleague.email, `/w/${ws.slug}/documents/templates`);
  await other.getByRole('button', { name: 'Use Launch checklist' }).click();
  await expect(other).toHaveURL(/\/d\/[0-9a-f-]{36}$/);
  await expect(body(other)).toContainText('Steps to launch');
  const img = body(other).locator('figure[data-type="image"] img');
  await expect(img).toBeVisible({ timeout: 15_000 });
  await expect(img).toHaveJSProperty('naturalWidth', 64);
  await expect(files(other).getByTestId('file-row')).toHaveCount(1);
  const fromTemplate = other.url().split('/d/')[1]!;

  // Duplicate from the page menu: "Copy of …", right after the original.
  await pageMenu(page, 'Launch plan').click();
  await page.getByRole('menuitem', { name: 'Duplicate' }).click();
  await expect(page.getByRole('textbox', { name: 'Page title' })).toHaveValue(
    'Copy of Launch plan',
  );
  await expect(body(page)).toContainText('Steps to launch');
  await expect(body(page).locator('figure[data-type="image"] img')).toBeVisible({
    timeout: 15_000,
  });
  const copy = page.url().split('/d/')[1]!;

  // Every copy has its own attachment row (and storage object); the content points at it.
  const ids = new Set<string>();
  for (const d of [source.id, tpl.id, fromTemplate, copy]) {
    const items = (await ok<{ items: Attachment[] }>(await owner.api.get(atts(ws.id, d)))).items;
    expect(items, d).toHaveLength(1);
    ids.add(items[0]!.id);
    const check = await raw(owner.api, ws.id, d);
    expect(check.doc.getXmlFragment('default').toString()).toContain(items[0]!.id);
  }
  expect(ids.size).toBe(4);

  // Trashing the original does not take the copies' files with it.
  await ok(await owner.api.post(`${docs(ws.id)}/${source.id}/trash`), 204);
  await other.reload();
  await expect(body(other).locator('figure[data-type="image"] img')).toHaveJSProperty(
    'naturalWidth',
    64,
  );
});

test('private templates stay private, and copies of private pages start private', async ({
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const adminUser = await newPerson('Adam Admin');
  const editor = await newPerson('Eddie Editor');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, adminUser.api, 'ADMIN');
  await addMember(owner.api, ws.id, editor.api, 'EDITOR');
  const diary = await ok<Doc>(
    await editor.api.post(docs(ws.id), { title: 'Diary', visibility: 'PRIVATE' }),
    201,
  );
  const w = await raw(editor.api, ws.id, diary.id);
  w.typeParagraph('my private notes');
  await w.waitPersisted();

  const tpl = await ok<Doc>(
    await editor.api.post(`${docs(ws.id)}/${diary.id}/save-as-template`, { title: 'My routine' }),
    201,
  );
  expect(tpl).toMatchObject({ template: true, visibility: 'PRIVATE' });

  // Not listed, not usable, not copyable by anyone else, admins and owners included.
  for (const other of [owner, adminUser]) {
    const list = await ok<Templates>(await other.api.get(`/api/v1/workspaces/${ws.id}/templates`));
    expect(list.workspace.map((t) => t.id)).not.toContain(tpl.id);
    // The same answer as for a page that doesn't exist: nothing tells it apart.
    await expectProblem(
      await other.api.post(docs(ws.id), { templateId: tpl.id }),
      404,
      'DOCUMENT_NOT_FOUND',
    );
    await expectProblem(
      await other.api.post(docs(ws.id), { duplicateOf: diary.id }),
      404,
      'DOCUMENT_NOT_FOUND',
    );
    const c = await raw(other.api, ws.id, tpl.id);
    expect(c.deniedReason).toBe('not-found');
  }

  // Its owner's copy is private; asking for a shared one is refused.
  await expectProblem(
    await editor.api.post(docs(ws.id), { templateId: tpl.id, visibility: 'WORKSPACE' }),
    400,
    'PRIVATE_SOURCE',
  );
  const mine = await ok<Doc>(await editor.api.post(docs(ws.id), { templateId: tpl.id }), 201);
  expect(mine.visibility).toBe('PRIVATE');
  const c = await raw(editor.api, ws.id, mine.id);
  expect(c.paragraphs()).toEqual(['my private notes']);
});

test('the collaboration server refuses content no editor writes, and nothing of it is kept', async ({
  browser,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const mallory = await newPerson('Mallory Editor');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, mallory.api, 'EDITOR');
  const doc = await ok<Doc>(await owner.api.post(docs(ws.id), { title: 'Shared' }), 201);
  const page = await openPage(browser, owner.email, `/w/${ws.slug}/d/${doc.id}`);
  await expect(status(page)).toHaveAttribute('data-status', 'saved');
  await body(page).click();
  await page.keyboard.type('Honest text.');
  await expect(status(page)).toHaveAttribute('data-status', 'saved');

  // A client that bypasses the editor: each attempt closes its connection, and is not relayed.
  for (const attempt of [
    (c: TestClient) => c.insertElement('script', {}, 'alert(1)'),
    (c: TestClient) => c.insertElement('paragraph', { style: 'position:fixed;inset:0' }, 'x'),
    (c: TestClient) => c.insertElement('image', { src: 'https://evil.example/p.png' }),
    (c: TestClient) => c.typeParagraph('hidden', 'other-root'),
  ]) {
    const m = await raw(mallory.api, ws.id, doc.id);
    expect(m.scope).toBe('read-write');
    attempt(m);
    expect(await m.waitClosed()).toBe('invalid-content');
  }

  await expect(body(page)).toHaveText('Honest text.');
  await expect(status(page)).toHaveAttribute('data-status', 'saved');
  await page.reload();
  await expect(body(page)).toHaveText('Honest text.');
  const fresh = await raw(owner.api, ws.id, doc.id);
  expect(fresh.paragraphs()).toEqual(['Honest text.']);
  expect([...fresh.doc.share.keys()]).toEqual(['default']);
});
