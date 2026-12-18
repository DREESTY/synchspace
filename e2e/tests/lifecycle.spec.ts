import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { type Api, addMember, createWorkspace, ok } from '../support/api';
import {
  atts,
  body,
  createDocument,
  type Doc,
  docs,
  files,
  openPage,
  pageMenu,
  rawClients,
  status,
  uploadFile,
} from '../support/documents';
import { expect, test } from '../support/fixtures';
import { sql } from '../support/services';
import { attachmentObjects } from '../support/storage';

/**
 * A page's whole life across every part of the stack (Phase 4 M9): the backend and Postgres
 * (pages, files, quota), MinIO (the files' objects), and the collaboration server (content and
 * its stored state). After each step the stores must agree: every attachment row has its object,
 * and every object belongs to a row or is queued for deletion.
 */

const resource = (path: string) =>
  readFileSync(fileURLToPath(new URL(`../../backend/src/test/resources/${path}`, import.meta.url)));
const PNG = resource('images/avatar.png');
const PDF = resource('files/sample.pdf');

const raw = rawClients((fn) => test.afterEach(fn));
const image = (page: Page) => body(page).locator('figure[data-type="image"] img');

interface Attachment {
  id: string;
}

/** Object keys the database knows: attachment rows, and keys queued for deletion. */
function databaseKeys(workspaceId: string): { rows: string[]; queued: string[] } {
  const list = (q: string) => (q ? q.split('\n').filter(Boolean).sort() : []);
  return {
    rows: list(sql(`select object_key from attachments where workspace_id = '${workspaceId}'`)),
    queued: list(
      sql(
        `select object_key from storage_deletions where object_key like 'ws/${workspaceId}/att/%'`,
      ),
    ),
  };
}

/** Every row has its object; every object has a row or a deletion entry (none left untracked). */
async function expectStoresAgree(workspaceId: string): Promise<string[]> {
  const objects = await attachmentObjects(workspaceId);
  const { rows, queued } = databaseKeys(workspaceId);
  for (const k of rows) expect(objects, `object for row ${k}`).toContain(k);
  for (const k of objects) expect([...rows, ...queued], `owner of object ${k}`).toContain(k);
  return rows;
}

const usedBytes = async (api: Api, ws: string) =>
  (await ok<{ usedBytes: number }>(await api.get(`/api/v1/workspaces/${ws}/storage`))).usedBytes;

/** A page with an image and a PDF in its content, written as the editor writes them. */
async function pageWithFiles(api: Api, ws: string, title: string) {
  const doc = await createDocument(api, ws, { title });
  const img = await uploadFile(api, ws, doc.id, 'diagram.png', 'image/png', PNG);
  const pdf = await uploadFile(api, ws, doc.id, 'brief.pdf', 'application/pdf', PDF);
  const w = await raw(api, ws, doc.id);
  w.typeParagraph(`${title}: the plan`);
  w.insertElement('image', { attachmentId: img.id, alt: 'diagram' });
  w.insertElement('fileAttachment', { attachmentId: pdf.id });
  await w.waitPersisted();
  await w.disconnect();
  return { doc, img, pdf };
}

const attachmentIds = async (api: Api, ws: string, doc: string) =>
  (await ok<{ items: Attachment[] }>(await api.get(atts(ws, doc)))).items.map((a) => a.id).sort();

