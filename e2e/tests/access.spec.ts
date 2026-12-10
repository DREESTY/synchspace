import { addMember, browserSignIn, createWorkspace, invite, members } from '../support/api';
import { PASSWORD } from '../support/accounts';
import { sql } from '../support/services';
import { expect, test } from '../support/fixtures';

/** Unauthenticated, cross-workspace and malformed access, API error handling, session expiry. */

test('signed-out visitors are sent to sign in and come back to the page they asked for', async ({
  page,
  request,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const ws = await createWorkspace(owner.api);

  // The API refuses without a token, and with a forged one.
  for (const headers of [{}, { Authorization: 'Bearer not.a.jwt' }]) {
    const res = await request.get(`/api/v1/workspaces/${ws.id}`, { headers });
    expect(res.status()).toBe(401);
    expect(res.headers()['content-type']).toContain('application/problem+json');
  }

  await page.goto(`/w/${ws.slug}/members`);
  await expect(page).toHaveURL(`/login?next=${encodeURIComponent(`/w/${ws.slug}/members`)}`);
  await page.getByLabel('Email').fill(owner.email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(new RegExp(`/w/${ws.slug}/members$`));
  await expect(page.getByRole('row').filter({ hasText: 'Olivia Owner' })).toBeVisible();

  // An open redirect through ?next is not possible.
  await page.context().clearCookies();
  await page.goto('/login?next=https%3A%2F%2Fevil.example%2F');
  await page.getByLabel('Email').fill(owner.email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/^http:\/\/localhost:3000\//);
  await expect(page).not.toHaveURL(/evil/);
});

test('members of one workspace cannot reach another through any route', async ({
  page,
  newPerson,
}) => {
  const alice = await newPerson('Alice A');
  const bob = await newPerson('Bob B');
  const carol = await newPerson('Carol C');
  const wsA = await createWorkspace(alice.api); // Alice owns A
  const wsB = await createWorkspace(bob.api); // Bob owns B, Carol is a member of B
  await addMember(bob.api, wsB.id, carol.api, 'EDITOR');
  const invB = await invite(bob.api, wsB.id, `e2e-pending-${Date.now()}@example.com`, 'VIEWER');

  const a = alice.api;
  const notFound = async (res: Awaited<ReturnType<typeof a.get>>, code = 'WORKSPACE_NOT_FOUND') => {
    expect(res.status(), await res.text()).toBe(404);
    expect((await res.json()).code).toBe(code);
  };
  // B itself, by id and by slug, and everything under it.
  await notFound(await a.get(`/api/v1/workspaces/${wsB.id}`));
  await notFound(await a.get(`/api/v1/workspaces/resolve?slug=${wsB.slug}`));
  await notFound(await a.get(`/api/v1/workspaces/${wsB.id}/members`));
  await notFound(await a.get(`/api/v1/workspaces/${wsB.id}/invitations`));
  await notFound(await a.get(`/api/v1/workspaces/${wsB.id}/audit-events`));
  await notFound(await a.post(`/api/v1/workspaces/${wsB.id}/switch`));
  await notFound(await a.delete(`/api/v1/workspaces/${wsB.id}/invitations/${invB.id}`));
  await notFound(
    await a.patch(`/api/v1/workspaces/${wsB.id}/members/${carol.api.userId}`, {
      role: 'VIEWER',
      version: 0,
    }),
  );
  // B's member or invitation addressed through Alice's own workspace A.
  const viaA = await a.patch(`/api/v1/workspaces/${wsA.id}/members/${carol.api.userId}`, {
    role: 'VIEWER',
    version: 0,
  });
  expect(viaA.status()).toBe(404);
  const revokeViaA = await a.delete(`/api/v1/workspaces/${wsA.id}/invitations/${invB.id}`);
  expect(revokeViaA.status()).toBe(404);

  // Nothing changed in B.
  expect((await members(bob.api, wsB.id)).find((m) => m.userId === carol.api.userId)?.role).toBe(
    'EDITOR',
  );

  // In the browser, B is simply not there for Alice.
  await browserSignIn(page, alice.email, `/w/${wsB.slug}/members`);
  await expect(page.getByText('Workspace not available')).toBeVisible();
  await page
    .getByRole('button', { name: `Workspace: ${wsA.name}. Switch workspace` })
    .or(page.getByRole('button', { name: 'Choose a workspace' }))
    .first()
    .click();
  await expect(page.getByRole('option', { name: new RegExp(wsB.name) })).toHaveCount(0);
});

test('malformed and unknown ids get clean client errors, never server errors', async ({
  newPerson,
}) => {
  const owner = await newPerson();
  const ws = await createWorkspace(owner.api);
  const api = owner.api;
  const randomId = '01900000-0000-7000-8000-000000000000';

  const cases: [string, Promise<import('@playwright/test').APIResponse>, number][] = [
    ['malformed workspace id', api.get('/api/v1/workspaces/not-a-uuid'), 400],
    ['unknown workspace id', api.get(`/api/v1/workspaces/${randomId}`), 404],
    ['unknown member', api.get(`/api/v1/workspaces/${ws.id}/members/${randomId}`), 404],
    ['malformed member id', api.get(`/api/v1/workspaces/${ws.id}/members/123`), 400],
    ['unknown invitation', api.delete(`/api/v1/workspaces/${ws.id}/invitations/${randomId}`), 404],
    [
      'bad role',
      api.post(`/api/v1/workspaces/${ws.id}/invitations`, { email: 'x@example.com', role: 'GOD' }),
      400,
    ],
    [
      'bad email',
      api.post(`/api/v1/workspaces/${ws.id}/invitations`, { email: 'nope', role: 'VIEWER' }),
      400,
    ],
    [
      'owner role invite',
      api.post(`/api/v1/workspaces/${ws.id}/invitations`, {
        email: 'x@example.com',
        role: 'OWNER',
      }),
      400,
    ],
    ['empty name', api.post('/api/v1/workspaces', { name: '' }), 400],
    ['bad slug', api.post('/api/v1/workspaces', { name: 'Ok', slug: 'NO SPACES!' }), 400],
    ['unknown slug', api.get('/api/v1/workspaces/resolve?slug=no-such-workspace-e2e'), 404],
    ['bad audit date', api.get(`/api/v1/workspaces/${ws.id}/audit-events?from=yesterday`), 400],
  ];
  for (const [name, pending, status] of cases) {
    const res = await pending;
    const body = await res.text();
    expect(res.status(), `${name}: ${body}`).toBe(status);
    const problem = JSON.parse(body);
    expect(problem.code, name).toBeTruthy();
    expect(problem.traceId, name).toBeTruthy();
    expect(body, name).not.toMatch(/Exception|at com\.syncspace|SQL/);
  }
  const malformed = await api.request.post('/api/v1/workspaces', {
    headers: { Authorization: `Bearer ${api.token}`, 'Content-Type': 'application/json' },
    data: '{"name": ',
  });
  expect(malformed.status()).toBe(400);
});

test('a workspace page recovers after the API was briefly unavailable', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson();
  const ws = await createWorkspace(owner.api);
  await browserSignIn(page, owner.email, '/app');
  await expect(page).toHaveURL(new RegExp(`/w/${ws.slug}$`));

  // Only the members list fails (gateway error); the rest of the stack is real.
  await page.route(`**/api/v1/workspaces/${ws.id}/members**`, (route) =>
    route.fulfill({
      status: 503,
      contentType: 'application/problem+json',
      body: JSON.stringify({ status: 503, code: 'SERVICE_UNAVAILABLE', title: 'Unavailable' }),
    }),
  );
  await page.goto(`/w/${ws.slug}/members`);
  await expect(page.getByText("We couldn't load members")).toBeVisible();
  await page.unroute(`**/api/v1/workspaces/${ws.id}/members**`);
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByRole('row').filter({ hasText: 'Ada Tester' })).toBeVisible();
});

test('an expired session sends the user to sign in and back to where they were', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson();
  const ws = await createWorkspace(owner.api);
  await browserSignIn(page, owner.email, `/w/${ws.slug}/settings`);
  await expect(page.getByLabel('Name')).toHaveValue(ws.name);

  // The refresh tokens of this user's sessions reach the end of their lifetime.
  sql(
    `update refresh_tokens set expires_at = now() - interval '1 second', created_at = now() - interval '2 days'` +
      ` where session_id in (select s.id from user_sessions s join users u on u.id = s.user_id` +
      ` where u.email = '${owner.email}')`,
  );
  await page.reload();
  await expect(page).toHaveURL(`/login?next=${encodeURIComponent(`/w/${ws.slug}/settings`)}`);
  await page.getByLabel('Email').fill(owner.email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByLabel('Name')).toHaveValue(ws.name);
});
