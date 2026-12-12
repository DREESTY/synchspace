import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Browser, Page } from '@playwright/test';
import { type Api, addMember, browserSignIn, createWorkspace, ok } from '../support/api';
import { expect, test } from '../support/fixtures';

/**
 * Attachments (Phase 4 M7) in real browsers against the real stack: files go from the browser to
 * MinIO through presigned URLs, the backend validates their bytes and decides access, and the
 * editor shows them from short-lived links.
 */

const fixture = (path: string) =>
  readFileSync(fileURLToPath(new URL(`../../backend/src/test/resources/${path}`, import.meta.url)));
const PNG = fixture('images/avatar.png');
const PDF = fixture('files/sample.pdf');

const docs = (ws: string) => `/api/v1/workspaces/${ws}/documents`;
const atts = (ws: string, doc: string) => `${docs(ws)}/${doc}/attachments`;

interface Doc {
  id: string;
}
interface Attachment {
  id: string;
  filename: string;
  kind: string;
}

const body = (page: Page) => page.getByRole('textbox', { name: 'Page content' });
const files = (page: Page) => page.getByRole('list', { name: 'Files' });

async function openPage(browser: Browser, email: string, url: string): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await browserSignIn(page, email, url);
  await expect(page.locator('[role="status"][data-status]')).toHaveAttribute(
    'data-status',
    'saved',
  );
  return page;
}

async function share(owner: Api, ws: string, doc: string, userId: string, access: string) {
  await ok(
    await owner.request.put(`${docs(ws)}/${doc}/access/${userId}`, {
      headers: { Authorization: `Bearer ${owner.token}` },
      data: { access },
    }),
  );
}

/** Uploads through the API, as the browser would (presign → PUT to storage → confirm). */
async function apiUpload(
  api: Api,
  ws: string,
  doc: string,
  name: string,
  type: string,
  data: Buffer,
) {
  const t = await ok<{ uploadId: string; url: string; headers: Record<string, string> }>(
    await api.post(`${atts(ws, doc)}/uploads`, {
      filename: name,
      contentType: type,
      size: data.length,
    }),
  );
  const put = await api.request.put(t.url, { headers: t.headers, data });
  expect(put.status()).toBe(200);
  return ok<Attachment>(await api.post(`${atts(ws, doc)}/uploads/${t.uploadId}/confirm`), 201);
}

/** A paste or drop carrying files, as the browser delivers it. */
async function dispatchFiles(
  page: Page,
  selector: string,
  kind: 'paste' | 'drop',
  list: { name: string; type: string; bytes: number[] }[],
) {
  await page.evaluate(
    ({ selector, kind, list }) => {
      const dt = new DataTransfer();
      for (const f of list)
        dt.items.add(new File([new Uint8Array(f.bytes)], f.name, { type: f.type }));
      const target = document.querySelector(selector)!;
      const r = target.getBoundingClientRect();
      const event =
        kind === 'paste'
          ? new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })
          : new DragEvent('drop', {
              dataTransfer: dt,
              bubbles: true,
              cancelable: true,
              clientX: r.left + 10,
              clientY: r.top + 10,
            });
      target.dispatchEvent(event);
    },
    { selector, kind, list },
  );
}

