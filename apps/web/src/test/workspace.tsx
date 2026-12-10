import { QueryClient } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import type { ReactElement } from 'react';
import { RequireAuth } from '@/components/app/require-auth';
import { ToastProvider } from '@/components/ui/toast';
import { WorkspaceGate } from '@/components/workspace/workspace-gate';
import type { Member, Role, WorkspaceDetail } from '@/lib/api/types';
import { AuthProvider } from '@/lib/auth/auth-context';
import { QueryProvider } from '@/lib/query';
import { json, mockFetch, type MockCall } from './fetch-mock';

export const ME = {
  id: 'user-me',
  email: 'me@example.com',
  username: 'me',
  fullName: 'Morgan Me',
  emailVerified: true,
};

export const session = {
  accessToken: 'at-1',
  expiresAt: new Date(Date.now() + 900_000).toISOString(),
  user: ME,
};

const PERMISSIONS: Record<Role, WorkspaceDetail['permissions']> = {
  OWNER: [
    'VIEW',
    'UPDATE_SETTINGS',
    'MANAGE_INVITATIONS',
    'MANAGE_MEMBERS',
    'VIEW_AUDIT_LOG',
    'ARCHIVE_AND_RESTORE',
    'DELETE',
    'TRANSFER_OWNERSHIP',
  ],
  ADMIN: [
    'VIEW',
    'UPDATE_SETTINGS',
    'MANAGE_INVITATIONS',
    'MANAGE_MEMBERS',
    'VIEW_AUDIT_LOG',
    'LEAVE',
  ],
  EDITOR: ['VIEW', 'LEAVE'],
  VIEWER: ['VIEW', 'LEAVE'],
};

const INVITABLE: Record<Role, WorkspaceDetail['invitableRoles']> = {
  OWNER: ['ADMIN', 'EDITOR', 'VIEWER'],
  ADMIN: ['EDITOR', 'VIEWER'],
  EDITOR: [],
  VIEWER: [],
};

export function workspace(
  role: Role = 'OWNER',
  over: Partial<WorkspaceDetail> = {},
): WorkspaceDetail {
  return {
    id: 'ws-1',
    name: 'Acme Design',
    slug: 'acme',
    description: 'Design work',
    status: 'ACTIVE',
    role,
    permissions: PERMISSIONS[role],
    invitableRoles: INVITABLE[role],
    memberCount: 3,
    owner: {
      id: role === 'OWNER' ? ME.id : 'user-owner',
      fullName: 'Olive Owner',
      username: 'olive',
    },
    preferences: {
      adminsCanInvite: true,
      allowedEmailDomains: [],
      invitationExpiryDays: 7,
      defaultInviteRole: 'EDITOR',
    },
    createdAt: '2026-12-01T10:00:00Z',
    updatedAt: '2026-12-01T10:00:00Z',
    version: 3,
    ...over,
  };
}

export function member(
  over: Partial<Member> & Pick<Member, 'userId' | 'fullName' | 'role'>,
): Member {
  return {
    username: over.fullName.toLowerCase().replace(/\s+/g, '_'),
    joinedAt: '2026-12-02T10:00:00Z',
    you: false,
    version: 1,
    ...over,
  };
}

type Route = (url: URL, init: RequestInit) => Response | undefined | Promise<Response | undefined>;

/**
 * Fetch mock with a signed-in session: the refresh call succeeds, every other request goes to
 * `route`. Unrouted requests fail loudly (500) so a test never passes on an unexpected call.
 */
export function mockApi(route: Route, opts: { signedIn?: boolean } = {}): MockCall[] {
  const signedIn = opts.signedIn ?? true;
  if (signedIn) document.cookie = 'ss_csrf=c; path=/';
  return mockFetch(async (raw, init) => {
    const url = new URL(raw, 'http://localhost:3000');
    if (url.pathname === '/api/v1/auth/refresh') {
      return signedIn
        ? json(200, session)
        : json(401, { status: 401, code: 'INVALID_REFRESH_TOKEN', detail: 'x' });
    }
    if (url.pathname === '/api/v1/auth/logout') return new Response(null, { status: 204 });
    const res = await route(url, init);
    return (
      res ?? json(500, { status: 500, code: 'UNROUTED', detail: `${init.method ?? 'GET'} ${raw}` })
    );
  });
}

export function body(call: MockCall): unknown {
  return typeof call.init.body === 'string' ? JSON.parse(call.init.body) : undefined;
}

export function method(call: MockCall): string {
  return (call.init.method ?? 'GET').toUpperCase();
}

export function testClient(): QueryClient {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
}

/** Renders with the app's real providers; with `slug`, inside the workspace gate as pages are. */
export function renderApp(
  ui: ReactElement,
  opts: { slug?: string; client?: QueryClient; requireAuth?: boolean } = {},
) {
  const client = opts.client ?? testClient();
  const tree = (node: ReactElement) => {
    const inner = opts.slug ? <WorkspaceGate slug={opts.slug}>{node}</WorkspaceGate> : node;
    const content = opts.requireAuth === false ? inner : <RequireAuth>{inner}</RequireAuth>;
    return (
      <AuthProvider>
        <QueryProvider client={client}>
          <ToastProvider>{content}</ToastProvider>
        </QueryProvider>
      </AuthProvider>
    );
  };
  const result = render(tree(ui));
  /** Re-renders inside the same providers (state is kept), e.g. after a route change. */
  const rerender = (next: ReactElement) => result.rerender(tree(next));
  return { ...result, client, rerender };
}

/** Routes every workspace page needs: resolve by slug, the switcher list and the switch call. */
export function workspaceRoutes(ws: WorkspaceDetail, others: WorkspaceDetail[] = []): Route {
  return (url, init) => {
    const m = (init.method ?? 'GET').toUpperCase();
    if (url.pathname === '/api/v1/workspaces/resolve') {
      const found = [ws, ...others].find((w) => w.slug === url.searchParams.get('slug'));
      return found
        ? json(200, found)
        : json(404, { status: 404, code: 'WORKSPACE_NOT_FOUND', detail: 'Not found' });
    }
    if (url.pathname === '/api/v1/workspaces' && m === 'GET') {
      const items = [ws, ...others].map(
        ({ id, name, slug, role, memberCount, status, createdAt, updatedAt }) => ({
          id,
          name,
          slug,
          role,
          memberCount,
          status,
          ownerId: 'o',
          createdAt,
          updatedAt,
        }),
      );
      return json(200, { items, lastWorkspaceId: ws.id });
    }
    if (url.pathname.endsWith('/switch') && m === 'POST')
      return new Response(null, { status: 204 });
    return undefined;
  };
}

/** First route that answers wins. */
export function routes(...rs: Route[]): Route {
  return async (url, init) => {
    for (const r of rs) {
      const res = await r(url, init);
      if (res) return res;
    }
    return undefined;
  };
}
