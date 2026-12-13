import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { json, problem } from '@/test/fetch-mock';
import { nav, router } from '@/test/render';
import type { Role } from '@/lib/api/types';
import { method, mockApi, renderApp, routes, workspace, workspaceRoutes } from '@/test/workspace';
import { AppShell } from './app-shell';
import { WorkspaceSwitcher } from './workspace-switcher';

const meInvitations = (url: URL) =>
  url.pathname === '/api/v1/me/invitations' ? json(200, { items: [] }) : undefined;
// The sidebar's page tree (top level): empty here.
const noPages = (url: URL) =>
  url.pathname.endsWith('/documents') ? json(200, { items: [] }) : undefined;

function shell(role: Role) {
  nav.pathname = '/w/acme/members';
  nav.routeParams = { slug: 'acme' };
  mockApi(routes(workspaceRoutes(workspace(role)), meInvitations, noPages));
  return renderApp(
    <AppShell>
      <p>page body</p>
    </AppShell>,
    { requireAuth: false },
  );
}

const sidebarLinks = async () => {
  const sidebar = await screen.findByRole('complementary', { name: 'Sidebar' });
  await within(sidebar).findByRole('link', { name: /Members/ });
  return within(sidebar)
    .getAllByRole('link')
    .map((a) => a.textContent?.trim());
};

describe('AppShell navigation', () => {
  beforeEach(() => {
    router.push.mockReset();
  });

  it('owners see every workspace section; the current page is marked', async () => {
    shell('OWNER');
    const links = await sidebarLinks();
    for (const l of ['Overview', 'Members', 'Invitations', 'Activity', 'Settings'])
      expect(links.some((t) => t?.startsWith(l))).toBe(true);
    const sidebar = screen.getByRole('complementary', { name: 'Sidebar' });
    expect(within(sidebar).getByRole('link', { name: /Members/ })).toHaveAttribute(
      'aria-current',
      'page',
    );
    // Pages are live now (M5): no "Soon" badge, and the page tree sits under the sections.
    expect(within(sidebar).getByRole('link', { name: 'Pages' })).not.toHaveTextContent(/soon/i);
    expect(await within(sidebar).findByText('No pages yet')).toBeInTheDocument();
    expect(within(sidebar).getByRole('button', { name: 'New page' })).toBeInTheDocument();
  });

  it('viewers do not get invitation or audit sections', async () => {
    shell('VIEWER');
    const links = await sidebarLinks();
    expect(links.some((t) => t?.startsWith('Invitations'))).toBe(false);
    expect(links.some((t) => t?.startsWith('Activity'))).toBe(false);
    expect(links.some((t) => t?.startsWith('Settings'))).toBe(true);
  });

  it('on small screens the navigation opens in a drawer that closes on navigation', async () => {
    const view = shell('OWNER');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Open navigation' }));
    const drawer = await screen.findByRole('dialog', { name: 'Navigation' });
    expect(within(drawer).getByRole('link', { name: /Activity/ })).toBeInTheDocument();
    await user.click(within(drawer).getByRole('button', { name: 'Close navigation' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: 'Open navigation' }));
    await screen.findByRole('dialog', { name: 'Navigation' });
    nav.pathname = '/w/acme/activity';
    view.rerender(
      <AppShell>
        <p>page body</p>
      </AppShell>,
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });
});

describe('WorkspaceSwitcher', () => {
  const second = workspace('VIEWER', { id: 'ws-2', name: 'Beta Labs', slug: 'beta' });

  beforeEach(() => router.push.mockReset());

  it('lists only the workspaces the API returns and switches on Enter', async () => {
    const calls = mockApi(workspaceRoutes(workspace('OWNER'), [second]));
    const user = userEvent.setup();
    renderApp(<WorkspaceSwitcher currentSlug="acme" />);
    await user.click(
      await screen.findByRole('button', {
        name: 'Workspace: Acme Design, Owner. Switch workspace',
      }),
    );
    const list = await screen.findByRole('listbox', { name: 'Workspaces' });
    expect(
      within(list)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual([
      expect.stringContaining('Acme Design'),
      expect.stringContaining('Beta Labs'),
      expect.stringContaining('Create workspace'),
    ]);
    await user.type(screen.getByRole('combobox', { name: 'Find a workspace' }), 'beta{Enter}');
    expect(router.push).toHaveBeenCalledWith('/w/beta');
    await waitFor(() =>
      expect(calls.some((c) => method(c) === 'POST' && c.url.endsWith('/ws-2/switch'))).toBe(true),
    );
  });

  it('offers creating a workspace', async () => {
    mockApi(workspaceRoutes(workspace('OWNER')));
    const user = userEvent.setup();
    renderApp(<WorkspaceSwitcher currentSlug="acme" />);
    await user.click(await screen.findByRole('button', { name: /Switch workspace/ }));
    await user.click(await screen.findByRole('option', { name: /Create workspace/ }));
    expect(router.push).toHaveBeenCalledWith('/app/new');
  });
});

describe('WorkspaceGate', () => {
  it('shows the same "not available" page for unknown and inaccessible workspaces', async () => {
    mockApi(workspaceRoutes(workspace('OWNER')));
    renderApp(<p>secret</p>, { slug: 'someone-elses' });
    expect(await screen.findByText('Workspace not available')).toBeInTheDocument();
    expect(screen.queryByText('secret')).not.toBeInTheDocument();
  });

  it('offers a retry when the server fails, without leaving the page', async () => {
    let fail = true;
    mockApi((url, init) =>
      url.pathname === '/api/v1/workspaces/resolve' && fail
        ? problem(503, 'UNAVAILABLE')
        : workspaceRoutes(workspace('OWNER'))(url, init),
    );
    const user = userEvent.setup();
    renderApp(<p>workspace page</p>, { slug: 'acme' });
    expect(await screen.findByText("We couldn't load this workspace")).toBeInTheDocument();
    fail = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('workspace page')).toBeInTheDocument();
  });
});