test('upload an image and a PDF in the editor: shown to everyone, listed in Files, downloadable', async ({
  browser,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const colleague = await newPerson('Cole League');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, colleague.api, 'EDITOR');
  const doc = await ok<Doc>(await owner.api.post(docs(ws.id), { title: 'Launch plan' }), 201);
  const url = `/w/${ws.slug}/d/${doc.id}`;
  const page = await openPage(browser, owner.email, url);

  await body(page).click();
  await page.keyboard.type('Architecture:');
  // Toolbar button → file picker.
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Insert image or PDF' }).click();
  await (
    await chooser
  ).setFiles([
    { name: 'diagram.png', mimeType: 'image/png', buffer: PNG },
    { name: 'Q3 report.pdf', mimeType: 'application/pdf', buffer: PDF },
  ]);

  const image = body(page).locator('figure[data-type="image"] img');
  await expect(image).toBeVisible({ timeout: 15_000 });
  await expect(image).toHaveJSProperty('naturalWidth', 64);
  const card = body(page).locator('[data-type="file-attachment"]');
  await expect(card).toContainText('Q3 report.pdf');
  await expect(card).toContainText(/PDF · \d+ B/);
  await expect(files(page).getByTestId('file-row')).toHaveCount(2);
  await expect(page.locator('[role="status"][data-status]')).toHaveAttribute(
    'data-status',
    'saved',
  );

  // The image's address is a short-lived signed link to storage, never stored in the page.
  const src = await image.getAttribute('src');
  expect(src).toContain('X-Amz-Signature');
  expect(src).toContain('X-Amz-Expires=60');

  // Download from the card: the server forces a download with the file's name.
  const download = page.waitForEvent('download');
  await card.getByRole('button', { name: 'Download Q3 report.pdf' }).click();
  expect((await download).suggestedFilename()).toBe('Q3 report.pdf');

  // A colleague sees both after opening the page, and after a reload.
  const other = await openPage(browser, colleague.email, url);
  await expect(body(other).locator('figure[data-type="image"] img')).toBeVisible();
  await expect(body(other).locator('[data-type="file-attachment"]')).toContainText('Q3 report.pdf');
  await other.reload();
  await expect(body(other).locator('figure[data-type="image"] img')).toBeVisible();
  await expect(files(other).getByTestId('file-row')).toHaveCount(2);
});

