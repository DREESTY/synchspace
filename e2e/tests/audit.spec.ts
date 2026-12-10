import {
  addMember,
  browserSignIn,
  createWorkspace,
  ok,
  type Api,
  type Workspace,
} from '../support/api';
import { expect, test } from '../support/fixtures';

/** Audit history: real events from real actions, filters, paging and who may see it. */

interface AuditEvent {
  action: string;
  actor?: { id: string };
  metadata?: Record<string, unknown>;
}

async function allEvents(api: Api, wsId: string, query = ''): Promise<AuditEvent[]> {
  const out: AuditEvent[] = [];
  let cursor: string | undefined;
  do {
    const page = await ok<{ items: AuditEvent[]; nextCursor?: string }>(
      await api.get(
        `/api/v1/workspaces/${wsId}/audit-events?limit=200${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      ),
    );
    out.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return out;
}

/** 24 renames: real `workspace.updated` events, enough to need a second page in the UI. */
async function renameMany(api: Api, ws: Workspace, times: number) {
  let version = ws.version;
  for (let i = 1; i <= times; i++) {
    const updated = await ok<Workspace>(
      await api.patch(`/api/v1/workspaces/${ws.id}`, { name: `${ws.name} v${i}`, version }),
    );
    version = updated.version;
  }
}

test('the owner pages through and filters the audit history', async ({ page, newPerson }) => {
  const owner = await newPerson('Olivia Owner');
  const admin = await newPerson('Adam Admin');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, admin.api, 'ADMIN');
  await renameMany(owner.api, ws, 24);

  const events = await allEvents(owner.api, ws.id);
  const count = (action: string) => events.filter((e) => e.action === action).length;
  expect(count('workspace.created')).toBe(1);
  expect(count('workspace.updated')).toBe(24);
  expect(count('invitation.created')).toBe(1);
  expect(events.length).toBeGreaterThan(25);

  await browserSignIn(page, owner.email, `/w/${ws.slug}/activity`);
  const rows = page.getByRole('button', { name: 'Show details' });
  await expect(rows).toHaveCount(25);
  await page.getByRole('button', { name: 'Load older events' }).click();
  await expect(rows).toHaveCount(events.length);
  await expect(page.getByRole('button', { name: 'Load older events' })).toHaveCount(0);

  // Newest first by default; oldest first starts with the creation.
  await page.getByLabel('Sort order').selectOption('ASC');
  await expect(
    page.getByRole('table', { name: 'Audit events' }).getByRole('row').nth(1),
  ).toContainText('workspace.created');

  // By category.
  await page.getByLabel('Sort order').selectOption('DESC');
  await page.getByLabel('Filter by category').selectOption('invitation');
  await expect(rows).toHaveCount(count('invitation.created') + count('invitation.accepted'));
  await expect(page.getByRole('table').getByText('workspace.updated')).toHaveCount(0);

  // By action.
  await page.getByLabel('Clear filters').click();
  await page.getByLabel('Filter by action').selectOption('workspace.updated');
  await expect(rows).toHaveCount(24);

  // By person: only what Adam did.
  await page.getByLabel('Clear filters').click();
  await page.getByLabel('Filter by person').selectOption(admin.api.userId);
  const byAdam = events.filter((e) => e.actor?.id === admin.api.userId).length;
  expect(byAdam).toBeGreaterThan(0);
  await expect(rows).toHaveCount(byAdam);

  // Details show the change.
  await page.getByLabel('Clear filters').click();
  await page.getByLabel('Filter by action').selectOption('workspace.updated');
  await rows.first().click();
  await expect(page.getByText(`${ws.name} v24`).first()).toBeVisible();
});

test('only the owner and admins see the audit history; refused attempts are recorded', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const editor = await newPerson('Edgar Editor');
  const outsider = await newPerson('Oscar Outsider');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, editor.api, 'EDITOR');

  const asEditor = await editor.api.get(`/api/v1/workspaces/${ws.id}/audit-events`);
  expect(asEditor.status()).toBe(403);
  expect((await asEditor.json()).code).toBe('FORBIDDEN');
  // A non-member cannot even learn that the workspace exists.
  const asOutsider = await outsider.api.get(`/api/v1/workspaces/${ws.id}/audit-events`);
  expect(asOutsider.status()).toBe(404);
  expect((await asOutsider.json()).code).toBe('WORKSPACE_NOT_FOUND');
  // Invalid paging input is a clean 400, not a server error.
  const bad = await owner.api.get(`/api/v1/workspaces/${ws.id}/audit-events?cursor=not-a-cursor`);
  expect(bad.status()).toBe(400);
  expect((await bad.json()).code).toBe('INVALID_CURSOR');

  await browserSignIn(page, editor.email, `/w/${ws.slug}/activity`);
  await expect(page.getByText('Only admins and the owner can view activity')).toBeVisible();
  await expect(
    page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Activity' }),
  ).toHaveCount(0);

  // The owner sees the editor's refused attempt.
  await expect
    .poll(
      async () =>
        (await allEvents(owner.api, ws.id, '&action=workspace.permission_denied')).filter(
          (e) => e.actor?.id === editor.api.userId,
        ).length,
    )
    .toBeGreaterThan(0);
});
