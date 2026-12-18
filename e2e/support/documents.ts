import type { Browser, Page } from '@playwright/test';
import { TestClient } from '../../apps/collab/test/support/client';
import { type Api, browserSignIn, ok } from './api';
import { expect } from './fixtures';

/**
 * Shared helpers for the document specs (Phase 4): pages, sharing, files, raw collaboration
 * clients and the editor's landmarks. Setup goes through the public API; what a spec is about is
 * driven in the browser.
 */

export const COLLAB_WS = 'ws://localhost:1234';
export const room = (ws: string, doc: string) => `ws:${ws}:doc:${doc}`;
export const docs = (ws: string) => `/api/v1/workspaces/${ws}/documents`;
export const atts = (ws: string, doc: string) => `${docs(ws)}/${doc}/attachments`;

export interface Doc {
  id: string;
  title: string;
  version: number;
  visibility: string;
  template: boolean;
  parentId?: string;
}
export interface Attachment {
  id: string;
  filename: string;
  kind: string;
}

/** The editor's content area, save status, Files list and page-header menu. */
export const body = (page: Page) => page.getByRole('textbox', { name: 'Page content' });
export const status = (page: Page) => page.locator('[role="status"][data-status]');
export const files = (page: Page) => page.getByRole('list', { name: 'Files' });
export const pageMenu = (page: Page, title: string) =>
  page.locator('article > header').getByRole('button', { name: `Actions for ${title}` });

/**
 * Resolves when the open page's own reload is refused (404): what follows a withdrawn access.
 * Start it before the change; a check made after it sees what stays on screen, not what shows
 * for the one round trip before that reload lands (post-Phase 5: the lost-access explanation
 * used to be replaced right then by "Page not available").
 */
export function pageReloadRefused(page: Page, doc: string) {
  return page.waitForResponse(
    (r) =>
      r.request().method() === 'GET' &&
      new URL(r.url()).pathname.endsWith(`/documents/${doc}`) &&
      r.status() === 404,
    { timeout: 15_000 },
  );
}

/** Creates a page (blank, or from `templateKey` / `templateId` / `duplicateOf`). */
export async function createDocument(
  api: Api,
  ws: string,
  data: {
    id?: string;
    title?: string;
    parentId?: string;
    visibility?: 'WORKSPACE' | 'PRIVATE';
    templateKey?: string;
    templateId?: string;
    duplicateOf?: string;
  } = {},
): Promise<Doc> {
  return ok<Doc>(await api.post(docs(ws), data), 201);
}

/** Gives (or changes) a member's access to a page. */
export async function grantAccess(
  owner: Api,
  ws: string,
  doc: string,
  userId: string,
  access: 'VIEW' | 'COMMENT' | 'EDIT',
): Promise<void> {
  await ok(
    await owner.request.put(`${docs(ws)}/${doc}/access/${userId}`, {
      headers: { Authorization: `Bearer ${owner.token}` },
      data: { access },
    }),
  );
}

/** A second person's browser: a fresh context, signed in, at `url`. */
export async function openPage(
  browser: Browser,
  email: string,
  url: string,
  opts: { waitSaved?: boolean } = {},
): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await browserSignIn(page, email, url);
  if (opts.waitSaved) await expect(status(page)).toHaveAttribute('data-status', 'saved');
  return page;
}

/** Uploads through the API, as the browser does: presign → PUT to storage → confirm. */
export async function uploadFile(
  api: Api,
  ws: string,
  doc: string,
  name: string,
  type: string,
  data: Buffer,
): Promise<Attachment> {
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

/**
 * Raw collaboration protocol clients (they bypass every check the browser makes), closed after
 * each test: call `rawClients()` at the top of a spec file.
 */
export function rawClients(registerAfterEach: (fn: () => Promise<void>) => void) {
  let open: TestClient[] = [];
  registerAfterEach(async () => {
    for (const c of open) await c.disconnect().catch(() => {});
    open = [];
  });
  return async (api: Api, ws: string, doc: string, url = COLLAB_WS): Promise<TestClient> => {
    const c = await TestClient.open(url, room(ws, doc), api.token);
    open.push(c);
    return c;
  };
}
