import type { Page } from '@playwright/test';
import { addMember, apiSignIn, createWorkspace, expectProblem, ok } from '../support/api';
import { PASSWORD } from '../support/accounts';
import {
  atts,
  body,
  createDocument,
  type Doc,
  docs,
  grantAccess,
  openPage,
  pageReloadRefused,
  rawClients,
  status,
  uploadFile,
} from '../support/documents';
import { expect, test } from '../support/fixtures';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Every kind of access change against a page that is open in a browser (Phase 4 M9): the change is
 * made through the API by someone else, and the open editor must follow at once, through the
 * Redis revocation channel and the collaboration server, without a reload. What the editor shows
 * is checked in the browser; what the server accepted is checked with a raw client.
 */

const raw = rawClients((fn) => test.afterEach(fn));
const PNG = readFileSync(
  fileURLToPath(new URL('../../backend/src/test/resources/images/avatar.png', import.meta.url)),
);
const gone = (page: Page) => page.getByText("You don't have access to this page anymore");

/** Types into the open editor and returns whether the server stored it. */
async function typeAndCheck(page: Page, text: string, check: () => Promise<string>) {
  await body(page).click();
  await page.keyboard.type(text);
  await page.waitForTimeout(1_000);
  return (await check()).includes(text);
}

test('a workspace role lowered to viewer makes an open page read-only at once', async ({
  browser,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const member = await newPerson('Eddie Editor');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, member.api, 'EDITOR');
  const doc = await createDocument(owner.api, ws.id, { title: 'Plans' });
  const page = await openPage(browser, member.email, `/w/${ws.slug}/d/${doc.id}`, {
    waitSaved: true,
  });
  await body(page).click();
  await page.keyboard.type('Before');
  await expect(status(page)).toHaveAttribute('data-status', 'saved');

  const list = await ok<{ items: { userId: string; version: number }[] }>(
    await owner.api.get(`/api/v1/workspaces/${ws.id}/members`),
  );
  const m = list.items.find((x) => x.userId === member.api.userId)!;
  await ok(
    await owner.api.patch(`/api/v1/workspaces/${ws.id}/members/${member.api.userId}`, {
      role: 'VIEWER',
      version: m.version,
    }),
  );
  await expect(body(page)).toHaveAttribute('contenteditable', 'false', { timeout: 10_000 });
  const o = await raw(owner.api, ws.id, doc.id);
  expect(await typeAndCheck(page, ' after', async () => o.paragraphs().join('\n'))).toBe(false);
  expect(o.paragraphs()).toEqual(['Before']);
});

test('making a page private closes it for everyone but its owner, and its files go with it', async ({
  browser,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const member = await newPerson('Eddie Editor');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, member.api, 'EDITOR');
  const doc = await createDocument(owner.api, ws.id, { title: 'Budget' });
  const file = await uploadFile(owner.api, ws.id, doc.id, 'chart.png', 'image/png', PNG);
  const page = await openPage(browser, member.email, `/w/${ws.slug}/d/${doc.id}`, {
    waitSaved: true,
  });
  await ok(await member.api.get(`${atts(ws.id, doc.id)}/${file.id}/url`));

  const current = await ok<Doc>(await owner.api.get(`${docs(ws.id)}/${doc.id}`));
  const refused = pageReloadRefused(page, doc.id);
  await ok(
    await owner.api.patch(`${docs(ws.id)}/${doc.id}/visibility`, {
      visibility: 'PRIVATE',
      version: current.version,
    }),
  );
  await refused; // the explanation must outlast the page's own failed reload
  await expect(gone(page)).toBeVisible({ timeout: 10_000 });
  await expect(body(page)).toHaveCount(0);
  await expectProblem(
    await member.api.get(`${atts(ws.id, doc.id)}/${file.id}/url`),
    404,
    'DOCUMENT_NOT_FOUND',
  );
  // The owner's own page carries on.
  const mine = await openPage(browser, owner.email, `/w/${ws.slug}/d/${doc.id}`, {
    waitSaved: true,
  });
  await body(mine).click();
  await mine.keyboard.type('Still mine');
  await expect(status(mine)).toHaveAttribute('data-status', 'saved');
});

test('handing a private page to a colleague: the new owner edits, the previous one is narrowed to view', async ({
  browser,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const heir = await newPerson('Harry Heir');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, heir.api, 'EDITOR');
  const doc = await createDocument(owner.api, ws.id, { title: 'Diary', visibility: 'PRIVATE' });
  const page = await openPage(browser, owner.email, `/w/${ws.slug}/d/${doc.id}`, {
    waitSaved: true,
  });

  await ok(
    await owner.api.post(`${docs(ws.id)}/${doc.id}/transfer-owner`, {
      newOwnerId: heir.api.userId,
      version: doc.version,
      previousOwnerAccess: 'VIEW',
    }),
  );
  await expect(body(page)).toHaveAttribute('contenteditable', 'false', { timeout: 10_000 });
  const theirs = await openPage(browser, heir.email, `/w/${ws.slug}/d/${doc.id}`, {
    waitSaved: true,
  });
  await body(theirs).click();
  await theirs.keyboard.type('Now mine');
  await expect(status(theirs)).toHaveAttribute('data-status', 'saved');
  await expect(body(page)).toContainText('Now mine');
});