test('paste an image and drop a PDF; resize and align the image', async ({
  browser,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const ws = await createWorkspace(owner.api);
  const doc = await ok<Doc>(await owner.api.post(docs(ws.id), { title: 'Moodboard' }), 201);
  const page = await openPage(browser, owner.email, `/w/${ws.slug}/d/${doc.id}`);

  await body(page).click();
  await dispatchFiles(page, '.ss-prose', 'paste', [
    { name: 'pasted.png', type: 'image/png', bytes: [...PNG] },
  ]);
  const figure = body(page).locator('figure[data-type="image"]');
  await expect(figure.locator('img')).toBeVisible({ timeout: 15_000 });

  await dispatchFiles(page, '[aria-labelledby="files-heading"]', 'drop', [
    { name: 'dropped.pdf', type: 'application/pdf', bytes: [...PDF] },
  ]);
  await expect(files(page).getByTestId('file-row')).toHaveCount(2);
  await expect(files(page)).toContainText('dropped.pdf');

  // Select the image: its options are keyboard-reachable buttons.
  await figure.click();
  const options = page.getByRole('group', { name: 'Image options' });
  await options.getByRole('button', { name: '50% width' }).click();
  await options.getByRole('button', { name: 'Align right' }).click();
  await expect(figure).toHaveClass(/w-1\/2/);
  await expect(figure).toHaveClass(/ml-auto/);
  await options.getByLabel('Alt text').fill('Brand colours');
  await options.getByLabel('Alt text').press('Enter');
  await expect(figure.locator('img')).toHaveAttribute('alt', 'Brand colours');
  await page.reload();
  await expect(body(page).locator('figure[data-type="image"] img')).toHaveAttribute(
    'alt',
    'Brand colours',
  );
  await expect(body(page).locator('figure[data-type="image"]')).toHaveClass(/w-1\/2/);
});

test('a spoofed or unsupported file is refused with a clear message and leaves the page untouched', async ({
  browser,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const ws = await createWorkspace(owner.api);
  const doc = await ok<Doc>(await owner.api.post(docs(ws.id), { title: 'Inbox' }), 201);
  const page = await openPage(browser, owner.email, `/w/${ws.slug}/d/${doc.id}`);

  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Upload' }).click();
  await (
    await chooser
  ).setFiles([
    {
      name: 'cat.png',
      mimeType: 'image/png',
      buffer: Buffer.from('<!doctype html><script>alert(1)</script>'),
    },
    {
      name: 'logo.svg',
      mimeType: 'image/svg+xml',
      buffer: Buffer.from('<svg onload="alert(1)"/>'),
    },
  ]);
  const errors = page.getByTestId('upload-item').and(page.locator('[data-status="error"]'));
  await expect(errors).toHaveCount(2, { timeout: 15_000 });
  await expect(errors.filter({ hasText: 'cat.png' })).toContainText(
    /isn't a PNG, JPEG or WebP image or a PDF/,
  );
  await expect(errors.filter({ hasText: 'logo.svg' })).toContainText(
    /only PNG, JPEG and WebP images and PDF/,
  );
  await expect(page.getByText('No files yet')).toBeVisible();
  await expect(body(page).locator('figure, [data-type="file-attachment"]')).toHaveCount(0);
  const list = await ok<{ items: unknown[] }>(await owner.api.get(atts(ws.id, doc.id)));
  expect(list.items).toEqual([]);
});

test('viewers and commenters can see and download files but not upload or delete them', async ({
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
    await owner.api.post(docs(ws.id), { title: 'Contract', visibility: 'PRIVATE' }),
    201,
  );
  await share(owner.api, ws.id, doc.id, viewer.api.userId, 'VIEW');
  await share(owner.api, ws.id, doc.id, commenter.api.userId, 'COMMENT');
  await apiUpload(owner.api, ws.id, doc.id, 'signed.pdf', 'application/pdf', PDF);

  for (const person of [viewer, commenter]) {
    const page = await openPage(browser, person.email, `/w/${ws.slug}/d/${doc.id}`);
    await expect(files(page).getByTestId('file-row')).toHaveCount(1);
    await expect(page.getByRole('button', { name: 'Upload' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^Delete / })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Insert image or PDF' })).toHaveCount(0);
    const download = page.waitForEvent('download');
    await files(page).getByRole('button', { name: 'Download signed.pdf' }).click();
    expect((await download).suggestedFilename()).toBe('signed.pdf');
    await page.context().close();

    // Hidden buttons aren't the protection: the API refuses them.
    const r = await person.api.post(`${atts(ws.id, doc.id)}/uploads`, {
      filename: 'x.png',
      contentType: 'image/png',
      size: 10,
    });
    expect(r.status()).toBe(403);
  }
});

test('deleting a file asks first, then shows it as unavailable in the page; trash cuts access', async ({
  browser,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const ws = await createWorkspace(owner.api);
  const doc = await ok<Doc>(await owner.api.post(docs(ws.id), { title: 'Gallery' }), 201);
  const page = await openPage(browser, owner.email, `/w/${ws.slug}/d/${doc.id}`);

  await body(page).click();
  await dispatchFiles(page, '.ss-prose', 'paste', [
    { name: 'photo.png', type: 'image/png', bytes: [...PNG] },
  ]);
  await expect(body(page).locator('figure[data-type="image"] img')).toBeVisible({
    timeout: 15_000,
  });
  const att = (await ok<{ items: Attachment[] }>(await owner.api.get(atts(ws.id, doc.id))))
    .items[0]!;

  await files(page).getByRole('button', { name: 'Delete photo.png' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText("This can't be undone");
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(files(page).getByTestId('file-row')).toHaveCount(1);

  await files(page).getByRole('button', { name: 'Delete photo.png' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete file' }).click();
  await expect(page.getByText('No files yet')).toBeVisible();
  await page.reload();
  await expect(body(page).getByText(/This image was deleted, or you can't view it/)).toBeVisible();
  expect((await owner.api.get(`${atts(ws.id, doc.id)}/${att.id}/url`)).status()).toBe(404);

  // A page in the trash gives no access to its files until it is restored.
  const pdf = await apiUpload(owner.api, ws.id, doc.id, 'kept.pdf', 'application/pdf', PDF);
  expect((await owner.api.get(`${atts(ws.id, doc.id)}/${pdf.id}/url`)).status()).toBe(200);
  await ok(await owner.api.post(`${docs(ws.id)}/${doc.id}/trash`), 204);
  expect((await owner.api.get(`${atts(ws.id, doc.id)}/${pdf.id}/url`)).status()).toBe(404);
  await ok(await owner.api.post(`${docs(ws.id)}/${doc.id}/restore`), 204);
  expect((await owner.api.get(`${atts(ws.id, doc.id)}/${pdf.id}/url`)).status()).toBe(200);
});
