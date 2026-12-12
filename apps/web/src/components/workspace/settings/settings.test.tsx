import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { json, problem } from '@/test/fetch-mock';
import { router } from '@/test/render';
import type { WorkspaceDetail } from '@/lib/api/types';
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
import { GeneralSettings } from './general';
import { StorageSettings } from './storage';
import { TransferDialog } from './security';

describe('TransferDialog', () => {
  const ws = workspace('OWNER');
  const people = {
    items: [
      member({ userId: ME.id, fullName: 'Morgan Me', role: 'OWNER', you: true }),
      member({
        userId: 'u-adam',
        fullName: 'Adam Admin',
        role: 'ADMIN',
        email: 'adam@example.com',
      }),
    ],
    roleCounts: { OWNER: 1, ADMIN: 1, EDITOR: 0, VIEWER: 0 },
  };

  it('requires a member and the password; a wrong password keeps the dialog open', async () => {
    let attempts = 0;
    const calls = mockApi(
      routes(workspaceRoutes(ws), (url) => {
        if (url.pathname.endsWith('/members')) return json(200, people);
        if (url.pathname.endsWith('/transfer-ownership')) {
          attempts++;
          if (attempts === 1) return problem(400, 'INVALID_CURRENT_PASSWORD');
          return json(200, {
            ...ws,
            role: 'ADMIN',
            owner: { id: 'u-adam', fullName: 'Adam Admin', username: 'adam' },
            version: 4,
          });
        }
        if (url.pathname.endsWith('/audit-events')) return json(200, { items: [] });
        return undefined;
      }),
    );
    const user = userEvent.setup();
    renderApp(<TransferDialog open onOpenChange={() => {}} />, { slug: 'acme' });
    const dialog = await screen.findByRole('dialog');
    const cont = within(dialog).getByRole('button', { name: 'Continue' });
    expect(cont).toBeDisabled();
    const select = within(dialog).getByLabelText('New owner');
    await waitFor(() => expect(within(select).getAllByRole('option')).toHaveLength(2)); // placeholder + Adam (not yourself)
    await user.selectOptions(select, 'u-adam');
    expect(within(dialog).getByText(/You become an admin/)).toBeInTheDocument();
    await user.click(cont);

    await user.type(within(dialog).getByLabelText('Your password'), 'wrong');
    await user.click(within(dialog).getByRole('button', { name: 'Transfer ownership' }));
    expect(await within(dialog).findByText('Your password is incorrect')).toBeInTheDocument();
    expect(within(dialog).getByLabelText('Your password')).toHaveValue('');

    await user.type(within(dialog).getByLabelText('Your password'), 'right-password');
    await user.click(within(dialog).getByRole('button', { name: 'Transfer ownership' }));
    expect(await screen.findByText('Ownership transferred')).toBeInTheDocument();
    const posts = calls.filter((c) => c.url.endsWith('/transfer-ownership'));
    expect(posts.map((c) => body(c))).toEqual([
      { newOwnerId: 'u-adam', password: 'wrong', version: 3 },
      { newOwnerId: 'u-adam', password: 'right-password', version: 3 },
    ]);
  });

  it('a stale version returns to member selection with an explanation', async () => {
    mockApi(
      routes(workspaceRoutes(ws), (url) => {
        if (url.pathname.endsWith('/members')) return json(200, people);
        if (url.pathname.endsWith('/transfer-ownership')) return problem(409, 'VERSION_CONFLICT');
        return undefined;
      }),
    );
    const user = userEvent.setup();
    renderApp(<TransferDialog open onOpenChange={() => {}} />, { slug: 'acme' });
    const dialog = await screen.findByRole('dialog');
    const select = within(dialog).getByLabelText('New owner');
    await waitFor(() => expect(within(select).getAllByRole('option')).toHaveLength(2));
    await user.selectOptions(select, 'u-adam');
    await user.click(within(dialog).getByRole('button', { name: 'Continue' }));
    await user.type(within(dialog).getByLabelText('Your password'), 'pw');
    await user.click(within(dialog).getByRole('button', { name: 'Transfer ownership' }));
    expect(await within(dialog).findByText(/Someone else changed this/)).toBeInTheDocument();
    expect(within(dialog).getByLabelText('New owner')).toBeInTheDocument();
  });
});