test('signing out everywhere else ends the open editor of the other session, not this one', async ({
  browser,
  request,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const ws = await createWorkspace(owner.api);
  const doc = await createDocument(owner.api, ws.id, { title: 'Notes' });
  const elsewhere = await openPage(browser, owner.email, `/w/${ws.slug}/d/${doc.id}`, {
    waitSaved: true,
  });
  // A second session of the same person, which signs out all the others.
  const here = await apiSignIn(request, owner.email);
  const out = await ok<{ revoked: number }>(
    await here.request.delete('/api/v1/me/sessions?others=true', {
      headers: { Authorization: `Bearer ${here.token}` },
    }),
  );
  expect(out.revoked).toBeGreaterThanOrEqual(1);

  await expect(body(elsewhere)).toHaveCount(0, { timeout: 15_000 });
  await expect(elsewhere).toHaveURL(/\/login/, { timeout: 15_000 });
  // The session that did it still works, collaboration included.
  const c = await raw(here, ws.id, doc.id);
  c.typeParagraph('Still signed in here');
  await c.waitPersisted();
});

test('changing the password ends open editors in every other session', async ({
  browser,
  request,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const member = await newPerson('Eddie Editor');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, member.api, 'EDITOR');
  const doc = await createDocument(owner.api, ws.id, { title: 'Shared' });
  await grantAccess(owner.api, ws.id, doc.id, member.api.userId, 'EDIT');
  const open = await openPage(browser, member.email, `/w/${ws.slug}/d/${doc.id}`, {
    waitSaved: true,
  });
  const ownersPage = await openPage(browser, owner.email, `/w/${ws.slug}/d/${doc.id}`, {
    waitSaved: true,
  });

  const other = await apiSignIn(request, member.email);
  const changed = await ok<{ sessionsRevoked: number }>(
    await other.request.post('/api/v1/me/password', {
      headers: { Authorization: `Bearer ${other.token}` },
      data: { currentPassword: PASSWORD, newPassword: `${PASSWORD} renewed` },
    }),
  );
  expect(changed.sessionsRevoked).toBeGreaterThanOrEqual(1);
  await expect(body(open)).toHaveCount(0, { timeout: 15_000 });
  // Someone else's open page is not affected.
  await body(ownersPage).click();
  await ownersPage.keyboard.type('Unaffected');
  await expect(status(ownersPage)).toHaveAttribute('data-status', 'saved');
});

test('deleting the workspace closes every open page in it', async ({ browser, newPerson }) => {
  const owner = await newPerson('Olivia Owner');
  const member = await newPerson('Eddie Editor');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, member.api, 'EDITOR');
  const doc = await createDocument(owner.api, ws.id, { title: 'Everything' });
  const page = await openPage(browser, member.email, `/w/${ws.slug}/d/${doc.id}`, {
    waitSaved: true,
  });
  const deleted = await ok<{ status: string }>(
    await owner.api.request.delete(`/api/v1/workspaces/${ws.id}`, {
      headers: { Authorization: `Bearer ${owner.api.token}` },
      data: { password: PASSWORD, confirmName: ws.name },
    }),
  );
  expect(deleted.status).toBe('DELETED');
  await expect(body(page)).toHaveCount(0, { timeout: 15_000 });
  await expectProblem(await member.api.get(`${docs(ws.id)}/${doc.id}`), 404);
});

test('removing someone from the workspace closes their open page and their file links stop working', async ({
  browser,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const member = await newPerson('Eddie Editor');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, member.api, 'EDITOR');
  const doc = await createDocument(owner.api, ws.id, { title: 'Roadmap' });
  const file = await uploadFile(owner.api, ws.id, doc.id, 'chart.png', 'image/png', PNG);
  const page = await openPage(browser, member.email, `/w/${ws.slug}/d/${doc.id}`, {
    waitSaved: true,
  });
  await ok(await member.api.get(`${atts(ws.id, doc.id)}/${file.id}/url`));

  const refused = pageReloadRefused(page, doc.id);
  await ok(
    await owner.api.request.delete(`/api/v1/workspaces/${ws.id}/members/${member.api.userId}`, {
      headers: { Authorization: `Bearer ${owner.api.token}` },
    }),
    204,
  );
  await refused; // the explanation must outlast the page's own failed reload
  await expect(gone(page)).toBeVisible({ timeout: 10_000 });
  await expect(body(page)).toHaveCount(0);
  await expectProblem(await member.api.get(`${atts(ws.id, doc.id)}/${file.id}/url`), 404);
  // Nothing the owner writes afterwards reaches the closed page.
  const o = await raw(owner.api, ws.id, doc.id);
  o.typeParagraph('After removal');
  await o.waitPersisted();
  await page.waitForTimeout(1_000);
  await expect(page.getByText('After removal')).toHaveCount(0);
});
