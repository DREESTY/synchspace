import { type APIRequestContext, type APIResponse, type Page, expect } from '@playwright/test';
import { PASSWORD } from './accounts';
import { linkFrom, waitForEmail } from './mailpit';

export type Role = 'OWNER' | 'ADMIN' | 'EDITOR' | 'VIEWER';

export interface Workspace {
  id: string;
  name: string;
  slug: string;
  version: number;
  role: Role;
}

export interface Invitation {
  id: string;
  email: string;
  role: Role;
  status: string;
}

export interface Member {
  userId: string;
  fullName: string;
  role: Role;
  version: number;
}

/**
 * The real public API as a signed-in user (bearer token), through the same Next.js proxy the
 * browser uses. Used to set up state quickly; the behaviour under test is driven in the browser.
 */
export class Api {
  constructor(
    readonly request: APIRequestContext,
    readonly token: string,
    readonly userId: string,
    readonly email: string,
  ) {}

  private headers() {
    return { Authorization: `Bearer ${this.token}` };
  }

  get(path: string) {
    return this.request.get(path, { headers: this.headers() });
  }
  post(path: string, data?: unknown) {
    return this.request.post(path, { headers: this.headers(), data });
  }
  patch(path: string, data: unknown) {
    return this.request.patch(path, { headers: this.headers(), data });
  }
  delete(path: string, data?: unknown) {
    return this.request.delete(path, { headers: this.headers(), data });
  }
}

export async function ok<T>(res: APIResponse, status = 200): Promise<T> {
  if (res.status() !== status) {
    throw new Error(`${res.url()} → ${res.status()} (expected ${status}): ${await res.text()}`);
  }
  return (res.status() === 204 ? undefined : await res.json()) as T;
}

/** Signs in through the API (its own cookie jar) and returns a bearer client. */
export async function apiSignIn(request: APIRequestContext, email: string): Promise<Api> {
  const body = await ok<{ accessToken: string; user: { id: string } }>(
    await request.post('/api/v1/auth/login', { data: { email, password: PASSWORD } }),
  );
  return new Api(request, body.accessToken, body.user.id, email);
}

/**
 * Signs the page's browser context in through the real login endpoint: the session cookies
 * land in the context's cookie jar, exactly as after the login form. Faster than the form for
 * tests whose subject is something else (the form itself is covered by scenario-a).
 */
export async function browserSignIn(page: Page, email: string, path = '/app'): Promise<void> {
  await ok(await page.request.post('/api/v1/auth/login', { data: { email, password: PASSWORD } }));
  await page.goto(path);
}

let counter = 0;
export function uniqueName(prefix = 'E2E') {
  counter++;
  return `${prefix} ${Date.now().toString(36).slice(-5)}${counter}`;
}

export async function createWorkspace(api: Api, name = uniqueName()): Promise<Workspace> {
  return ok<Workspace>(await api.post('/api/v1/workspaces', { name }), 201);
}

export async function getWorkspace(api: Api, id: string): Promise<Workspace> {
  return ok<Workspace>(await api.get(`/api/v1/workspaces/${id}`));
}

/** Sends an invitation and returns it with the token from the email Mailpit received. */
export async function invite(
  api: Api,
  workspaceId: string,
  email: string,
  role: Exclude<Role, 'OWNER'> = 'EDITOR',
): Promise<Invitation & { token: string; link: string }> {
  const since = new Date(Date.now() - 1000);
  const inv = await ok<Invitation>(
    await api.post(`/api/v1/workspaces/${workspaceId}/invitations`, { email, role }),
    201,
  );
  const ws = await getWorkspace(api, workspaceId);
  const mail = await waitForEmail(email, `invited you to ${ws.name} on SyncSpace`, since);
  const link = linkFrom(mail.text, '/invite');
  return { ...inv, link, token: link.split('#token=')[1]! };
}

/** Invites `member` and accepts as them: a real membership, made the way users make one. */
export async function addMember(
  owner: Api,
  workspaceId: string,
  member: Api,
  role: Exclude<Role, 'OWNER'>,
): Promise<void> {
  const inv = await invite(owner, workspaceId, member.email, role);
  await ok(await member.post('/api/v1/invitations/accept', { token: inv.token }));
}

export async function members(api: Api, workspaceId: string): Promise<Member[]> {
  const page = await ok<{ items: Member[] }>(
    await api.get(`/api/v1/workspaces/${workspaceId}/members?limit=100`),
  );
  return page.items;
}

export async function expectProblem(res: APIResponse, status: number, code?: string) {
  expect(res.status(), await res.text()).toBe(status);
  if (code) expect((await res.json()).code).toBe(code);
}
