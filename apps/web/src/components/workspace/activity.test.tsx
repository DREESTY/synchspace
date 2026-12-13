import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { json, problem } from '@/test/fetch-mock';
import '@/test/render';
import type { AuditEvent } from '@/lib/api/types';
import { member, mockApi, renderApp, routes, workspace, workspaceRoutes } from '@/test/workspace';
import { ActivityPage } from './activity';

const actor = { id: 'u-olive', label: 'Olive Owner' };
const event = (i: number, over: Partial<AuditEvent> = {}): AuditEvent => ({
  id: `e${i}`,
  action: 'workspace.updated',
  actor,
  createdAt: new Date(Date.UTC(2026, 11, 10, 12, 0, 60 - i)).toISOString(),
  traceId: `trace-${i}`,
  metadata: { changes: { name: { from: `Old ${i}`, to: `New ${i}` } } },
  ...over,
});

function setup(role: 'OWNER' | 'VIEWER' = 'OWNER') {
  return mockApi(
    routes(workspaceRoutes(workspace(role)), (url) => {
      if (url.pathname.endsWith('/members')) {
        return json(200, {
          items: [member({ userId: 'u-olive', fullName: 'Olive Owner', role: 'OWNER' })],
          roleCounts: {},
        });
      }
      if (url.pathname.endsWith('/audit-events')) {
        const cursor = url.searchParams.get('cursor');
        if (url.searchParams.get('category') === 'invitation') return json(200, { items: [] });
        if (cursor === 'c2')
          return json(200, { items: [event(26, { action: 'workspace.created', metadata: {} })] });
        return json(200, {
          items: [
            event(0, {
              action: 'member.role_changed',
              target: { type: 'USER', id: 'u-v', label: 'Vera' },
              metadata: { from: 'VIEWER', to: 'ADMIN' },
            }),
            event(1, {
              action: 'workspace.ownership_transfer_denied',
              target: { type: 'USER', id: 'u-a', label: 'Adam' },
              metadata: {},
            }),
            ...Array.from({ length: 23 }, (_, i) => event(i + 2)),
          ],
          nextCursor: 'c2',
        });
      }
      return undefined;
    }),
  );
}

const auditCalls = (calls: { url: string }[]) =>
  calls
    .filter((c) => c.url.includes('/audit-events'))
    .map((c) => new URL(c.url, 'http://x').searchParams);

