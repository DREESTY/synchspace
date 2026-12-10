import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { json, problem } from '@/test/fetch-mock';
import { router } from '@/test/render';
import {
  body,
  member,
  method,
  mockApi,
  renderApp,
  routes,
  workspace,
  workspaceRoutes,
  ME,
} from '@/test/workspace';
import type { Member, Role, WorkspaceList } from '@/lib/api/types';
import { keys } from '@/lib/workspaces/hooks';
import { MembersPage } from './members';

const people = (withEmail: boolean): Member[] =>
  [
    member({
      userId: ME.id,
      fullName: 'Morgan Me',
      role: 'ADMIN',
      you: true,
      email: 'me@example.com',
    }),
    member({
      userId: 'u-owner',
      fullName: 'Olive Owner',
      role: 'OWNER',
      email: 'olive@example.com',
    }),
    member({ userId: 'u-admin', fullName: 'Andy Admin', role: 'ADMIN', email: 'andy@example.com' }),
    member({
      userId: 'u-ed',
      fullName: 'Eddie Editor',
      role: 'EDITOR',
      email: 'eddie@example.com',
      version: 4,
    }),
  ].map((m) => (withEmail ? m : (({ email: _e, ...rest }) => rest as Member)(m)));

const page = (items: Member[]) => ({
  items,
  roleCounts: { OWNER: 1, ADMIN: 2, EDITOR: 1, VIEWER: 0 } as Record<Role, number>,
});

describe('MembersPage', () => {
  it('admins get actions only for members they may manage, plus emails', async () => {
    mockApi(
      routes(workspaceRoutes(workspace('ADMIN')), (url) =>
        url.pathname.endsWith('/members') ? json(200, page(people(true))) : undefined,
      ),
    );
    renderApp(<MembersPage />, { slug: 'acme' });
    expect(await screen.findByText('Eddie Editor')).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Email' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Actions for Eddie Editor' })).toBeInTheDocument();
    // Not the owner, another admin, or yourself.
    for (const n of ['Olive Owner', 'Andy Admin', 'Morgan Me'])
      expect(screen.queryByRole('button', { name: `Actions for ${n}` })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Invite/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Leave/ })).toBeInTheDocument();
  });

  it('viewers see the directory without emails, actions or invite', async () => {
    mockApi(
      routes(workspaceRoutes(workspace('VIEWER')), (url) =>
        url.pathname.endsWith('/members') ? json(200, page(people(false))) : undefined,
      ),
    );
    renderApp(<MembersPage />, { slug: 'acme' });
    expect(await screen.findByText('Eddie Editor')).toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Email' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Actions for/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Invite/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Leave/ })).toBeInTheDocument();
  });

  it('a stale role change shows the conflict, reloads, and the retry uses the fresh version', async () => {
    let version = 4;
    let role: Role = 'EDITOR';
    const calls = mockApi(
      routes(workspaceRoutes(workspace('OWNER')), (url, init) => {
        if (url.pathname.endsWith('/members') && method({ url: '', init }) === 'GET') {
          return json(
            200,
            page(people(true).map((m) => (m.userId === 'u-ed' ? { ...m, role, version } : m))),
          );
        }
        if (url.pathname.endsWith('/members/u-ed') && init.method === 'PATCH') {
          const b = JSON.parse(String(init.body)) as { role: Role; version: number };
          if (b.version !== version) {
            // Someone else changed it meanwhile.
            return problem(409, 'VERSION_CONFLICT', 'Changed by someone else');
          }
          role = b.role;
          version++;
          return json(200, member({ userId: 'u-ed', fullName: 'Eddie Editor', role, version }));
        }
        if (url.pathname.endsWith('/audit-events')) return json(200, { items: [] });
        return undefined;
      }),
    );
    const user = userEvent.setup();
    renderApp(<MembersPage />, { slug: 'acme' });
    await user.click(await screen.findByRole('button', { name: 'Actions for Eddie Editor' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Change role' }));
    version = 5; // concurrent change before we save
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('radio', { name: /Viewer/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Save role' }));
    expect(await within(dialog).findByText(/someone else|changed/i)).toBeInTheDocument();

    await waitFor(() =>
      expect(
        calls.filter((c) => c.url.includes('/members?') || c.url.endsWith('/members')).length,
      ).toBeGreaterThan(1),
    );
    await user.click(within(dialog).getByRole('radio', { name: /Viewer/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Save role' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    const patches = calls.filter((c) => method(c) === 'PATCH');
    expect(patches.map((c) => body(c))).toEqual([
      { role: 'VIEWER', version: 4 },
      { role: 'VIEWER', version: 5 },
    ]);
    expect(await screen.findByText('Role updated')).toBeInTheDocument();
  });

  it('removing a member asks for confirmation and calls the API', async () => {
    const calls = mockApi(
      routes(workspaceRoutes(workspace('OWNER')), (url, init) => {
        if (url.pathname.endsWith('/members/u-ed') && init.method === 'DELETE')
          return new Response(null, { status: 204 });
        if (url.pathname.endsWith('/members')) return json(200, page(people(true)));
        if (url.pathname.endsWith('/audit-events')) return json(200, { items: [] });
        return undefined;
      }),
    );
    const user = userEvent.setup();
    renderApp(<MembersPage />, { slug: 'acme' });
    await user.click(await screen.findByRole('button', { name: 'Actions for Eddie Editor' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Remove from workspace' }));
    expect(calls.some((c) => method(c) === 'DELETE')).toBe(false);
    await user.click(await screen.findByRole('button', { name: 'Remove member' }));
    expect(await screen.findByText('Eddie Editor was removed')).toBeInTheDocument();
    expect(calls.filter((c) => method(c) === 'DELETE').map((c) => c.url)).toEqual([
      '/api/v1/workspaces/ws-1/members/u-ed',
    ]);
  });

  it('leaving drops the workspace from the cached list before going home, without waiting for the refetch', async () => {
    // /app reopens the last-used workspace from the cached list. If the left workspace is still
    // there when /app renders, the user is sent straight back into it ("Workspace not available").
    const other = workspace('EDITOR', { id: 'ws-2', slug: 'beta', name: 'Beta' });
    let left = false;
    const calls = mockApi(
      routes(
        (url, init) => {
          // After leaving, the list refetch never answers: only the cache update can be relied on.
          if (left && url.pathname === '/api/v1/workspaces' && method({ url: '', init }) === 'GET')
            return new Promise<Response>(() => {});
          if (url.pathname.endsWith('/leave') && init.method === 'POST') {
            left = true;
            return new Response(null, { status: 204 });
          }
          return undefined;
        },
        workspaceRoutes(workspace('EDITOR'), [other]),
        (url) => (url.pathname.endsWith('/members') ? json(200, page(people(false))) : undefined),
      ),
    );
    router.replace.mockClear();
    const { client } = renderApp(<MembersPage />, { slug: 'acme' });
    expect(await screen.findByText('Eddie Editor')).toBeInTheDocument();
    await waitFor(() => expect(client.getQueryData(keys.workspaceList('ACTIVE'))).toBeDefined());

    await userEvent.click(screen.getByRole('button', { name: /Leave/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Leave Acme Design?' });
    await userEvent.click(within(dialog).getByRole('button', { name: /Leave/ }));

    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/app'));
    const list = client.getQueryData<WorkspaceList>(keys.workspaceList('ACTIVE'));
    expect(list?.items.map((w) => w.id)).toEqual(['ws-2']);
    expect(list?.lastWorkspaceId).toBeUndefined();
    expect(calls.some((c) => c.url.endsWith('/workspaces/ws-1/leave'))).toBe(true);
  });
});
