import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { detail, page, summary, trashItem } from '@/test/documents';
import { json, problem } from '@/test/fetch-mock';
import { nav, router } from '@/test/render';
import {
  body,
  member,
  method,
  mockApi,
  renderApp,
  routes,
  workspace,
  workspaceRoutes,
} from '@/test/workspace';
import type { Role } from '@/lib/api/types';
import { DocumentView } from './document-view';
import { DocumentsIndex } from './documents-index';
import { PrivatePages } from './private-pages';
import { TrashPage } from './trash-page';

const DOCS = '/api/v1/workspaces/ws-1/documents';

beforeEach(() => {
  nav.routeParams = { slug: 'acme' };
  router.push.mockReset();
});

describe('Trash', () => {
  it('lists days left, restores, and deletes for good after confirming', async () => {
    const calls = mockApi(
      routes(workspaceRoutes(workspace('OWNER')), (url, init) => {
        const m = method({ url: '', init });
        if (url.pathname === `${DOCS}/trash`)
          return json(200, {
            items: [
              trashItem({ id: 't1', title: 'Old plan' }),
              trashItem({
                id: 't2',
                title: 'Going soon',
                purgeAfter: new Date(Date.now() + 1.5 * 86_400_000).toISOString(),
              }),
            ],
          });
        if (url.pathname === `${DOCS}/t1/restore` && m === 'POST')
          return new Response(null, { status: 204 });
        if (url.pathname === `${DOCS}/t2` && m === 'DELETE')
          return new Response(null, { status: 204 });
        return undefined;
      }),
    );
    renderApp(<TrashPage />, { slug: 'acme' });
    expect(await screen.findByText('Old plan')).toBeInTheDocument();
    expect(screen.getByText('10 days left')).toBeInTheDocument();
    expect(screen.getByText('2 days left')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Restore Old plan' }));
    expect(await screen.findByText('Page restored')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Delete Going soon for good' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/cannot be undone/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete for good' }));
    await waitFor(() =>
      expect(calls.some((c) => c.url.endsWith('/documents/t2') && method(c) === 'DELETE')).toBe(
        true,
      ),
    );
  });
});

describe('Private pages (admins)', () => {
  const ITEMS = [
    {
      id: 'p1',
      title: 'Diary',
      owner: { id: 'u-gone', fullName: 'Gina Gone', username: 'gina' },
      ownerIsMember: false,
      createdAt: '2026-12-01T10:00:00Z',
      updatedAt: '2026-12-05T10:00:00Z',
      version: 2,
    },
  ];

  function setup(role: Role) {
    return mockApi(
      routes(workspaceRoutes(workspace(role)), (url, init) => {
        if (url.pathname === `${DOCS}/private`) return json(200, { items: ITEMS });
        if (url.pathname.endsWith('/members'))
          return json(200, {
            items: [
              member({ userId: 'user-me', fullName: 'Morgan Me', role: 'ADMIN', you: true }),
              member({ userId: 'u-ed', fullName: 'Eddie Editor', role: 'EDITOR' }),
              member({ userId: 'u-view', fullName: 'Vera Viewer', role: 'VIEWER' }),
            ],
            roleCounts: {},
          });
        if (url.pathname === `${DOCS}/p1/transfer-owner` && method({ url: '', init }) === 'POST')
          return json(200, { documentId: 'p1', ownerId: 'u-ed', version: 3 });
        return undefined;
      }),
    );
  }

  it('shows titles and owners, never a way to open the page, and transfers to someone else', async () => {
    const calls = setup('ADMIN');
    renderApp(<PrivatePages />, { slug: 'acme' });
    expect(await screen.findByText('Diary')).toBeInTheDocument();
    expect(screen.getByText('Left the workspace')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Diary/ })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Transfer Diary' }));
    const to = await screen.findByRole('combobox', { name: 'New owner' });
    // Not yourself (an admin can't take a private page), not viewers.
    expect(
      within(to)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Choose a member…', 'Eddie Editor (Editor)']);
    await userEvent.selectOptions(to, 'u-ed');
    await userEvent.click(screen.getByRole('button', { name: 'Transfer' }));
    expect(await screen.findByText('Ownership transferred')).toBeInTheDocument();
    expect(body(calls.find((c) => c.url.endsWith('/transfer-owner'))!)).toEqual({
      newOwnerId: 'u-ed',
      version: 2,
    });
  });

  it('is not even requested for editors', async () => {
    const calls = setup('EDITOR');
    renderApp(<PrivatePages />, { slug: 'acme' });
    expect(await screen.findByText(/Only workspace owners and admins/)).toBeInTheDocument();
    expect(calls.some((c) => c.url.includes('/documents/private'))).toBe(false);
  });
});