describe('ActivityPage', () => {
  it('explains that only admins and the owner can see it', async () => {
    const calls = setup('VIEWER');
    renderApp(<ActivityPage />, { slug: 'acme' });
    expect(
      await screen.findByText('Only admins and the owner can view activity'),
    ).toBeInTheDocument();
    expect(auditCalls(calls)).toHaveLength(0);
  });

  it('lists events, marks refused attempts and pages with the cursor', async () => {
    const calls = setup();
    const user = userEvent.setup();
    renderApp(<ActivityPage />, { slug: 'acme' });
    expect(await screen.findByText(/changed Vera's role from viewer to admin/)).toBeInTheDocument();
    expect(
      screen.getByText(/tried to transfer ownership to Adam \(wrong password\)/),
    ).toBeInTheDocument();
    expect(screen.getByTitle('Refused attempt')).toBeInTheDocument();
    expect(screen.getAllByRole('row').length).toBeGreaterThanOrEqual(25);

    await user.click(screen.getByRole('button', { name: 'Load older events' }));
    expect(await screen.findByText('created the workspace')).toBeInTheDocument();
    expect(auditCalls(calls).at(-1)!.get('cursor')).toBe('c2');
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Load older events' })).not.toBeInTheDocument(),
    );
  });

  it('expands an event to show before/after values and the trace ID', async () => {
    setup();
    const user = userEvent.setup();
    renderApp(<ActivityPage />, { slug: 'acme' });
    await screen.findByText(/changed Vera's role/);
    const toggles = screen.getAllByRole('button', { name: 'Show details' });
    await user.click(toggles[0]!);
    expect(toggles[0]).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('trace-0')).toBeInTheDocument();
    const table = screen.getAllByRole('table').at(-1)!;
    expect(within(table).getByText('Viewer')).toBeInTheDocument();
    expect(within(table).getByText('Admin')).toBeInTheDocument();
  });

  it('sends filters to the server and shows an empty result', async () => {
    const calls = setup();
    const user = userEvent.setup();
    renderApp(<ActivityPage />, { slug: 'acme' });
    await screen.findByText(/changed Vera's role/);
    await user.selectOptions(screen.getByLabelText('Filter by person'), 'u-olive');
    await user.selectOptions(screen.getByLabelText('Sort order'), 'ASC');
    await user.selectOptions(screen.getByLabelText('Filter by category'), 'invitation');
    expect(await screen.findByText('No matching events')).toBeInTheDocument();
    const last = auditCalls(calls).at(-1)!;
    expect(last.get('actorId')).toBe('u-olive');
    expect(last.get('order')).toBe('ASC');
    expect(last.get('category')).toBe('invitation');
  });

  it("narrows the history to one page from an event's details, and back", async () => {
    const pageEvent = (i: number, action: string, id: string) =>
      event(i, { action, target: { type: 'DOCUMENT', id }, metadata: { visibility: 'PRIVATE' } });
    const calls = mockApi(
      routes(workspaceRoutes(workspace('OWNER')), (url) => {
        if (url.pathname.endsWith('/members')) return json(200, { items: [], roleCounts: {} });
        if (url.pathname.endsWith('/audit-events')) {
          if (url.searchParams.get('targetId') === 'page-1')
            return json(200, { items: [pageEvent(0, 'document.trashed', 'page-1')] });
          return json(200, {
            items: [
              pageEvent(0, 'document.created', 'page-1'),
              pageEvent(1, 'document.created', 'page-2'),
              event(2, {
                action: 'attachment.uploaded',
                target: { type: 'ATTACHMENT', id: 'f-1' },
                metadata: { documentId: 'page-2', type: 'image/png', bytes: 10 },
              }),
            ],
          });
        }
        return undefined;
      }),
    );
    const user = userEvent.setup();
    renderApp(<ActivityPage />, { slug: 'acme' });
    expect(await screen.findAllByText('created a private page')).toHaveLength(2);
    expect(screen.getByText('uploaded an image to a page (10 B)')).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Files' })).toBeInTheDocument();

    await user.click(screen.getAllByRole('button', { name: 'Show details' })[0]!);
    await user.click(screen.getByRole('button', { name: "Show this page's history" }));
    expect(await screen.findByText("One page's history")).toBeInTheDocument();
    const last = auditCalls(calls).at(-1)!;
    expect(last.get('targetType')).toBe('DOCUMENT');
    expect(last.get('targetId')).toBe('page-1');
    expect(await screen.findByText('moved a page to the trash')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Show all pages' }));
    expect(await screen.findAllByText('created a private page')).toHaveLength(2);
    expect(screen.queryByText("One page's history")).not.toBeInTheDocument();
    expect(screen.queryByText('moved a page to the trash')).not.toBeInTheDocument();
  });

  it('rejects an inverted date range without calling the server', async () => {
    const calls = setup();
    const user = userEvent.setup();
    renderApp(<ActivityPage />, { slug: 'acme' });
    await screen.findByText(/changed Vera's role/);
    const before = auditCalls(calls).length;
    await user.type(screen.getByLabelText('From date'), '2026-12-10');
    await user.type(screen.getByLabelText('To date'), '2026-12-01');
    expect(await screen.findByText('The start date is after the end date')).toBeInTheDocument();
    const after = auditCalls(calls);
    expect(after.slice(before).every((p) => !(p.get('from') && p.get('to')))).toBe(true);
  });

  it('offers a retry when loading fails', async () => {
    let fail = true;
    mockApi(
      routes(workspaceRoutes(workspace('OWNER')), (url) => {
        if (url.pathname.endsWith('/members')) return json(200, { items: [], roleCounts: {} });
        if (url.pathname.endsWith('/audit-events'))
          return fail ? problem(503, 'UNAVAILABLE') : json(200, { items: [event(0)] });
        return undefined;
      }),
    );
    const user = userEvent.setup();
    renderApp(<ActivityPage />, { slug: 'acme' });
    expect(await screen.findByText("We couldn't load the activity")).toBeInTheDocument();
    fail = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/updated the name/)).toBeInTheDocument();
  });
});
