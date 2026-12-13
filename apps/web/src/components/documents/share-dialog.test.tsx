import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { accessView } from '@/test/documents';
import { json, problem } from '@/test/fetch-mock';
import '@/test/render'; // registers the next/navigation mock
import { body, member, method, mockApi, renderApp, workspace } from '@/test/workspace';
import type { DocumentAccessView, Role } from '@/lib/api/types';
import { ShareDialog } from './share-dialog';

const MEMBERS = [
  member({ userId: 'user-me', fullName: 'Morgan Me', role: 'OWNER', you: true }),
  member({ userId: 'u-ed', fullName: 'Eddie Editor', role: 'EDITOR' }),
  member({ userId: 'u-view', fullName: 'Vera Viewer', role: 'VIEWER' }),
];

function setup(
  view: DocumentAccessView,
  role: Role = 'OWNER',
  onWrite?: (url: URL, init: RequestInit) => Response | undefined,
) {
  const calls = mockApi((url, init) => {
    const m = method({ url: '', init });
    if (url.pathname.endsWith('/documents/d-1/access') && m === 'GET') return json(200, view);
    if (url.pathname.endsWith('/members')) return json(200, { items: MEMBERS, roleCounts: {} });
    return onWrite?.(url, init);
  });
  renderApp(
    <ShareDialog ws={workspace(role)} documentId="d-1" title="Plan" open onOpenChange={() => {}} />,
  );
  return calls;
}

describe('ShareDialog', () => {
  it('without full access: the summary only, no controls', async () => {
    // Without full access the API leaves `grants` out.
    const summaryOnly = accessView({
      yourAccess: 'COMMENT',
      canShare: false,
      canTransfer: false,
      owner: { id: 'u-ed', fullName: 'Eddie Editor', username: 'eddie' },
    });
    delete summaryOnly.grants;
    setup(summaryOnly, 'VIEWER');
    expect(await screen.findByText('Can comment')).toBeInTheDocument();
    expect(screen.getByText('Owned by Eddie Editor.')).toBeInTheDocument();
    expect(screen.getByText(/Only people with full access/)).toBeInTheDocument();
    for (const r of screen.getAllByRole('radio')) expect(r).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Share' })).not.toBeInTheDocument();
    expect(screen.queryByText('Transfer ownership')).not.toBeInTheDocument();
  });

  it('shares with a member, capping viewers at comment', async () => {
    const calls = setup(accessView(), 'OWNER', (url, init) =>
      url.pathname.endsWith('/access/u-view') && method({ url: '', init }) === 'PUT'
        ? json(200, accessView())
        : undefined,
    );
    const member = await screen.findByRole('combobox', { name: 'Member' });
    await within(member).findByRole('option', { name: /Vera Viewer/ });
    // The owner is not offered; current members only.
    expect(within(member).queryByRole('option', { name: /Morgan Me/ })).not.toBeInTheDocument();
    await userEvent.selectOptions(member, 'u-view');
    const level = screen.getByRole('combobox', { name: 'Access to give' });
    expect(within(level).getByRole('option', { name: 'Can edit' })).toBeDisabled();
    await userEvent.selectOptions(level, 'COMMENT');
    await userEvent.click(screen.getByRole('button', { name: 'Share' }));
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/access/u-view'))).toBe(true));
    expect(body(calls.find((c) => c.url.endsWith('/access/u-view'))!)).toEqual({
      access: 'COMMENT',
    });
  });

  it('changes and removes grants, and shows the effective access a role limits', async () => {
    const view = accessView({
      grants: [
        {
          userId: 'u-view',
          fullName: 'Vera Viewer',
          username: 'vera',
          role: 'VIEWER',
          access: 'EDIT',
          effectiveAccess: 'COMMENT',
          grantedBy: 'user-me',
          grantedAt: '2026-12-10T10:00:00Z',
          updatedAt: '2026-12-10T10:00:00Z',
        },
      ],
    });
    const calls = setup(view, 'OWNER', (url, init) =>
      url.pathname.endsWith('/access/u-view') && method({ url: '', init }) === 'DELETE'
        ? json(200, accessView())
        : undefined,
    );
    expect(await screen.findByText(/Effective: Can comment/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Remove access for Vera Viewer' }));
    await waitFor(() =>
      expect(calls.some((c) => c.url.endsWith('/access/u-view') && method(c) === 'DELETE')).toBe(
        true,
      ),
    );
  });

  it('changes visibility with the current version and shows refusals as returned', async () => {
    const calls = setup(accessView({ version: 9 }), 'OWNER', (url) =>
      url.pathname.endsWith('/visibility') ? problem(409, 'VERSION_CONFLICT') : undefined,
    );
    await userEvent.click(await screen.findByRole('radio', { name: /Private/ }));
    expect(await screen.findByText(/Someone else changed this page just now/)).toBeInTheDocument();
    expect(body(calls.find((c) => c.url.endsWith('/visibility'))!)).toEqual({
      visibility: 'PRIVATE',
      version: 9,
    });
  });

  it('transfers ownership to a non-viewer and lets the owner keep access', async () => {
    const calls = setup(accessView(), 'OWNER', (url) =>
      url.pathname.endsWith('/transfer-owner')
        ? json(200, { documentId: 'd-1', ownerId: 'u-ed', version: 4 })
        : undefined,
    );
    const to = await screen.findByRole('combobox', { name: 'New owner' });
    await within(to).findByRole('option', { name: /Eddie Editor/ });
    expect(within(to).queryByRole('option', { name: /Vera Viewer/ })).not.toBeInTheDocument();
    await userEvent.selectOptions(to, 'u-ed');
    await userEvent.selectOptions(
      screen.getByRole('combobox', { name: 'Your access afterwards' }),
      'VIEW',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Transfer' }));
    expect(await screen.findByText('Ownership transferred')).toBeInTheDocument();
    expect(body(calls.find((c) => c.url.endsWith('/transfer-owner'))!)).toEqual({
      newOwnerId: 'u-ed',
      version: 3,
      previousOwnerAccess: 'VIEW',
    });
  });
});
