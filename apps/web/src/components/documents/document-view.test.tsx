import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { detail } from '@/test/documents';
import { json, problem } from '@/test/fetch-mock';
import { nav, router } from '@/test/render';
import { method, mockApi, renderApp, routes, workspace, workspaceRoutes } from '@/test/workspace';
import { DocumentView } from './document-view';

/**
 * The page around the editor when the collaboration server withdraws access (post-Phase 5 fix).
 * The editor is a stand-in with state of its own: if the page remounted it, the stand-in would
 * forget that it was closed.
 */
function FakeSession({ onLostAccess }: { onLostAccess?: () => void }) {
  const [closed, setClosed] = useState(false);
  if (closed) return <p>You don&apos;t have access to this page anymore. 2 changes not saved.</p>;
  return (
    <button
      type="button"
      onClick={() => {
        setClosed(true);
        onLostAccess?.();
      }}
    >
      Server closes the page
    </button>
  );
}

// Like the real editor: one session per page (a new page starts a new one).
vi.mock('@/components/editor/document-editor', () => ({
  default: function FakeEditor(p: { documentId: string; onLostAccess?: () => void }) {
    return (
      <FakeSession
        key={p.documentId}
        {...(p.onLostAccess ? { onLostAccess: p.onLostAccess } : {})}
      />
    );
  },
}));

const DOCS = '/api/v1/workspaces/ws-1/documents';

beforeEach(() => {
  nav.routeParams = { slug: 'acme' };
  router.push.mockReset();
});

function api(state: { revoked: boolean }) {
  return mockApi(
    routes(workspaceRoutes(workspace('EDITOR')), (url, init) => {
      if (url.pathname === `${DOCS}/d-1`)
        return state.revoked
          ? problem(404, 'DOCUMENT_NOT_FOUND')
          : json(200, detail({ id: 'd-1', title: 'Rights', access: 'EDIT', hasChildren: false }));
      if (url.pathname === `${DOCS}/d-2`)
        return json(200, detail({ id: 'd-2', title: 'Other', access: 'EDIT', hasChildren: false }));
      if (/^.*\/d-[12]\/visits$/.test(url.pathname) && method({ url: '', init }) === 'POST')
        return new Response(null, { status: 204 });
      return undefined;
    }),
  );
}

describe('A page whose access is withdrawn while it is open', () => {
  it('keeps the editor’s explanation when the page itself can no longer be loaded', async () => {
    const state = { revoked: false };
    const calls = api(state);
    renderApp(<DocumentView documentId="d-1" />, { slug: 'acme' });
    const close = await screen.findByRole('button', { name: 'Server closes the page' });
    expect(screen.getByRole('button', { name: /Share/ })).toBeInTheDocument();
    const loads = () =>
      calls.filter((c) => new URL(c.url, 'http://localhost').pathname.endsWith(`${DOCS}/d-1`))
        .length;
    const before = loads();

    state.revoked = true; // from now on the page is 404 for this person
    await userEvent.click(close);
    // The page is refetched (the tree too), and that refetch fails...
    await waitFor(() => expect(loads()).toBeGreaterThan(before));
    await waitFor(() => expect(screen.queryByText(/You don.t have access/)).toBeInTheDocument());
    // ...but the explanation (and the unsaved-changes notice) stays: not replaced, not remounted.
    expect(screen.getByText(/2 changes not saved/)).toBeInTheDocument();
    expect(screen.queryByText('Page not available')).not.toBeInTheDocument();
    // Nothing on the page may still act on it.
    expect(screen.queryByRole('button', { name: /Share/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Page title' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Sub-pages' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Rights' })).toBeInTheDocument();
  });

  it('starts afresh on another page, and on the lost page once access is given back', async () => {
    const state = { revoked: false };
    api(state);
    const view = renderApp(<DocumentView documentId="d-1" />, { slug: 'acme' });
    const close = await screen.findByRole('button', { name: 'Server closes the page' });
    state.revoked = true;
    await userEvent.click(close);
    await waitFor(() => expect(screen.queryByRole('button', { name: /Share/ })).toBeNull());

    // Another page, same view (a client-side route change): nothing of the lost state carries.
    view.rerender(<DocumentView documentId="d-2" />);
    expect(await screen.findByRole('heading', { name: 'Other' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Share/ })).toBeInTheDocument();
    expect(screen.queryByText(/You don.t have access/)).toBeNull();

    // Access given back, then the first page again: an ordinary page, not the old lost state.
    state.revoked = false;
    view.rerender(<DocumentView documentId="d-1" />);
    expect(await screen.findByRole('button', { name: /Share/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Rights' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Server closes the page' })).toBeInTheDocument();
  });

  it('a page that was never open still says "Page not available"', async () => {
    api({ revoked: true });
    renderApp(<DocumentView documentId="d-1" />, { slug: 'acme' });
    expect(await screen.findByText('Page not available')).toBeInTheDocument();
  });
});