describe('Pages index', () => {
  it('lists top-level pages and lets editors create one', async () => {
    const calls = mockApi(
      routes(workspaceRoutes(workspace('EDITOR')), (url, init) => {
        if (url.pathname === `${DOCS}/recent`) return json(200, { items: [] });
        if (url.pathname === DOCS && method({ url: '', init }) === 'GET')
          return json(200, page([summary({ id: 'x', title: 'Roadmap' })]));
        if (url.pathname === DOCS && method({ url: '', init }) === 'POST')
          return json(201, detail({ id: 'new-1', title: '' }));
        return undefined;
      }),
    );
    renderApp(<DocumentsIndex />, { slug: 'acme' });
    expect(await screen.findByRole('link', { name: /Roadmap/ })).toHaveAttribute(
      'href',
      '/w/acme/d/x',
    );
    expect(screen.queryByRole('link', { name: /Private pages/ })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'New page' }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/w/acme/d/new-1'));
    const created = body(
      calls.find((c) => c.url.endsWith('/documents') && method(c) === 'POST')!,
    ) as { id: string };
    expect(created.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
  });

  it('viewers cannot create', async () => {
    mockApi(
      routes(workspaceRoutes(workspace('VIEWER')), (url) => {
        if (url.pathname === `${DOCS}/recent`) return json(200, { items: [] });
        if (url.pathname === DOCS) return json(200, page([]));
        return undefined;
      }),
    );
    renderApp(<DocumentsIndex />, { slug: 'acme' });
    expect(
      await screen.findByText('Nothing has been shared with you here yet.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'New page' })).not.toBeInTheDocument();
  });
});

describe('A page', () => {
  it('shows its place and access, records the visit, and lists sub-pages', async () => {
    const calls = mockApi(
      routes(workspaceRoutes(workspace('OWNER')), (url, init) => {
        if (url.pathname === `${DOCS}/d-1`)
          return json(
            200,
            detail({
              id: 'd-1',
              title: 'Plan',
              visibility: 'PRIVATE',
              access: 'EDIT',
              hasChildren: true,
            }),
          );
        if (url.pathname === `${DOCS}/d-1/visits` && method({ url: '', init }) === 'POST')
          return new Response(null, { status: 204 });
        if (url.pathname === DOCS && url.searchParams.get('parentId') === 'd-1')
          return json(200, page([summary({ id: 'k', title: 'Kid', parentId: 'd-1' })]));
        return undefined;
      }),
    );
    renderApp(<DocumentView documentId="d-1" />, { slug: 'acme' });
    expect(await screen.findByRole('heading', { name: 'Plan' })).toBeInTheDocument();
    expect(screen.getByText('Can edit')).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: /Kid/ })).toHaveAttribute('href', '/w/acme/d/k');
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/d-1/visits'))).toBe(true));
  });

  it('says the same thing for missing and not-yours pages', async () => {
    mockApi(
      routes(workspaceRoutes(workspace('ADMIN')), (url) =>
        url.pathname === `${DOCS}/secret` ? problem(404, 'DOCUMENT_NOT_FOUND') : undefined,
      ),
    );
    renderApp(<DocumentView documentId="secret" />, { slug: 'acme' });
    expect(await screen.findByText('Page not available')).toBeInTheDocument();
    expect(
      screen.getByText("This page doesn't exist or you don't have access to it."),
    ).toBeInTheDocument();
  });
});
