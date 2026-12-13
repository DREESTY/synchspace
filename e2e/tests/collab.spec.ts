import { TestClient } from '../../apps/collab/test/support/client';
import { addMember, createWorkspace, ok } from '../support/api';
import { expect, test } from '../support/fixtures';

/**
 * The collaboration server against the real backend: JWT checked against the backend's JWKS,
 * access decided by the backend over the private channel, revocation over Redis, content in
 * Postgres. Driven with a raw protocol client so each message is under the test's control.
 */
const COLLAB_WS = 'ws://localhost:1234';

const room = (workspaceId: string, documentId: string) => `ws:${workspaceId}:doc:${documentId}`;

let clients: TestClient[] = [];
test.afterEach(async () => {
  for (const c of clients) await c.disconnect().catch(() => {});
  clients = [];
});

async function connect(
  token: string,
  workspaceId: string,
  documentId: string,
): Promise<TestClient> {
  const c = await TestClient.open(COLLAB_WS, room(workspaceId, documentId), token);
  clients.push(c);
  return c;
}

interface Doc {
  id: string;
  version: number;
}

test('owner edits are saved and shared; access changes reach open connections at once', async ({
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const editor = await newPerson('Eddie Editor');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, editor.api, 'EDITOR');
  const doc = await ok<Doc>(
    await owner.api.post(`/api/v1/workspaces/${ws.id}/documents`, {
      title: 'Plan',
      visibility: 'PRIVATE',
    }),
    201,
  );

  const o = await connect(owner.api.token, ws.id, doc.id);
  expect(o.state).toBe('authenticated');
  expect(o.scope).toBe('read-write');
  o.type('Hello from the owner');
  await o.waitPersisted();

  // A private page: a workspace member without a grant gets nothing, not even an empty document.
  const outsider = await connect(editor.api.token, ws.id, doc.id);
  expect(outsider.state).toBe('denied');
  expect(outsider.deniedReason).toBe('not-found');
  expect(outsider.text()).toBe('');

  // Shared as COMMENT: read-only, sees the content, writes are refused.
  await ok(
    await owner.api.request.put(
      `/api/v1/workspaces/${ws.id}/documents/${doc.id}/access/${editor.api.userId}`,
      {
        headers: { Authorization: `Bearer ${owner.api.token}` },
        data: { access: 'COMMENT' },
      },
    ),
  );
  const e = await connect(editor.api.token, ws.id, doc.id);
  expect(e.state).toBe('authenticated');
  expect(e.scope).toBe('readonly');
  await e.waitText('Hello from the owner');
  e.type('sneaky ');
  await expect.poll(() => e.syncStatus.includes(false)).toBe(true);
  await new Promise((r) => setTimeout(r, 300));
  expect(o.text()).toBe('Hello from the owner');

  // Raised to EDIT: the open connection becomes writable without reconnecting.
  await ok(
    await owner.api.request.put(
      `/api/v1/workspaces/${ws.id}/documents/${doc.id}/access/${editor.api.userId}`,
      {
        headers: { Authorization: `Bearer ${owner.api.token}` },
        data: { access: 'EDIT' },
      },
    ),
  );
  await expect
    .poll(() => e.stateless.filter((m) => m.type === 'access').at(-1))
    .toMatchObject({ access: 'EDIT', readOnly: false });

  // Revoked: closed within a second, and nothing it sends afterwards lands.
  await ok(
    await owner.api.delete(
      `/api/v1/workspaces/${ws.id}/documents/${doc.id}/access/${editor.api.userId}`,
    ),
  );
  expect(await e.waitClosed(2_000)).toBe('access-revoked');
  e.type('after revocation ');
  await new Promise((r) => setTimeout(r, 300));
  expect(o.text()).toBe('Hello from the owner');

  // The owner's content survives: a new connection loads it from Postgres.
  await o.disconnect();
  const again = await connect(owner.api.token, ws.id, doc.id);
  await again.waitText('Hello from the owner');
});

test('a workspace admin cannot open a private page, and a removed member is disconnected', async ({
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const adminUser = await newPerson('Adam Admin');
  const member = await newPerson('Mia Member');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, adminUser.api, 'ADMIN');
  await addMember(owner.api, ws.id, member.api, 'EDITOR');

  const diary = await ok<Doc>(
    await member.api.post(`/api/v1/workspaces/${ws.id}/documents`, {
      title: 'Diary',
      visibility: 'PRIVATE',
    }),
    201,
  );
  const m = await connect(member.api.token, ws.id, diary.id);
  m.type('private thoughts');
  await m.waitPersisted();

  for (const person of [adminUser, owner]) {
    const c = await connect(person.api.token, ws.id, diary.id);
    expect(c.state, person.fullName).toBe('denied');
    expect(c.deniedReason, person.fullName).toBe('not-found');
    expect(c.synced).toBe(false);
    expect(c.text()).toBe('');
  }

  // Removing the member ends their open connection (MEMBER revocation event).
  const res = await owner.api.delete(`/api/v1/workspaces/${ws.id}/members/${member.api.userId}`);
  expect(res.status()).toBe(204);
  expect(await m.waitClosed(2_000)).toBe('access-revoked');
});

test('forged and signed-out tokens are refused; the private channel is not reachable from outside', async ({
  newPerson,
  request,
}) => {
  const owner = await newPerson();
  const ws = await createWorkspace(owner.api);
  const doc = await ok<Doc>(
    await owner.api.post(`/api/v1/workspaces/${ws.id}/documents`, { title: 'X' }),
    201,
  );

  const [h, p, s] = owner.api.token.split('.') as [string, string, string];
  const forged = `${h}.${p}.${(s[0] === 'A' ? 'B' : 'A') + s.slice(1)}`;
  expect((await connect(forged, ws.id, doc.id)).deniedReason).toBe('unauthenticated');
  expect((await connect('garbage', ws.id, doc.id)).deniedReason).toBe('unauthenticated');

  // Signing out ends the session; its access token no longer opens anything.
  const open = await connect(owner.api.token, ws.id, doc.id);
  expect(open.state).toBe('authenticated');
  // Logout as the web app does it: refresh cookie, allow-listed Origin, double-submit CSRF token.
  const csrf = (await owner.api.request.storageState()).cookies.find((c) => c.name === 'ss_csrf');
  await ok(
    await owner.api.request.post('/api/v1/auth/logout', {
      headers: {
        Origin: 'http://localhost:3000',
        'X-CSRF-Token': decodeURIComponent(csrf?.value ?? ''),
      },
    }),
    204,
  );
  expect(await open.waitClosed(2_000)).toBe('unauthenticated');
  expect((await connect(owner.api.token, ws.id, doc.id)).deniedReason).toBe('unauthenticated');

  // The web origin proxies /api only; /internal is not forwarded.
  const internal = await request.post('/internal/collab/authorize', {
    data: {
      workspaceId: ws.id,
      documentId: doc.id,
      accessToken: owner.api.token,
      purpose: 'CONNECT',
    },
  });
  expect(internal.status()).toBe(404);
  // And without the service token the backend itself refuses it.
  const direct = await request.post('http://localhost:8080/internal/collab/authorize', {
    data: {
      workspaceId: ws.id,
      documentId: doc.id,
      accessToken: owner.api.token,
      purpose: 'CONNECT',
    },
  });
  expect(direct.status()).toBe(401);
});