test('a page from creation to purge: copies, shared editing, trash and restore, with database, storage and collab state in step', async ({
  browser,
  newPerson,
}) => {
  test.setTimeout(270_000); // includes up to 90 s for the storage-deletion job
  const owner = await newPerson('Olivia Owner');
  const colleague = await newPerson('Cole League');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, colleague.api, 'EDITOR');

  // A section with a page holding an image and a PDF.
  const section = await createDocument(owner.api, ws.id, { title: 'Handbook' });
  const { doc: source } = await pageWithFiles(owner.api, ws.id, 'Onboarding');
  await ok(
    await owner.api.post(`${docs(ws.id)}/${source.id}/move`, {
      parentId: section.id,
      version: source.version,
    }),
  );
  const before = await usedBytes(owner.api, ws.id);
  expect(before).toBe(PNG.length + PDF.length);
  expect(await expectStoresAgree(ws.id)).toHaveLength(2);

  // Duplicate and save as template in the browser.
  const page = await openPage(browser, owner.email, `/w/${ws.slug}/d/${source.id}`, {
    waitSaved: true,
  });
  await expect(image(page)).toBeVisible({ timeout: 15_000 });
  await pageMenu(page, 'Onboarding').click();
  await page.getByRole('menuitem', { name: /Save as template/ }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox', { name: 'Template name' }).fill('Onboarding template');
  await dialog.getByRole('button', { name: 'Save template' }).click();
  await expect(page.getByText('Saved as a template')).toBeVisible();
  await pageMenu(page, 'Onboarding').click();
  await page.getByRole('menuitem', { name: 'Duplicate' }).click();
  await expect(page.getByRole('textbox', { name: 'Page title' })).toHaveValue('Copy of Onboarding');
  await expect(image(page)).toBeVisible({ timeout: 15_000 });
  await expect(files(page).getByTestId('file-row')).toHaveCount(2);
  const copy = page.url().split('/d/')[1]!;
  // The copy sits right after the original, in the same section.
  const copyDoc = await ok<Doc>(await owner.api.get(`${docs(ws.id)}/${copy}`));
  expect(copyDoc.parentId).toBe(section.id);

  // Three pages, two files each, six rows and six objects; quota counts every copy.
  const templates = await ok<{ workspace: { id: string; title: string }[] }>(
    await owner.api.get(`/api/v1/workspaces/${ws.id}/templates`),
  );
  const tpl = templates.workspace.find((t) => t.title === 'Onboarding template')!;
  const ids = [source.id, copy, tpl.id];
  const all = new Set<string>();
  for (const d of ids) for (const a of await attachmentIds(owner.api, ws.id, d)) all.add(a);
  expect(all.size).toBe(6);
  expect(await expectStoresAgree(ws.id)).toHaveLength(6);
  expect(await usedBytes(owner.api, ws.id)).toBe(3 * before);

  // Two people edit the copy at once; each sees the other, and both changes are stored.
  const other = await openPage(browser, colleague.email, `/w/${ws.slug}/d/${copy}`, {
    waitSaved: true,
  });
  await body(page).click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type(' Owner was here.');
  await body(other).click();
  await other.keyboard.press('ControlOrMeta+Home');
  await other.keyboard.type('Colleague first. ');
  await expect(body(other)).toContainText('Owner was here.');
  await expect(body(page)).toContainText('Colleague first.');
  await expect(status(page)).toHaveAttribute('data-status', 'saved');
  await expect(status(other)).toHaveAttribute('data-status', 'saved');
  const stored = await raw(owner.api, ws.id, copy);
  const text = stored.doc.getXmlFragment('default').toString();
  expect(text).toContain('Owner was here.');
  expect(text).toContain('Colleague first.');
  await stored.disconnect();

  // Trash the original (with the browser), restore it, trash it again and delete it for good.
  await page.goto(`/w/${ws.slug}/d/${source.id}`);
  await pageMenu(page, 'Onboarding').click();
  await page.getByRole('menuitem', { name: 'Move to trash' }).click();
  await page
    .getByRole('dialog', { name: 'Move “Onboarding” to the trash?' })
    .getByRole('button', { name: 'Move to trash' })
    .click();
  // The copy is untouched: its own files still load.
  await other.reload();
  await expect(image(other)).toHaveJSProperty('naturalWidth', 64);
  await page.goto(`/w/${ws.slug}/documents/trash`);
  await page.getByRole('button', { name: 'Restore Onboarding' }).click();
  await expect(page.getByText('The trash is empty')).toBeVisible();
  // Restored into its section, with its files.
  expect((await ok<Doc>(await owner.api.get(`${docs(ws.id)}/${source.id}`))).parentId).toBe(
    section.id,
  );
  expect(await attachmentIds(owner.api, ws.id, source.id)).toHaveLength(2);

  await ok(await owner.api.post(`${docs(ws.id)}/${source.id}/trash`), 204);
  await page.reload();
  await page.getByRole('button', { name: 'Delete Onboarding for good' }).click();
  await page
    .getByRole('dialog', { name: 'Delete “Onboarding” for good?' })
    .getByRole('button', { name: 'Delete for good' })
    .click();
  // The confirmation is the toast's own title. A bare getByText also matched the page's header
  // ("…then they are deleted for good…"): it passed on that before the toast showed, and failed
  // strict mode once both were there (CI run 24).
  await expect(
    page.getByRole('status').getByText('Deleted for good', { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Delete Onboarding for good' })).toHaveCount(0);

  // Gone everywhere: rows, collaborative state, objects; quota back; copies intact.
  expect(sql(`select count(*) from documents where id = '${source.id}'`)).toBe('0');
  expect(sql(`select count(*) from document_updates where document_id = '${source.id}'`)).toBe('0');
  expect(sql(`select count(*) from document_snapshots where document_id = '${source.id}'`)).toBe(
    '0',
  );
  await expect
    // The backend's storage-deletion job runs every minute (`syncspace.attachments.deletion-interval`).
    .poll(async () => (await attachmentObjects(ws.id)).length, {
      timeout: 90_000,
      intervals: [2_000],
    })
    .toBe(4);
  expect(await expectStoresAgree(ws.id)).toHaveLength(4);
  expect(await usedBytes(owner.api, ws.id)).toBe(2 * before);
  await other.reload();
  await expect(image(other)).toHaveJSProperty('naturalWidth', 64);
  await expect(files(other).getByTestId('file-row')).toHaveCount(2);
});

test('copies of copies never opened get the original content and their own files; a source trashed before the first open leaves an empty page', async ({
  browser,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const ws = await createWorkspace(owner.api);
  const { doc: source } = await pageWithFiles(owner.api, ws.id, 'Roadmap');

  // A copy, and a copy of that copy, neither opened yet.
  const first = await createDocument(owner.api, ws.id, { duplicateOf: source.id });
  const second = await createDocument(owner.api, ws.id, { duplicateOf: first.id });
  const page = await openPage(browser, owner.email, `/w/${ws.slug}/d/${second.id}`, {
    waitSaved: true,
  });
  await expect(body(page)).toContainText('Roadmap: the plan');
  await expect(image(page)).toHaveJSProperty('naturalWidth', 64, { timeout: 15_000 });
  const secondIds = await attachmentIds(owner.api, ws.id, second.id);
  const firstIds = await attachmentIds(owner.api, ws.id, first.id);
  const sourceIds = await attachmentIds(owner.api, ws.id, source.id);
  expect(new Set([...secondIds, ...firstIds, ...sourceIds]).size).toBe(6);
  // The content points at the second copy's own files only.
  const check = await raw(owner.api, ws.id, second.id);
  const xml = check.doc.getXmlFragment('default').toString();
  for (const id of secondIds) expect(xml).toContain(id);
  for (const id of [...firstIds, ...sourceIds]) expect(xml).not.toContain(id);
  await check.disconnect();

  // A copy whose source is trashed before anyone opens it starts empty (documented behaviour:
  // the creator can no longer read the source); its files were copied when it was made.
  const late = await createDocument(owner.api, ws.id, { duplicateOf: source.id });
  await ok(await owner.api.post(`${docs(ws.id)}/${source.id}/trash`), 204);
  await page.goto(`/w/${ws.slug}/d/${late.id}`);
  await expect(status(page)).toHaveAttribute('data-status', 'saved');
  await expect(body(page)).not.toContainText('Roadmap');
  await expect(files(page).getByTestId('file-row')).toHaveCount(2);
  await expectStoresAgree(ws.id);
});