describe('GeneralSettings', () => {
  beforeEach(() => router.replace.mockReset());

  it('is read-only for members without the permission', async () => {
    mockApi(workspaceRoutes(workspace('VIEWER')));
    renderApp(<GeneralSettings />, { slug: 'acme' });
    expect(await screen.findByLabelText('Name')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save changes' })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /Change image|Upload image/ }),
    ).not.toBeInTheDocument();
  });

  it('discard restores the saved values', async () => {
    mockApi(workspaceRoutes(workspace('OWNER')));
    const user = userEvent.setup();
    renderApp(<GeneralSettings />, { slug: 'acme' });
    const name = await screen.findByLabelText('Name');
    await user.clear(name);
    await user.type(name, 'Renamed');
    await user.click(screen.getByRole('button', { name: 'Discard' }));
    expect(name).toHaveValue('Acme Design');
  });

  it('after a version conflict keeps the edits, reloads, and the next save uses the new version', async () => {
    let current: WorkspaceDetail = workspace('OWNER');
    const calls = mockApi((url, init) => {
      if (url.pathname === '/api/v1/workspaces/ws-1' && init.method === 'PATCH') {
        const b = JSON.parse(String(init.body)) as Partial<WorkspaceDetail> & { version: number };
        if (b.version !== current.version) return problem(409, 'VERSION_CONFLICT');
        current = { ...current, ...b, version: current.version + 1 } as WorkspaceDetail;
        return json(200, current);
      }
      return workspaceRoutes(current)(url, init);
    });
    const user = userEvent.setup();
    renderApp(<GeneralSettings />, { slug: 'acme' });
    const name = await screen.findByLabelText('Name');
    current = { ...current, description: 'Changed elsewhere', version: 4 }; // concurrent edit
    await user.clear(name);
    await user.type(name, 'Acme Studio');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText(/Someone else changed this/)).toBeInTheDocument();
    expect(name).toHaveValue('Acme Studio');

    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText('Changes saved')).toBeInTheDocument();
    const patches = calls
      .filter((c) => method(c) === 'PATCH')
      .map((c) => body(c) as { name: string; version: number });
    expect(patches.map((p) => [p.name, p.version])).toEqual([
      ['Acme Studio', 3],
      ['Acme Studio', 4],
    ]);
  });

  it('changing the address moves to the new URL', async () => {
    let current: WorkspaceDetail = workspace('OWNER');
    mockApi((url, init) => {
      if (url.pathname === '/api/v1/workspaces/ws-1' && init.method === 'PATCH') {
        current = {
          ...current,
          ...(JSON.parse(String(init.body)) as object),
          version: 4,
        } as WorkspaceDetail;
        return json(200, current);
      }
      return workspaceRoutes(current)(url, init);
    });
    const user = userEvent.setup();
    renderApp(<GeneralSettings />, { slug: 'acme' });
    const slug = await screen.findByLabelText('Address');
    await user.clear(slug);
    await user.type(slug, 'acme-studio');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/w/acme-studio/settings'));
  });
});

describe('StorageSettings', () => {
  it('shows the space attachments use against the quota and the per-file limit', async () => {
    const ws = workspace('VIEWER');
    mockApi(
      routes(workspaceRoutes(ws), (url) =>
        url.pathname === `/api/v1/workspaces/${ws.id}/storage`
          ? json(200, {
              usedBytes: 300 * 1024 * 1024,
              quotaBytes: 1024 ** 3,
              maxFileBytes: 10485760,
            })
          : undefined,
      ),
    );
    renderApp(<StorageSettings />, { slug: 'acme' });
    const meter = await screen.findByRole('meter', { name: 'Workspace storage used' });
    expect(meter).toHaveAttribute('aria-valuetext', '300 MB of 1.0 GB');
    expect(screen.getByText('300 MB of 1.0 GB used')).toBeInTheDocument();
    expect(screen.getByText(/up to 10 MB per file/)).toBeInTheDocument();
  });
});
